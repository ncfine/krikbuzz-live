import type {
  BallEvent,
  BatterStat,
  BowlerStat,
  InningsState,
  MatchState,
  MatchTeams,
  OpenPrediction,
  OverSummary,
  PredictionBucket
} from './types.js';

export const TOTAL_OVERS = 20;
export const MAX_WICKETS = 10;

export function formatOvers(legalBalls: number): string {
  const whole = Math.floor(legalBalls / 6);
  const rem = legalBalls % 6;
  return `${whole}.${rem}`;
}

export function calcRunRate(runs: number, legalBalls: number): number {
  if (legalBalls <= 0) return 0;
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

export function calcRequiredRate(target: number | null, runs: number, legalBalls: number): number | null {
  if (target === null) return null;
  const remainingRuns = Math.max(0, target - runs);
  if (remainingRuns === 0) return 0;
  const remainingBalls = TOTAL_OVERS * 6 - legalBalls;
  if (remainingBalls <= 0) return null;
  return Number(((remainingRuns * 6) / remainingBalls).toFixed(2));
}

export function ballTotalRuns(ball: Pick<BallEvent, 'runsBat' | 'extras'>): number {
  return ball.runsBat + ball.extras.runs;
}

export function ballChipLabel(ball: Pick<BallEvent, 'runsBat' | 'extras' | 'wicket'>): string {
  if (ball.wicket) return 'W';
  if (ball.extras.type === 'wide') {
    return ball.extras.runs > 1 ? `${ball.extras.runs}Wd` : 'Wd';
  }
  if (ball.extras.type === 'noball') {
    const total = ball.runsBat + ball.extras.runs;
    return total > 1 ? `${total}Nb` : 'Nb';
  }
  if (ball.extras.type === 'bye') return `${ball.extras.runs}B`;
  if (ball.extras.type === 'legbye') return `${ball.extras.runs}Lb`;
  return String(ball.runsBat);
}

export function getPredictionBucket(runs: number): PredictionBucket {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

export function scorePrediction(predicted: PredictionBucket, actualRuns: number): number {
  const actual = getPredictionBucket(actualRuns);
  if (predicted === actual) return 10;
  const order: PredictionBucket[] = ['0-5', '6-10', '11+'];
  const diff = Math.abs(order.indexOf(predicted) - order.indexOf(actual));
  return diff === 1 ? 3 : 0;
}

function createEmptyInnings(innings: 1 | 2, battingTeam: string, bowlingTeam: string): InningsState {
  return {
    innings,
    battingTeam,
    bowlingTeam,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: '0.0',
    runRate: 0,
    extras: { total: 0, wide: 0, noball: 0, bye: 0, legbye: 0 },
    fours: 0,
    sixes: 0,
    batters: {},
    bowlers: {},
    currentOverBalls: [],
    overSummaries: [],
    lastWicket: null,
    partnership: { runs: 0, balls: 0, batters: null },
    completed: false,
    freeHit: false,
    striker: null,
    nonStriker: null,
    bowler: null
  };
}

function cloneInnings(inn: InningsState): InningsState {
  return {
    ...inn,
    extras: { ...inn.extras },
    batters: Object.fromEntries(Object.entries(inn.batters).map(([k, v]) => [k, { ...v }])),
    bowlers: Object.fromEntries(Object.entries(inn.bowlers).map(([k, v]) => [k, { ...v }])),
    currentOverBalls: [...inn.currentOverBalls],
    overSummaries: inn.overSummaries.map((o) => ({ ...o, balls: [...o.balls] })),
    lastWicket: inn.lastWicket ? { ...inn.lastWicket } : null,
    partnership: {
      ...inn.partnership,
      batters: inn.partnership.batters ? [inn.partnership.batters[0], inn.partnership.batters[1]] : null
    }
  };
}

function getOrCreateBatter(map: Record<string, BatterStat>, name: string): BatterStat {
  if (!map[name]) {
    map[name] = {
      name,
      runs: 0,
      balls: 0,
      fours: 0,
      sixes: 0,
      out: false,
      howOut: null,
      strikeRate: 0
    };
  }
  return map[name];
}

function getOrCreateBowler(map: Record<string, BowlerStat>, name: string): BowlerStat {
  if (!map[name]) {
    map[name] = {
      name,
      balls: 0,
      overs: '0.0',
      maidens: 0,
      runs: 0,
      wickets: 0,
      economy: 0
    };
  }
  return map[name];
}

export function createInitialState(matchId: string, cycle: number, teams: MatchTeams, seq = 0): MatchState {
  const inn1 = createEmptyInnings(1, teams.home.name, teams.away.name);
  return {
    matchId,
    cycle,
    seq,
    innings: 1,
    phase: 'live',
    target: null,
    result: null,
    battingTeam: teams.home.name,
    bowlingTeam: teams.away.name,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: '0.0',
    runRate: 0,
    requiredRate: null,
    striker: null,
    nonStriker: null,
    bowler: null,
    freeHit: false,
    openPrediction: { innings: 1, over: 1, cycle },
    innings1: inn1,
    innings2: null,
    recentBalls: [],
    lastUpdatedTs: null
  };
}

function computeOpenPrediction(
  cycle: number,
  phase: MatchState['phase'],
  innings: 1 | 2,
  inn: InningsState
): OpenPrediction | null {
  if (phase === 'complete') return null;
  if (phase === 'innings_break') {
    return { innings: 2, over: 1, cycle };
  }
  const currentOverStarted = inn.currentOverBalls.length > 0;
  const completedOvers = Math.floor(inn.legalBalls / 6);
  // If current over has already started (legal or non-legal ball), only next over is open.
  const nextOver = currentOverStarted ? completedOvers + 2 : completedOvers + 1;
  if (nextOver > TOTAL_OVERS) {
    if (innings === 1) {
      return { innings: 2, over: 1, cycle };
    }
    return null;
  }
  return { innings, over: nextOver, cycle };
}

function updateOverSummary(
  summaries: OverSummary[],
  innings: 1 | 2,
  over: number,
  ball: BallEvent,
  overEnded: boolean
): void {
  let summary = summaries.find((o) => o.innings === innings && o.over === over);
  if (!summary) {
    summary = { innings, over, runs: 0, wickets: 0, complete: false, balls: [] };
    summaries.push(summary);
  }
  summary.runs += ballTotalRuns(ball);
  if (ball.wicket) summary.wickets += 1;
  summary.balls.push(ballChipLabel(ball));
  if (overEnded) summary.complete = true;
}

export function reduceBall(state: MatchState, ball: BallEvent, teams: MatchTeams): MatchState {
  // Start fresh state on new cycle
  let base = state;
  if (ball.cycle !== state.cycle) {
    base = createInitialState(state.matchId, ball.cycle, teams, ball.seq - 1);
  }

  const innings1 = cloneInnings(base.innings1);
  const innings2 = base.innings2 ? cloneInnings(base.innings2) : null;
  let activeInn: InningsState;
  let nextInnings2 = innings2;

  if (ball.innings === 1) {
    activeInn = innings1;
  } else {
    if (!nextInnings2) {
      nextInnings2 = createEmptyInnings(2, teams.away.name, teams.home.name);
    }
    activeInn = nextInnings2;
  }

  // Track if we rolled into a new over
  const prevOverNum = activeInn.currentOverBalls[0]?.over;
  if (prevOverNum !== undefined && prevOverNum !== ball.over) {
    activeInn.currentOverBalls = [];
  }

  const totalRuns = ballTotalRuns(ball);
  activeInn.runs += totalRuns;
  if (ball.legal) activeInn.legalBalls += 1;
  activeInn.overs = formatOvers(activeInn.legalBalls);
  activeInn.runRate = calcRunRate(activeInn.runs, activeInn.legalBalls);

  // Extras
  if (ball.extras.type !== 'none') {
    activeInn.extras.total += ball.extras.runs;
    activeInn.extras[ball.extras.type] += ball.extras.runs;
  }

  // Boundaries (only off the bat)
  if (ball.runsBat === 4) activeInn.fours += 1;
  if (ball.runsBat === 6) activeInn.sixes += 1;

  // Batter stats (wides do not count as ball faced; byes/legbyes do not credit batter runs)
  const striker = getOrCreateBatter(activeInn.batters, ball.striker);
  getOrCreateBatter(activeInn.batters, ball.nonStriker);
  if (ball.extras.type !== 'wide') {
    striker.balls += 1;
  }
  striker.runs += ball.runsBat;
  if (ball.runsBat === 4) striker.fours += 1;
  if (ball.runsBat === 6) striker.sixes += 1;
  striker.strikeRate = striker.balls > 0 ? Number(((striker.runs * 100) / striker.balls).toFixed(1)) : 0;

  // Bowler stats (byes and legbyes are NOT charged to bowler)
  const bowler = getOrCreateBowler(activeInn.bowlers, ball.bowler);
  if (ball.legal) bowler.balls += 1;
  bowler.overs = formatOvers(bowler.balls);
  const bowlerRuns =
    ball.extras.type === 'bye' || ball.extras.type === 'legbye' ? 0 : ball.runsBat + ball.extras.runs;
  bowler.runs += bowlerRuns;
  if (ball.wicket && ball.wicket.kind !== 'runout') {
    bowler.wickets += 1;
  }
  bowler.economy = bowler.balls > 0 ? Number(((bowler.runs * 6) / bowler.balls).toFixed(2)) : 0;

  // Partnership
  if (!activeInn.partnership.batters) {
    activeInn.partnership.batters = [ball.striker, ball.nonStriker];
  }
  activeInn.partnership.runs += totalRuns;
  if (ball.extras.type !== 'wide') {
    activeInn.partnership.balls += 1;
  }

  // Current over tracking
  activeInn.currentOverBalls.push(ball);
  const legalInThisOver = activeInn.currentOverBalls.filter((b) => b.legal).length;
  const overCompleted = ball.legal && legalInThisOver === 6;

  if (overCompleted) {
    const overBowlerRuns = activeInn.currentOverBalls.reduce((sum, b) => {
      if (b.extras.type === 'bye' || b.extras.type === 'legbye') return sum;
      return sum + b.runsBat + b.extras.runs;
    }, 0);
    if (overBowlerRuns === 0) {
      bowler.maidens += 1;
    }
  }

  // Wicket
  if (ball.wicket) {
    activeInn.wickets += 1;
    const outBatter = getOrCreateBatter(activeInn.batters, ball.wicket.playerOut);
    outBatter.out = true;
    outBatter.howOut = ball.wicket.fielder
      ? `${ball.wicket.kind} (${ball.wicket.fielder})`
      : ball.wicket.kind;
    activeInn.lastWicket = {
      playerOut: ball.wicket.playerOut,
      kind: ball.wicket.kind,
      score: `${activeInn.runs}/${activeInn.wickets}`,
      over: activeInn.overs
    };
    activeInn.partnership = { runs: 0, balls: 0, batters: null };
  }

  // Free hit flag after no-ball
  activeInn.freeHit = ball.extras.type === 'noball';
  activeInn.striker = ball.striker;
  activeInn.nonStriker = ball.nonStriker;
  activeInn.bowler = ball.bowler;

  const target = ball.innings === 2 ? innings1.runs + 1 : base.target;
  const targetChased = ball.innings === 2 && target !== null && activeInn.runs >= target;
  const allOut = activeInn.wickets >= MAX_WICKETS;
  const oversDone = activeInn.legalBalls >= TOTAL_OVERS * 6;
  const inningsEnded = allOut || oversDone || targetChased;

  if (inningsEnded) {
    activeInn.completed = true;
  }

  updateOverSummary(activeInn.overSummaries, ball.innings, ball.over, ball, overCompleted || inningsEnded);

  let phase: MatchState['phase'] = 'live';
  let result: string | null = null;
  if (ball.innings === 1 && inningsEnded) {
    phase = 'innings_break';
  } else if (ball.innings === 2 && inningsEnded) {
    phase = 'complete';
    if (targetChased && target !== null) {
      const wicketsLeft = MAX_WICKETS - activeInn.wickets;
      result = `${activeInn.battingTeam} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? '' : 's'}`;
    } else if (target !== null && activeInn.runs === target - 1) {
      result = 'Match tied';
    } else {
      const margin = (target ?? innings1.runs + 1) - 1 - activeInn.runs;
      result = `${innings1.battingTeam} won by ${margin} run${margin === 1 ? '' : 's'}`;
    }
  }

  const nextTarget = ball.innings === 1 && inningsEnded ? innings1.runs + 1 : target;
  const openPrediction = computeOpenPrediction(ball.cycle, phase, ball.innings, activeInn);
  const recentBalls = [...base.recentBalls, ball].slice(-30);

  return {
    matchId: base.matchId,
    cycle: ball.cycle,
    seq: ball.seq,
    innings: ball.innings,
    phase,
    target: nextTarget,
    result,
    battingTeam: activeInn.battingTeam,
    bowlingTeam: activeInn.bowlingTeam,
    runs: activeInn.runs,
    wickets: activeInn.wickets,
    legalBalls: activeInn.legalBalls,
    overs: activeInn.overs,
    runRate: activeInn.runRate,
    requiredRate: ball.innings === 2 ? calcRequiredRate(nextTarget, activeInn.runs, activeInn.legalBalls) : null,
    striker: activeInn.striker,
    nonStriker: activeInn.nonStriker,
    bowler: activeInn.bowler,
    freeHit: activeInn.freeHit,
    openPrediction,
    innings1,
    innings2: nextInnings2,
    recentBalls,
    lastUpdatedTs: ball.ts
  };
}

export function reduceBalls(matchId: string, cycle: number, teams: MatchTeams, balls: BallEvent[]): MatchState {
  let state = createInitialState(matchId, cycle, teams, 0);
  for (const ball of balls) {
    state = reduceBall(state, ball, teams);
  }
  return state;
}

export function getActiveInnings(state: MatchState): InningsState {
  return state.innings === 2 && state.innings2 ? state.innings2 : state.innings1;
}

export function getTopScorer(inn: InningsState): BatterStat | null {
  const list = Object.values(inn.batters);
  if (list.length === 0) return null;
  list.sort((a, b) => b.runs - a.runs || a.balls - b.balls);
  return list[0];
}

export function getBestBowler(inn: InningsState): BowlerStat | null {
  const list = Object.values(inn.bowlers);
  if (list.length === 0) return null;
  list.sort((a, b) => b.wickets - a.wickets || a.runs - b.runs || b.balls - a.balls);
  return list[0];
}
