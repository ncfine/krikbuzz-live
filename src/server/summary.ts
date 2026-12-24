import type pg from 'pg';
import type { CommentarySource, InningsState, InningsSummaryPayload } from '../shared/types.js';
import { getBestBowler, getTopScorer } from '../shared/reducer.js';
import type { LlmClient } from './llm.js';
import { extractNumbers } from './commentary.js';

export function computeInningsHighlightFacts(inn: InningsState): string[] {
  const facts: string[] = [];
  facts.push(
    `${inn.battingTeam} finished on ${inn.runs}/${inn.wickets} in ${inn.overs} overs (RR ${inn.runRate.toFixed(2)}).`
  );
  const top = getTopScorer(inn);
  if (top) {
    facts.push(
      `Top scorer: ${top.name} with ${top.runs} runs off ${top.balls} balls (${top.fours} fours, ${top.sixes} sixes).`
    );
  } else {
    facts.push(`Total boundaries: ${inn.fours} fours and ${inn.sixes} sixes.`);
  }
  const best = getBestBowler(inn);
  if (best) {
    facts.push(
      `Best bowler: ${best.name} took ${best.wickets}/${best.runs} in ${best.overs} overs (econ ${best.economy.toFixed(2)}).`
    );
  } else {
    facts.push(`Extras conceded: ${inn.extras.total}.`);
  }
  return facts.slice(0, 3);
}

function validateSummaryHighlights(candidates: unknown, facts: string[]): string[] | null {
  if (!Array.isArray(candidates) || candidates.length !== 3) return null;
  const allowedNums = new Set<string>();
  for (const f of facts) {
    for (const n of extractNumbers(f)) {
      allowedNums.add(n);
    }
  }
  const out: string[] = [];
  for (const item of candidates) {
    if (typeof item !== 'string' || !item.trim() || item.length > 220) return null;
    for (const n of extractNumbers(item)) {
      if (!allowedNums.has(n)) return null;
    }
    out.push(item.trim());
  }
  return out;
}

export async function generateInningsSummary(
  pool: pg.Pool | null,
  matchId: string,
  cycle: number,
  inn: InningsState,
  llm: LlmClient
): Promise<InningsSummaryPayload> {
  if (pool) {
    const existing = await pool
      .query<{ highlights: string[]; source: CommentarySource; created_at: Date }>(
        `SELECT highlights, source, created_at FROM innings_summaries
         WHERE match_id = $1 AND cycle = $2 AND innings = $3`,
        [matchId, cycle, inn.innings]
      )
      .catch(() => ({ rows: [] }));
    if (existing.rows[0]) {
      return {
        type: 'summary',
        matchId,
        cycle,
        innings: inn.innings,
        highlights: existing.rows[0].highlights,
        source: existing.rows[0].source,
        ts: new Date(existing.rows[0].created_at).toISOString()
      };
    }
  }

  const facts = computeInningsHighlightFacts(inn);
  let highlights = facts;
  let source: CommentarySource = 'template';

  if (llm.hasProvider()) {
    const systemPrompt =
      'Rewrite the 3 cricket innings facts into punchy broadcast highlights. Return ONLY JSON {"highlights":["...","...","..."]}. Use ONLY the exact numbers already present in the input facts.';
    const raw = await llm.generate(JSON.stringify(facts), systemPrompt, true);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { highlights?: unknown };
        const validated = validateSummaryHighlights(parsed.highlights, facts);
        if (validated) {
          highlights = validated;
          source = 'ai';
        }
      } catch {
        // Fallback to template facts
      }
    }
  }

  const ts = new Date().toISOString();
  if (pool) {
    await pool
      .query(
        `INSERT INTO innings_summaries (match_id, cycle, innings, highlights, source)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (match_id, cycle, innings) DO NOTHING`,
        [matchId, cycle, inn.innings, JSON.stringify(highlights), source]
      )
      .catch(() => {});
  }

  return {
    type: 'summary',
    matchId,
    cycle,
    innings: inn.innings,
    highlights,
    source,
    ts
  };
}
