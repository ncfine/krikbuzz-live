import type pg from 'pg';
import type { CommentarySource, MatchTeams } from '../shared/types.js';
import type { LlmClient } from './llm.js';
import { buildTemplateCommentary, type ScriptDelivery } from './simulator.js';

export function extractNumbers(text: string): string[] {
  return (text.match(/\d+(?:\.\d+)?/g) || []).map((n) => n);
}

/**
 * Validates that an AI-generated commentary line contains NO number or player name
 * that is absent from that ball's ground-truth data.
 */
export function validateCommentaryLine(
  line: string,
  ball: Pick<
    ScriptDelivery,
    'striker' | 'nonStriker' | 'bowler' | 'runsBat' | 'extras' | 'wicket' | 'over' | 'ball' | 'score'
  >,
  allPlayers: string[]
): boolean {
  const cleaned = line.trim();
  if (!cleaned || cleaned.length > 260) return false;

  // Allowed numbers from this ball's data
  const allowedNums = new Set<string>([
    String(ball.runsBat),
    String(ball.extras.runs),
    String(ball.runsBat + ball.extras.runs),
    String(ball.over),
    String(ball.ball),
    String(ball.score.runs),
    String(ball.score.wickets),
    ball.score.overs,
    String(ball.score.runRate)
  ]);
  if (ball.score.target !== null) {
    allowedNums.add(String(ball.score.target));
  }
  const [overWhole, overRem] = ball.score.overs.split('.');
  if (overWhole) allowedNums.add(overWhole);
  if (overRem) allowedNums.add(overRem);

  const lineNums = extractNumbers(cleaned);
  for (const num of lineNums) {
    if (!allowedNums.has(num)) return false;
  }

  // Allowed player names from this ball
  const allowedNames = new Set<string>([
    ball.striker.toLowerCase(),
    ball.nonStriker.toLowerCase(),
    ball.bowler.toLowerCase()
  ]);
  if (ball.wicket?.playerOut) allowedNames.add(ball.wicket.playerOut.toLowerCase());
  if (ball.wicket?.fielder) allowedNames.add(ball.wicket.fielder.toLowerCase());

  const lowerLine = cleaned.toLowerCase();
  for (const player of allPlayers) {
    const pLower = player.toLowerCase();
    if (allowedNames.has(pLower)) continue;
    const parts = pLower.split(/\s+/);
    const lastName = parts[parts.length - 1];
    // Reject if full name appears or unambiguous last name (avoid colliding with allowed player's last name)
    if (lowerLine.includes(pLower)) return false;
    if (lastName && lastName.length >= 4) {
      const allowedLastNames = [...allowedNames].map((n) => n.split(/\s+/).pop() || '');
      if (!allowedLastNames.includes(lastName)) {
        const re = new RegExp(`\\b${lastName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
        if (re.test(cleaned)) return false;
      }
    }
  }

  return true;
}

export class CommentaryCache {
  private cache = new Map<string, { text: string; source: CommentarySource }>();
  private warming = false;
  private readonly allPlayers: string[];

  constructor(
    private readonly pool: pg.Pool | null,
    private readonly llm: LlmClient,
    teams: MatchTeams
  ) {
    this.allPlayers = [...teams.home.players, ...teams.away.players];
  }

  get(hash: string): { text: string; source: CommentarySource } | undefined {
    return this.cache.get(hash);
  }

  set(hash: string, text: string, source: CommentarySource): void {
    this.cache.set(hash, { text, source });
  }

  async loadFromDb(): Promise<void> {
    if (!this.pool) return;
    try {
      const { rows } = await this.pool.query<{ ball_hash: string; text: string; source: CommentarySource }>(
        `SELECT ball_hash, text, source FROM commentary_cache`
      );
      for (const r of rows) {
        this.cache.set(r.ball_hash, { text: r.text, source: r.source });
      }
    } catch {
      // Ignore if table not ready
    }
  }

  /**
   * Warms the cache ahead of the simulator in batches of up to 25 deliveries per LLM call.
   * Never blocks a ball emission.
   */
  async warmBatch(deliveries: ScriptDelivery[]): Promise<{ ai: number; template: number }> {
    if (this.warming) return { ai: 0, template: 0 };
    const missing = deliveries.filter((d) => !this.cache.has(d.hash)).slice(0, 25);
    if (missing.length === 0) return { ai: 0, template: 0 };

    this.warming = true;
    let aiCount = 0;
    let templateCount = 0;

    try {
      const results = new Map<string, { text: string; source: CommentarySource }>();

      if (this.llm.hasProvider()) {
        const items = missing.map((d) => ({
          hash: d.hash,
          striker: d.striker,
          bowler: d.bowler,
          runsBat: d.runsBat,
          extras: d.extras,
          wicket: d.wicket,
          over: d.over,
          ball: d.ball
        }));
        const systemPrompt =
          'You write crisp, punchy one-sentence live cricket commentary lines (max 22 words each). Return ONLY a JSON object mapping each "hash" to its commentary string. Never invent numbers or player names not present in that ball object.';
        const raw = await this.llm.generate(JSON.stringify(items), systemPrompt, true);
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            for (const d of missing) {
              const candidate = parsed[d.hash];
              if (
                typeof candidate === 'string' &&
                validateCommentaryLine(candidate, d, this.allPlayers)
              ) {
                results.set(d.hash, { text: candidate.trim(), source: 'ai' });
                aiCount += 1;
              }
            }
          } catch {
            // Invalid JSON -> fall back to template for all missing
          }
        }
      }

      for (const d of missing) {
        if (!results.has(d.hash)) {
          results.set(d.hash, { text: buildTemplateCommentary(d), source: 'template' });
          templateCount += 1;
        }
      }

      // Persist and populate memory cache
      for (const [hash, entry] of results) {
        this.cache.set(hash, entry);
      }

      if (this.pool && results.size > 0) {
        const hashes: string[] = [];
        const texts: string[] = [];
        const sources: string[] = [];
        for (const [hash, entry] of results) {
          hashes.push(hash);
          texts.push(entry.text);
          sources.push(entry.source);
        }
        await this.pool
          .query(
            `INSERT INTO commentary_cache (ball_hash, text, source)
             SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[])
             ON CONFLICT (ball_hash) DO NOTHING`,
            [hashes, texts, sources]
          )
          .catch(() => {});
      }

      return { ai: aiCount, template: templateCount };
    } finally {
      this.warming = false;
    }
  }
}
