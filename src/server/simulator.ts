import crypto from 'node:crypto';
import type {
  BallEvent,
  BallExtras,
  BallWicket,
  CommentarySource,
  MatchTeams,
  WicketKind
} from '../shared/types.js';
import { MAX_WICKETS, TOTAL_OVERS, calcRunRate, formatOvers } from '../shared/reducer.js';

import { DEMO_MATCH_ID, DEMO_MATCH_TITLE, DEMO_TEAMS } from '../shared/teams.js';
export { DEMO_MATCH_ID, DEMO_MATCH_TITLE, DEMO_TEAMS };

// Deterministic Mulberry32 PRNG
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function computeBallHash(
  ball: Omit<BallEvent, 'seq' | 'ts' | 'commentary' | 'commentarySource' | 'type' | 'cycle' | 'matchId'>
): string {
  const key = JSON.stringify({
    innings: ball.innings,
    over: ball.over,
    ball: ball.ball,
    legal: ball.legal,
    striker: ball.striker,
    nonStriker: ball.nonStriker,
    bowler: ball.bowler,
    runsBat: ball.runsBat,
    extras: ball.extras,
    wicket: ball.wicket
  });
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);
}

export function buildTemplateCommentary(ball: {
  striker: string;
  nonStriker: string;
  bowler: string;
  runsBat: number;
  extras: BallExtras;
  wicket: BallWicket | null;
  over: number;
  ball: number;
}): string {
  const { striker, bowler, runsBat, extras, wicket } = ball;
  if (wicket) {
    if (wicket.kind === 'runout') {
      return `WICKET! ${wicket.playerOut} is run out${wicket.fielder ? ` by ${wicket.fielder}` : ''}. Huge moment in the over.`;
    }
    if (wicket.kind === 'caught') {
      return `OUT! ${bowler} gets ${wicket.playerOut} caught${wicket.fielder ? ` by ${wicket.fielder}` : ''}. Breakthrough!`;
    }
    if (wicket.kind === 'lbw') {
      return `OUT! LBW! ${bowler} traps ${wicket.playerOut} right in front.`;
    }
    if (wicket.kind === 'stumped') {
      return `STUMPED! ${bowler} beats ${wicket.playerOut} in flight${wicket.fielder ? `, quick work by ${wicket.fielder}` : ''}.`;
    }
    return `TIMBER! ${bowler} bowls ${wicket.playerOut} (${wicket.kind}).`;
  }
  if (extras.type === 'wide') {
    return extras.runs > 1
      ? `Wide ball from ${bowler}, drifts down leg and races away for ${extras.runs} extras.`
      : `Wide! ${bowler} sprays it outside the tramline, ${striker} leaves it alone.`;
  }
  if (extras.type === 'noball') {
    return runsBat > 0
      ? `NO BALL! ${bowler} oversteps and ${striker} punishes it for ${runsBat} runs. Free hit coming up!`
      : `NO BALL! ${bowler} oversteps. Free hit coming up for ${striker}.`;
  }
  if (extras.type === 'bye') {
    return `${extras.runs} bye${extras.runs === 1 ? '' : 's'}! Beats everyone past the keeper as ${striker} sprints across.`;
  }
  if (extras.type === 'legbye') {
    return `${extras.runs} leg bye${extras.runs === 1 ? '' : 's'} off the pad from ${bowler}.`;
  }
  if (runsBat === 6) {
    return `SIX! ${striker} launches ${bowler} deep into the stands!`;
  }
  if (runsBat === 4) {
    return `FOUR! ${striker} finds the gap cleanly off ${bowler}.`;
  }
  if (runsBat === 0) {
    return `Dot ball. ${bowler} keeps it tight to ${striker}.`;
  }
  return `${runsBat} run${runsBat === 1 ? '' : 's'} taken by ${striker} off ${bowler}.`;
}

export interface ScriptDelivery {
  innings: 1 | 2;
  over: number; // 1-based
  ball: number; // legal ball number in over (0..6)
  legal: boolean;
  striker: string;
  nonStriker: string;
  bowler: string;
  runsBat: number;
  extras: BallExtras;
  wicket: BallWicket | null;
  score: {
    runs: number;
    wickets: number;
    overs: string;
    runRate: number;
    target: number | null;
  };
  hash: string;
}

/**
 * Generates a full deterministic two-innings T20 script obeying legal cricket rules:
 * - Wides and no-balls add runs without consuming legal deliveries
 * - Free hit after no-ball (only run-out allowed on free hit)
 * - Byes and leg-byes are not credited to batter runs
 * - Strike rotation on odd runs (bat or bye/legbye/wide-extra) and at end of over
 * - Bowler max 4 overs and no consecutive overs
 * - 10 wickets = all out
 * - Innings 2 ends immediately when target is reached
 */
