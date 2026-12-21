export type Role = 'fan' | 'admin';

export type ExtraType = 'none' | 'wide' | 'noball' | 'bye' | 'legbye';

export type WicketKind = 'bowled' | 'caught' | 'lbw' | 'stumped' | 'runout' | 'hitwicket';

export type PredictionBucket = '0-5' | '6-10' | '11+';

export type CommentarySource = 'ai' | 'template';

export interface UserPublic {
  id: string;
  email: string;
  name: string;
  role: Role;
}

export interface BallExtras {
  type: ExtraType;
  runs: number;
}

export interface BallWicket {
  kind: WicketKind;
  playerOut: string;
  fielder?: string;
}

export interface BallScore {
  runs: number;
  wickets: number;
  overs: string;
  runRate: number;
  target: number | null;
}

export interface BallEvent {
  type: 'ball';
  seq: number;
  matchId: string;
  cycle: number;
  innings: 1 | 2;
  over: number; // 1-based (1..20)
  ball: number; // legal ball count within the over (0..6) or delivery index on wide/nb before legal ball
  legal: boolean;
  striker: string;
  nonStriker: string;
  bowler: string;
  runsBat: number;
  extras: BallExtras;
  wicket: BallWicket | null;
  commentary: string;
  commentarySource: CommentarySource;
  ts: string;
  score: BallScore;
}

export interface OpenPrediction {
  innings: 1 | 2;
  over: number;
  cycle: number;
}

export interface BatterStat {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  out: boolean;
  howOut: string | null;
  strikeRate: number;
}

export interface BowlerStat {
  name: string;
  balls: number;
  overs: string;
  maidens: number;
  runs: number;
  wickets: number;
  economy: number;
}

export interface OverSummary {
  innings: 1 | 2;
  over: number;
  runs: number;
  wickets: number;
  complete: boolean;
  balls: string[];
}

export interface MatchTeams {
  home: { name: string; shortName: string; players: string[] };
  away: { name: string; shortName: string; players: string[] };
}

export interface InningsState {
  innings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  extras: { total: number; wide: number; noball: number; bye: number; legbye: number };
  fours: number;
  sixes: number;
  batters: Record<string, BatterStat>;
  bowlers: Record<string, BowlerStat>;
  currentOverBalls: BallEvent[];
  overSummaries: OverSummary[];
  lastWicket: { playerOut: string; kind: WicketKind; score: string; over: string } | null;
  partnership: { runs: number; balls: number; batters: [string, string] | null };
  completed: boolean;
  freeHit: boolean;
  striker: string | null;
  nonStriker: string | null;
  bowler: string | null;
}

export interface MatchState {
  matchId: string;
  cycle: number;
  seq: number;
  innings: 1 | 2;
  phase: 'live' | 'innings_break' | 'complete';
  target: number | null;
  result: string | null;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  requiredRate: number | null;
  striker: string | null;
  nonStriker: string | null;
  bowler: string | null;
  freeHit: boolean;
  openPrediction: OpenPrediction | null;
  innings1: InningsState;
  innings2: InningsState | null;
  recentBalls: BallEvent[];
  lastUpdatedTs: string | null;
}

export interface MatchSummary {
  id: string;
  title: string;
  status: string;
  teams: MatchTeams;
  cycle: number;
  seq: number;
  score: BallScore;
  innings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  openPrediction: OpenPrediction | null;
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
}

export interface ChatMessage {
  type: 'chat';
  id: string;
  matchId: string;
  userId: string;
  name: string;
  text: string;
  ts: string;
}

export interface InningsSummaryPayload {
  type: 'summary';
  matchId: string;
  cycle: number;
  innings: 1 | 2;
  highlights: string[];
  source: CommentarySource;
  ts: string;
}

export type WsServerMessage =
  | BallEvent
  | { type: 'state'; state: MatchState; leaderboard: LeaderboardEntry[]; chat: ChatMessage[]; summary?: InningsSummaryPayload | null }
  | { type: 'leaderboard'; matchId: string; leaderboard: LeaderboardEntry[] }
  | ChatMessage
  | InningsSummaryPayload
  | { type: 'pong'; ts: number };

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
  };
}
