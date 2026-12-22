import { describe, it, expect } from 'vitest';
import {
  createInitialState,
  reduceBall,
  reduceBalls,
  calcRunRate,
  formatOvers,
  getPredictionBucket,
  scorePrediction
} from '../../src/shared/reducer.js';
import {
  DEMO_MATCH_ID,
  DEMO_TEAMS,
  MatchSimulator,
  generateMatchScript
} from '../../src/server/simulator.js';
import type { BallEvent } from '../../src/shared/types.js';

function makeBall(overrides: Partial<BallEvent>): BallEvent {
  return {
    type: 'ball',
    seq: 1,
    matchId: DEMO_MATCH_ID,
    cycle: 1,
    innings: 1,
    over: 1,
    ball: 1,
    legal: true,
    striker: DEMO_TEAMS.home.players[0],
    nonStriker: DEMO_TEAMS.home.players[1],
    bowler: DEMO_TEAMS.away.players[6],
    runsBat: 0,
    extras: { type: 'none', runs: 0 },
    wicket: null,
    commentary: 'Dot ball.',
    commentarySource: 'template',
    ts: new Date('2026-12-27T12:00:00Z').toISOString(),
    score: { runs: 0, wickets: 0, overs: '0.1', runRate: 0, target: null },
    ...overrides
  };
}

describe('pure reducer & cricket laws', () => {
  it('formats overs and run rate accurately', () => {
    expect(formatOvers(0)).toBe('0.0');
    expect(formatOvers(5)).toBe('0.5');
    expect(formatOvers(6)).toBe('1.0');
    expect(formatOvers(13)).toBe('2.1');
    expect(calcRunRate(0, 0)).toBe(0);
    expect(calcRunRate(12, 6)).toBe(12);
    expect(calcRunRate(10, 12)).toBe(5);
  });

  it('handles wides and no-balls without advancing legal balls or overs', () => {
    let state = createInitialState(DEMO_MATCH_ID, 1, DEMO_TEAMS);
    state = reduceBall(
      state,
      makeBall({ seq: 1, ball: 0, legal: false, extras: { type: 'wide', runs: 1 }, runsBat: 0 }),
      DEMO_TEAMS
    );
    expect(state.runs).toBe(1);
    expect(state.legalBalls).toBe(0);
    expect(state.overs).toBe('0.0');
    expect(state.innings1.extras.wide).toBe(1);
    // Wide should lock over 1 prediction and open over 2
    expect(state.openPrediction).toEqual({ innings: 1, over: 2, cycle: 1 });
    // Batter balls faced must not increment on a wide
    expect(state.innings1.batters[DEMO_TEAMS.home.players[0]].balls).toBe(0);

    // No-ball with boundary off the bat sets freeHit
    state = reduceBall(
      state,
      makeBall({ seq: 2, ball: 0, legal: false, extras: { type: 'noball', runs: 1 }, runsBat: 4 }),
      DEMO_TEAMS
    );
    expect(state.runs).toBe(6);
    expect(state.legalBalls).toBe(0);
    expect(state.freeHit).toBe(true);
    expect(state.innings1.batters[DEMO_TEAMS.home.players[0]].runs).toBe(4);
    expect(state.innings1.batters[DEMO_TEAMS.home.players[0]].fours).toBe(1);
    expect(state.innings1.extras.noball).toBe(1);
  });

  it('does not credit byes or leg-byes to batter runs or bowler runs', () => {
    const balls: BallEvent[] = [
      makeBall({ seq: 1, ball: 1, legal: true, runsBat: 0, extras: { type: 'bye', runs: 2 } }),
      makeBall({ seq: 2, ball: 2, legal: true, runsBat: 0, extras: { type: 'legbye', runs: 1 } })
    ];
    const state = reduceBalls(DEMO_MATCH_ID, 1, DEMO_TEAMS, balls);
    expect(state.runs).toBe(3);
    expect(state.legalBalls).toBe(2);
    expect(state.innings1.extras.bye).toBe(2);
    expect(state.innings1.extras.legbye).toBe(1);
    expect(state.innings1.batters[DEMO_TEAMS.home.players[0]].runs).toBe(0);
    expect(state.innings1.bowlers[DEMO_TEAMS.away.players[6]].runs).toBe(0);
  });

  it('computes prediction buckets and scoring accurately', () => {
    expect(getPredictionBucket(0)).toBe('0-5');
    expect(getPredictionBucket(5)).toBe('0-5');
    expect(getPredictionBucket(6)).toBe('6-10');
    expect(getPredictionBucket(10)).toBe('6-10');
    expect(getPredictionBucket(11)).toBe('11+');

    expect(scorePrediction('0-5', 4)).toBe(10);
    expect(scorePrediction('0-5', 8)).toBe(3);
    expect(scorePrediction('0-5', 14)).toBe(0);
    expect(scorePrediction('6-10', 11)).toBe(3);
    expect(scorePrediction('11+', 15)).toBe(10);
    expect(scorePrediction('11+', 2)).toBe(0);
  });

  it('ends chase when target is reached and opens innings 2 over 1 at break', () => {
    const sim = new MatchSimulator(DEMO_MATCH_ID, DEMO_TEAMS, 42);
    let state = createInitialState(DEMO_MATCH_ID, 1, DEMO_TEAMS);
    let sawBreak = false;
    let sawComplete = false;
    for (let i = 0; i < sim.script.length; i++) {
      const { ball } = sim.nextBall();
      state = reduceBall(state, ball, DEMO_TEAMS);
      if (state.phase === 'innings_break') {
        sawBreak = true;
        expect(state.openPrediction).toEqual({ innings: 2, over: 1, cycle: 1 });
        expect(state.target).toBe(state.innings1.runs + 1);
      }
      if (state.phase === 'complete') {
        sawComplete = true;
        expect(state.result).toBeTruthy();
      }
    }
    expect(sawBreak).toBe(true);
    expect(sawComplete).toBe(true);
  });
});