export function generateMatchScript(teams: MatchTeams = DEMO_TEAMS, seed = 20261227): ScriptDelivery[] {
  const rng = createRng(seed);
  const deliveries: ScriptDelivery[] = [];

  const simulateInnings = (innings: 1 | 2, target: number | null): number => {
    const batTeam = innings === 1 ? teams.home : teams.away;
    const bowlTeam = innings === 1 ? teams.away : teams.home;

    // Last 5 players are designated bowlers so each can bowl at most 4 overs (5*4=20)
    const bowlerPool = bowlTeam.players.slice(6, 11);
    const bowlerOversCount = new Map<string, number>();
    let lastBowler: string | null = null;

    const pickBowler = (): string => {
      const eligible = bowlerPool.filter(
        (b) => b !== lastBowler && (bowlerOversCount.get(b) || 0) < 4
      );
      if (eligible.length > 0) {
        eligible.sort((a, b) => (bowlerOversCount.get(a) || 0) - (bowlerOversCount.get(b) || 0));
        // Add slight deterministic variety among least-used bowlers
        const minCount = bowlerOversCount.get(eligible[0]) || 0;
        const top = eligible.filter((b) => (bowlerOversCount.get(b) || 0) === minCount);
        return top[Math.floor(rng() * top.length)];
      }
      // Fallback: pick any non-consecutive bowler with < 4 overs (should not hit with 5 bowlers)
      return bowlerPool.find((b) => b !== lastBowler) || bowlerPool[0];
    };

    let strikerIdx = 0;
    let nonStrikerIdx = 1;
    let nextBatterIdx = 2;

    let runs = 0;
    let wickets = 0;
    let legalBalls = 0;
    let overNum = 1;
    let legalInOver = 0;
    let freeHit = false;
    let currentBowler = pickBowler();

    while (legalBalls < TOTAL_OVERS * 6 && wickets < MAX_WICKETS) {
      if (target !== null && runs >= target) break;

      const striker = batTeam.players[strikerIdx];
      const nonStriker = batTeam.players[nonStrikerIdx];
      const roll = rng();

      let legal = true;
      let runsBat = 0;
      let extras: BallExtras = { type: 'none', runs: 0 };
      let wicket: BallWicket | null = null;

      // Outcome probabilities tuned for lively, realistic T20 scoring (~160-190 totals)
      if (roll < 0.035) {
        // Wide
        legal = false;
        const extraRuns = rng() < 0.12 ? 2 : 1;
        extras = { type: 'wide', runs: extraRuns };
      } else if (roll < 0.055) {
        // No-ball
        legal = false;
        extras = { type: 'noball', runs: 1 };
        const nbRoll = rng();
        if (nbRoll < 0.45) runsBat = 0;
        else if (nbRoll < 0.72) runsBat = 1;
        else if (nbRoll < 0.88) runsBat = 4;
        else runsBat = 6;
      } else if (roll < 0.07) {
        // Bye
        extras = { type: 'bye', runs: rng() < 0.8 ? 1 : 2 };
      } else if (roll < 0.095) {
        // Leg bye
        extras = { type: 'legbye', runs: rng() < 0.82 ? 1 : 2 };
      } else if (roll < 0.15) {
        // Wicket (on free hit, only runout is legal)
        const fielder = bowlTeam.players[Math.floor(rng() * bowlTeam.players.length)];
        if (freeHit) {
          if (rng() < 0.35) {
            wicket = { kind: 'runout', playerOut: striker, fielder };
          } else {
            runsBat = 1;
          }
        } else {
          const wRoll = rng();
          let kind: WicketKind = 'caught';
          if (wRoll < 0.45) kind = 'caught';
          else if (wRoll < 0.68) kind = 'bowled';
          else if (wRoll < 0.82) kind = 'lbw';
          else if (wRoll < 0.90) kind = 'stumped';
          else kind = 'runout';
          wicket = {
            kind,
            playerOut: striker,
            fielder: kind === 'caught' || kind === 'stumped' || kind === 'runout' ? fielder : undefined
          };
        }
      } else if (roll < 0.43) {
        runsBat = 0;
      } else if (roll < 0.72) {
        runsBat = 1;
      } else if (roll < 0.81) {
        runsBat = 2;
      } else if (roll < 0.83) {
        runsBat = 3;
      } else if (roll < 0.935) {
        runsBat = 4;
      } else {
        runsBat = 6;
      }

      const totalBallRuns = runsBat + extras.runs;
      runs += totalBallRuns;
      if (legal) {
        legalBalls += 1;
        legalInOver += 1;
      }
      if (wicket) {
        wickets += 1;
      }

      const deliveryBallNum = legal ? legalInOver : legalInOver;
      const score = {
        runs,
        wickets,
        overs: formatOvers(legalBalls),
        runRate: calcRunRate(runs, legalBalls),
        target
      };

      const partial = {
        innings,
        over: overNum,
        ball: deliveryBallNum,
        legal,
        striker,
        nonStriker,
        bowler: currentBowler,
        runsBat,
        extras,
        wicket,
        score
      };

      deliveries.push({
        ...partial,
        hash: computeBallHash(partial)
      });

      // Next ball free hit state
      freeHit = extras.type === 'noball';

      // New batter enters if wicket fell and not all out
      if (wicket && wickets < MAX_WICKETS && nextBatterIdx < batTeam.players.length) {
        strikerIdx = nextBatterIdx;
        nextBatterIdx += 1;
      }

      // Strike rotation on odd runs (exclude the penalty 1 run for wide/noball)
      const runningRuns =
        extras.type === 'wide'
          ? Math.max(0, extras.runs - 1)
          : extras.type === 'noball'
            ? runsBat
            : totalBallRuns;
      if (!wicket && runningRuns % 2 === 1) {
        const tmp = strikerIdx;
        strikerIdx = nonStrikerIdx;
        nonStrikerIdx = tmp;
      }

      // End of over rotation & bowler change
      if (legal && legalInOver === 6) {
        bowlerOversCount.set(currentBowler, (bowlerOversCount.get(currentBowler) || 0) + 1);
        lastBowler = currentBowler;
        legalInOver = 0;
        overNum += 1;
        // Swap strike at end of over
        const tmp = strikerIdx;
        strikerIdx = nonStrikerIdx;
        nonStrikerIdx = tmp;
        if (legalBalls < TOTAL_OVERS * 6 && wickets < MAX_WICKETS) {
          currentBowler = pickBowler();
        }
      }
    }

    return runs;
  };

  const inn1Runs = simulateInnings(1, null);
  simulateInnings(2, inn1Runs + 1);
  return deliveries;
}

