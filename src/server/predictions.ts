import type pg from 'pg';
import type { LeaderboardEntry, PredictionBucket } from '../shared/types.js';
import { scorePrediction } from '../shared/reducer.js';
import { AppError } from './errors.js';

export async function createPrediction(
  pool: pg.Pool,
  params: {
    userId: string;
    matchId: string;
    cycle: number;
    innings: 1 | 2;
    over: number;
    bucket: PredictionBucket;
    openPrediction: { innings: 1 | 2; over: number; cycle: number } | null;
  }
): Promise<{ id: string; innings: number; over: number; bucket: PredictionBucket; cycle: number }> {
  const { userId, matchId, cycle, innings, over, bucket, openPrediction } = params;

  if (!openPrediction) {
    throw new AppError(409, 'PREDICTION_LOCKED', 'No over is currently open for predictions');
  }
  if (openPrediction.innings !== innings || openPrediction.over !== over || openPrediction.cycle !== cycle) {
    throw new AppError(
      409,
      'PREDICTION_LOCKED',
      `Only innings ${openPrediction.innings} over ${openPrediction.over} is open for predictions`
    );
  }

  // Atomic check in DB: ensure NO delivery (legal or not) has been persisted for this over yet
  const startedCheck = await pool.query(
    `SELECT 1 FROM balls
     WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND over_num = $4
     LIMIT 1`,
    [matchId, cycle, innings, over]
  );
  if ((startedCheck.rowCount || 0) > 0) {
    throw new AppError(409, 'PREDICTION_LOCKED', 'Over has already started; predictions are locked');
  }

  try {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO predictions (user_id, match_id, cycle, innings, over_num, bucket)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [userId, matchId, cycle, innings, over, bucket]
    );
    return { id: rows[0].id, innings, over, bucket, cycle };
  } catch (err: unknown) {
    const pgErr = err as { code?: string };
    if (pgErr?.code === '23505') {
      throw new AppError(409, 'DUPLICATE_PREDICTION', 'You already predicted this over');
    }
    throw err;
  }
}

/**
 * Idempotently scores all unscored predictions for a finished over.
 * Actual runs include ALL runs (bat + extras).
 */
export async function scoreOverPredictions(
  pool: pg.Pool,
  matchId: string,
  cycle: number,
  innings: 1 | 2,
  over: number,
  actualRuns: number
): Promise<number> {
  const { rows } = await pool.query<{ id: string; bucket: PredictionBucket }>(
    `SELECT id, bucket FROM predictions
     WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND over_num = $4 AND scored = FALSE`,
    [matchId, cycle, innings, over]
  );
  if (rows.length === 0) return 0;

  let scoredCount = 0;
  for (const row of rows) {
    const pts = scorePrediction(row.bucket, actualRuns);
    const res = await pool.query(
      `UPDATE predictions
       SET actual_runs = $2, points = $3, scored = TRUE
       WHERE id = $1 AND scored = FALSE`,
      [row.id, actualRuns, pts]
    );
    scoredCount += res.rowCount || 0;
  }
  return scoredCount;
}

export async function getLeaderboard(pool: pg.Pool, matchId: string): Promise<LeaderboardEntry[]> {
  const { rows } = await pool.query<{ user_id: string; name: string; points: string }>(
    `SELECT p.user_id, u.name, COALESCE(SUM(p.points), 0)::int AS points
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1 AND p.scored = TRUE
     GROUP BY p.user_id, u.name
     ORDER BY points DESC, u.name ASC
     LIMIT 50`,
    [matchId]
  );

  return rows.map((r, idx) => ({
    rank: idx + 1,
    userId: r.user_id,
    name: r.name,
    points: Number(r.points)
  }));
}