describe('deterministic T20 simulator', () => {
  it('enforces bowler max 4 overs, no consecutive overs, and matches reducer totals', () => {
    const script = generateMatchScript(DEMO_TEAMS, 20261227);
    expect(script.length).toBeGreaterThan(100);

    for (const innings of [1, 2] as const) {
      const innBalls = script.filter((d) => d.innings === innings);
      const bowlerOvers = new Map<string, Set<number>>();
      let prevOver = -1;
      let prevBowler = '';

      for (const b of innBalls) {
        if (b.over !== prevOver) {
          if (prevOver !== -1) {
            expect(b.bowler).not.toBe(prevBowler);
          }
          prevOver = b.over;
          prevBowler = b.bowler;
        }
        if (!bowlerOvers.has(b.bowler)) bowlerOvers.set(b.bowler, new Set());
        bowlerOvers.get(b.bowler)!.add(b.over);
      }

      for (const [, overs] of bowlerOvers) {
        expect(overs.size).toBeLessThanOrEqual(4);
      }
    }

    // Verify simulator totals match pure reducer exactly
    const sim = new MatchSimulator(DEMO_MATCH_ID, DEMO_TEAMS, 20261227);
    let state = createInitialState(DEMO_MATCH_ID, 1, DEMO_TEAMS);
    for (let i = 0; i < sim.script.length; i++) {
      const { ball } = sim.nextBall();
      state = reduceBall(state, ball, DEMO_TEAMS);
      expect(ball.score.runs).toBe(state.runs);
      expect(ball.score.wickets).toBe(state.wickets);
      expect(ball.score.overs).toBe(state.overs);
      expect(ball.score.runRate).toBe(state.runRate);
    }
  });

  it('keeps seq monotonically increasing across loops and restarts', () => {
    const sim = new MatchSimulator(DEMO_MATCH_ID, DEMO_TEAMS, 999);
    const total = sim.script.length;
    const seen = new Set<number>();

    // Generate full cycle + 5 balls into cycle 2
    for (let i = 0; i < total + 5; i++) {
      const { ball } = sim.nextBall();
      expect(ball.seq).toBe(i + 1);
      expect(seen.has(ball.seq)).toBe(false);
      seen.add(ball.seq);
      if (i < total) expect(ball.cycle).toBe(1);
      else expect(ball.cycle).toBe(2);
    }

    // Simulate process restart resuming from DB
    const pos = sim.getPosition();
    const resumed = new MatchSimulator(DEMO_MATCH_ID, DEMO_TEAMS, 999);
    resumed.resume(pos.seq, pos.cycle, pos.cursor);
    const next = resumed.nextBall();
    expect(next.ball.seq).toBe(total + 6);
    expect(next.ball.cycle).toBe(2);
  });
});