export interface CommentaryLookup {
  get(hash: string): { text: string; source: CommentarySource } | undefined;
}

export class MatchSimulator {
  readonly script: ScriptDelivery[];
  private cursor = 0;
  private cycle = 1;
  private seq = 0;

  constructor(
    readonly matchId: string = DEMO_MATCH_ID,
    readonly teams: MatchTeams = DEMO_TEAMS,
    seed = 20261227,
    private commentaryLookup?: CommentaryLookup
  ) {
    this.script = generateMatchScript(teams, seed);
  }

  resume(lastSeq: number, lastCycle: number, scriptCursor: number): void {
    this.seq = Math.max(0, lastSeq);
    this.cycle = Math.max(1, lastCycle);
    if (scriptCursor >= this.script.length) {
      this.cycle += 1;
      this.cursor = 0;
    } else {
      this.cursor = Math.max(0, scriptCursor);
    }
  }

  getPosition(): { seq: number; cycle: number; cursor: number } {
    return { seq: this.seq, cycle: this.cycle, cursor: this.cursor };
  }

  peekNext(count: number): ScriptDelivery[] {
    const out: ScriptDelivery[] = [];
    for (let i = 0; i < count; i++) {
      const idx = (this.cursor + i) % this.script.length;
      out.push(this.script[idx]);
    }
    return out;
  }

  nextBall(now = new Date()): { ball: BallEvent; hash: string; cycleEnded: boolean; inningsEnded: boolean } {
    const delivery = this.script[this.cursor];
    const nextCursor = this.cursor + 1;
    const isLastOfInnings1 =
      delivery.innings === 1 &&
      (nextCursor >= this.script.length || this.script[nextCursor].innings === 2);
    const cycleEnded = nextCursor >= this.script.length;

    const currentCycle = this.cycle;
    this.seq += 1;

    const cached = this.commentaryLookup?.get(delivery.hash);
    const commentary = cached ? cached.text : buildTemplateCommentary(delivery);
    const commentarySource: CommentarySource = cached ? cached.source : 'template';

    const ball: BallEvent = {
      type: 'ball',
      seq: this.seq,
      matchId: this.matchId,
      cycle: currentCycle,
      innings: delivery.innings,
      over: delivery.over,
      ball: delivery.ball,
      legal: delivery.legal,
      striker: delivery.striker,
      nonStriker: delivery.nonStriker,
      bowler: delivery.bowler,
      runsBat: delivery.runsBat,
      extras: { ...delivery.extras },
      wicket: delivery.wicket ? { ...delivery.wicket } : null,
      commentary,
      commentarySource,
      ts: now.toISOString(),
      score: { ...delivery.score }
    };

    if (cycleEnded) {
      this.cursor = 0;
      this.cycle += 1;
    } else {
      this.cursor = nextCursor;
    }

    return {
      ball,
      hash: delivery.hash,
      cycleEnded,
      inningsEnded: isLastOfInnings1 || cycleEnded
    };
  }
}
