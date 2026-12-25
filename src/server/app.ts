import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { WebSocketServer } from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { z } from 'zod';
import type {
  BallEvent,
  ChatMessage,
  InningsSummaryPayload,
  MatchState,
  MatchTeams,
  PredictionBucket,
  UserPublic,
  WsServerMessage
} from '../shared/types.js';
import {
  ballTotalRuns,
  createInitialState,
  reduceBall,
  reduceBalls
} from '../shared/reducer.js';
import type { AppConfig } from './config.js';
import {
  SlidingWindowLimiter,
  createAuthMiddleware,
  hashPassword,
  signToken,
  verifyPassword
} from './auth.js';
import { AppError, formatErrorHandler, sendError } from './errors.js';
import { DEMO_MATCH_ID, DEMO_MATCH_TITLE, DEMO_TEAMS, MatchSimulator } from './simulator.js';
import { RealtimeHub } from './realtime.js';
import { createPrediction, getLeaderboard, scoreOverPredictions } from './predictions.js';
import { escapeHtml, moderateMessage } from './moderation.js';
import { LlmClient } from './llm.js';
import { CommentaryCache } from './commentary.js';
import { askMatch } from './ask.js';
import { generateInningsSummary } from './summary.js';
import { PushService } from './push.js';
import { createRedisCoordinator, type RedisCoordinator } from './redis.js';

const RETAIN_BALLS_LIMIT = 20_000;
const LEADER_LOCK_KEY = 'krikbuzz:sim:leader';
const LEADER_LOCK_TTL_MS = 10_000;
const PUBSUB_CHANNEL = 'krikbuzz:events';

const signupSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(6).max(200),
  name: z.string().min(1).max(80)
});

const loginSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(1).max(200)
});

const predictionSchema = z.object({
  innings: z.union([z.literal(1), z.literal(2)]),
  over: z.number().int().min(1).max(20),
  bucket: z.enum(['0-5', '6-10', '11+'])
});

const chatSchema = z.object({
  text: z.string().trim().min(1).max(300)
});

const askSchema = z.object({
  question: z.string().trim().min(1).max(300)
});

const simulateSchema = z.object({
  balls: z.number().int().min(1).max(30).optional().default(1)
});

const pushSubscribeSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1)
  })
});

export interface ServerContext {
  app: FastifyInstance;
  hub: RealtimeHub;
  simulator: MatchSimulator;
  redis: RedisCoordinator;
  emitNextBall(): Promise<BallEvent>;
  simulateCount(count: number): Promise<BallEvent[]>;
  getMatchState(matchId: string): MatchState | null;
  startBackgroundLoops(): void;
  stopBackgroundLoops(): Promise<void>;
}

export interface CreateServerOptions {
  config: AppConfig;
  pool: pg.Pool;
  llm?: LlmClient;
  autoStartLoops?: boolean;
}

export async function createServer(options: CreateServerOptions): Promise<ServerContext> {
  const { config, pool } = options;
  const llm =
    options.llm ??
    new LlmClient({
      geminiApiKey: config.geminiApiKey,
      geminiModel: config.geminiModel,
      groqApiKey: config.groqApiKey,
      groqModel: config.groqModel,
      neonAiGatewayUrl: config.neonAiGatewayUrl,
      timeoutMs: 2500
    });

  const redis = createRedisCoordinator(config.redisUrl);
  const push = new PushService(pool, {
    publicKey: config.vapidPublicKey,
    privateKey: config.vapidPrivateKey,
    subject: config.vapidSubject
  });
  const commentaryCache = new CommentaryCache(pool, llm, DEMO_TEAMS);
  await commentaryCache.loadFromDb();

  const simulator = new MatchSimulator(DEMO_MATCH_ID, DEMO_TEAMS, 20261227, commentaryCache);

  // Resume match state from DB
  const matchRowRes = await pool.query<{ id: string; teams: MatchTeams; current_cycle: number; last_seq: string }>(
    `SELECT id, teams, current_cycle, last_seq FROM matches WHERE id = $1`,
    [DEMO_MATCH_ID]
  );
  if (!matchRowRes.rows[0]) {
    await pool.query(
      `INSERT INTO matches (id, title, status, teams, current_cycle, last_seq)
       VALUES ($1, $2, 'live', $3::jsonb, 1, 0)
       ON CONFLICT (id) DO NOTHING`,
      [DEMO_MATCH_ID, DEMO_MATCH_TITLE, JSON.stringify(DEMO_TEAMS)]
    );
  }

  const maxSeqRes = await pool.query<{ max_seq: string | null; max_cycle: number | null }>(
    `SELECT MAX(seq) AS max_seq, MAX(cycle) AS max_cycle FROM balls WHERE match_id = $1`,
    [DEMO_MATCH_ID]
  );
  const lastSeq = Number(maxSeqRes.rows[0]?.max_seq || 0);
  const currentCycle = Number(maxSeqRes.rows[0]?.max_cycle || 1);

  const cycleBallsRes = await pool.query<{ payload: BallEvent }>(
    `SELECT payload FROM balls WHERE match_id = $1 AND cycle = $2 ORDER BY seq ASC`,
    [DEMO_MATCH_ID, currentCycle]
  );
  const cycleBalls = cycleBallsRes.rows.map((r) => r.payload);
  simulator.resume(lastSeq, currentCycle, cycleBalls.length);

  let matchState: MatchState =
    cycleBalls.length > 0
      ? reduceBalls(DEMO_MATCH_ID, currentCycle, DEMO_TEAMS, cycleBalls)
      : createInitialState(DEMO_MATCH_ID, currentCycle, DEMO_TEAMS, lastSeq);

  let latestSummary: InningsSummaryPayload | null = null;
  let lastOverKey = '';
  let lastOverRuns = 0;

  // Replay last over tracking from cycleBalls
  if (cycleBalls.length > 0) {
    const last = cycleBalls[cycleBalls.length - 1];
    lastOverKey = `${last.cycle}:${last.innings}:${last.over}`;
    lastOverRuns = cycleBalls
      .filter((b) => b.cycle === last.cycle && b.innings === last.innings && b.over === last.over)
      .reduce((sum, b) => sum + ballTotalRuns(b), 0);
  }

  const loadBallsSince = async (matchId: string, sinceSeq: number): Promise<BallEvent[]> => {
    const { rows } = await pool.query<{ payload: BallEvent }>(
      `SELECT payload FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT 2000`,
      [matchId, sinceSeq]
    );
    return rows.map((r) => r.payload);
  };

  const loadRecentChat = async (matchId: string): Promise<ChatMessage[]> => {
    const { rows } = await pool.query<{
      id: string;
      match_id: string;
      user_id: string;
      user_name: string;
      text: string;
      created_at: Date;
    }>(
      `SELECT id, match_id, user_id, user_name, text, created_at
       FROM chat_messages WHERE match_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [matchId]
    );
    return rows.reverse().map((r) => ({
      type: 'chat',
      id: r.id,
      matchId: r.match_id,
      userId: r.user_id,
      name: r.user_name,
      text: r.text,
      ts: new Date(r.created_at).toISOString()
    }));
  };

  const hub = new RealtimeHub({
    loadBallsSince,
    async buildSnapshot(matchId: string): Promise<WsServerMessage | null> {
      if (matchId !== DEMO_MATCH_ID) return null;
      const [leaderboard, chat] = await Promise.all([
        getLeaderboard(pool, matchId),
        loadRecentChat(matchId)
      ]);
      return {
        type: 'state',
        state: matchState,
        leaderboard,
        chat,
        summary: latestSummary
      };
    }
  });

  // Pre-populate ring buffer with recent balls (up to 1000)
  const ringSeedRes = await pool.query<{ payload: BallEvent }>(
    `SELECT payload FROM (
       SELECT payload, seq FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1000
     ) sub ORDER BY seq ASC`,
    [DEMO_MATCH_ID]
  );
  for (const r of ringSeedRes.rows) {
    hub.recordBall(r.payload);
  }

  // Subscribe to Redis pub/sub for cross-instance fan-out when REDIS_URL is set
  if (redis.enabled) {
    await redis
      .subscribe(PUBSUB_CHANNEL, (_channel, raw) => {
        try {
          const envelope = JSON.parse(raw) as { origin: string; msg: WsServerMessage };
          if (envelope.origin === redis.instanceId) return;
          const msg = envelope.msg;
          if (msg.type === 'ball') {
            hub.recordBall(msg);
            matchState = reduceBall(matchState, msg, DEMO_TEAMS);
            hub.broadcast(msg.matchId, msg);
          } else if (msg.type === 'chat' || msg.type === 'leaderboard' || msg.type === 'summary') {
            hub.broadcast(msg.matchId, msg);
          }
        } catch {
          // ignore malformed pub/sub message
        }
      })
      .catch(() => {});
  }

  const publishEvent = (matchId: string, msg: WsServerMessage): void => {
    hub.broadcast(matchId, msg);
    if (redis.enabled) {
      redis
        .publish(PUBSUB_CHANNEL, JSON.stringify({ origin: redis.instanceId, msg }))
        .catch(() => {});
    }
  };

  let emitInFlight = false;
  let ballEmitCount = 0;

  const emitNextBall = async (): Promise<BallEvent> => {
    // Simple serialization lock within this instance
    while (emitInFlight) {
      await new Promise((r) => setTimeout(r, 15));
    }
    emitInFlight = true;
    try {
      const { ball, inningsEnded } = simulator.nextBall();
      const prevOverKey = lastOverKey;
      const prevOverRuns = lastOverRuns;
      const newOverKey = `${ball.cycle}:${ball.innings}:${ball.over}`;

      // 1. Persist FIRST (persist-then-broadcast guarantee)
      await pool.query(
        `INSERT INTO balls (match_id, seq, cycle, innings, over_num, ball_num, legal, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [
          ball.matchId,
          ball.seq,
          ball.cycle,
          ball.innings,
          ball.over,
          ball.ball,
          ball.legal,
          JSON.stringify(ball)
        ]
      );
      await pool.query(
        `UPDATE matches SET current_cycle = $2, last_seq = $3 WHERE id = $1`,
        [ball.matchId, ball.cycle, ball.seq]
      );

      // 2. Update in-memory ring & reduced state
      hub.recordBall(ball);
      matchState = reduceBall(matchState, ball, DEMO_TEAMS);

      // 3. Broadcast ball event once serialized
      publishEvent(ball.matchId, ball);

      // 4. Score completed over idempotently (when over changes or innings ends)
      let completedOverToScore: { cycle: number; innings: 1 | 2; over: number; runs: number } | null = null;
      if (prevOverKey && prevOverKey !== newOverKey) {
        const [pc, pi, po] = prevOverKey.split(':').map(Number);
        completedOverToScore = {
          cycle: pc,
          innings: pi as 1 | 2,
          over: po,
          runs: prevOverRuns
        };
      }

      if (prevOverKey === newOverKey) {
        lastOverRuns += ballTotalRuns(ball);
      } else {
        lastOverKey = newOverKey;
        lastOverRuns = ballTotalRuns(ball);
      }

      if (completedOverToScore) {
        const scored = await scoreOverPredictions(
          pool,
          ball.matchId,
          completedOverToScore.cycle,
          completedOverToScore.innings,
          completedOverToScore.over,
          completedOverToScore.runs
        );
        if (scored > 0) {
          const leaderboard = await getLeaderboard(pool, ball.matchId);
          publishEvent(ball.matchId, { type: 'leaderboard', matchId: ball.matchId, leaderboard });
        }
      }

      if (inningsEnded) {
        // Score the final over of the innings as well
        const scoredFinal = await scoreOverPredictions(
          pool,
          ball.matchId,
          ball.cycle,
          ball.innings,
          ball.over,
          lastOverRuns
        );
        if (scoredFinal > 0) {
          const leaderboard = await getLeaderboard(pool, ball.matchId);
          publishEvent(ball.matchId, { type: 'leaderboard', matchId: ball.matchId, leaderboard });
        }
        lastOverKey = '';
        lastOverRuns = 0;

        // Generate & broadcast innings summary (non-blocking if LLM slow)
        const targetInn = ball.innings === 1 ? matchState.innings1 : matchState.innings2;
        if (targetInn) {
          generateInningsSummary(pool, ball.matchId, ball.cycle, targetInn, llm)
            .then((summary) => {
              latestSummary = summary;
              publishEvent(ball.matchId, summary);
            })
            .catch(() => {});
        }
      }

      // 5. Web Push for wickets (non-blocking)
      if (ball.wicket) {
        push
          .notifyWicket(
            `WICKET! ${ball.wicket.playerOut} out`,
            `${ball.score.runs}/${ball.score.wickets} (${ball.score.overs} ov) - ${ball.commentary}`,
            ball.matchId
          )
          .catch(() => {});
      }

      // 6. Periodic retention cleanup (keep latest 20,000 balls)
      ballEmitCount += 1;
      if (ballEmitCount % 200 === 0) {
        pool
          .query(
            `DELETE FROM balls
             WHERE match_id = $1
               AND seq <= (SELECT COALESCE(MAX(seq), 0) - $2 FROM balls WHERE match_id = $1)`,
            [DEMO_MATCH_ID, RETAIN_BALLS_LIMIT]
          )
          .catch(() => {});
      }

      // 7. Kick background commentary warmer ahead of simulator (never blocks ball)
      if (ballEmitCount % 10 === 1) {
        const upcoming = simulator.peekNext(25);
        commentaryCache.warmBatch(upcoming).catch(() => {});
      }

      return ball;
    } finally {
      emitInFlight = false;
    }
  };

  const simulateCount = async (count: number): Promise<BallEvent[]> => {
    const out: BallEvent[] = [];
    for (let i = 0; i < count; i++) {
      out.push(await emitNextBall());
    }
    return out;
  };

  // Fastify setup
  const app = Fastify({ logger: false });
  app.setErrorHandler(formatErrorHandler);
  await app.register(cors, { origin: true });

  const { requireAuth, requireAdmin, optionalAuth } = createAuthMiddleware(config.jwtSecret);
  const loginLimiterMem = new SlidingWindowLimiter(10, 60_000);
  const chatLimiterMem = new SlidingWindowLimiter(5, 10_000);

  const checkRateLimit = async (
    key: string,
    max: number,
    windowMs: number,
    mem: SlidingWindowLimiter
  ): Promise<boolean> => {
    if (redis.enabled) {
      const redisRes = await redis.slidingWindowAllow(`rl:${key}`, max, windowMs);
      if (redisRes !== null) return redisRes;
    }
    return mem.allow(key);
  };

  // Health (no DB dependency)
  app.get('/api/health', async () => ({ status: 'ok' }));

  // Auth routes
  app.post('/api/auth/signup', async (req, reply) => {
    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'INVALID_INPUT', parsed.error.issues[0]?.message || 'Invalid signup input');
    }
    const email = parsed.data.email.toLowerCase().trim();
    const name = escapeHtml(parsed.data.name.trim());
    const passwordHash = await hashPassword(parsed.data.password);

    try {
      // Role is ALWAYS 'fan' on signup; any role field in request body is ignored
      const { rows } = await pool.query<{ id: string; email: string; name: string; role: 'fan' | 'admin' }>(
        `INSERT INTO users (email, password_hash, name, role)
         VALUES ($1, $2, $3, 'fan')
         RETURNING id, email, name, role`,
        [email, passwordHash, name]
      );
      const user: UserPublic = rows[0];
      const token = signToken(user, config.jwtSecret);
      return reply.code(201).send({ token, user });
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr?.code === '23505') {
        return sendError(reply, 409, 'EMAIL_EXISTS', 'An account with this email already exists');
      }
      throw err;
    }
  });

  app.post('/api/auth/login', async (req, reply) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'INVALID_INPUT', parsed.error.issues[0]?.message || 'Invalid login input');
    }
    const ip = req.ip || 'unknown';
    const email = parsed.data.email.toLowerCase().trim();
    const allowed = await checkRateLimit(`login:${ip}:${email}`, 10, 60_000, loginLimiterMem);
    if (!allowed) {
      return sendError(reply, 429, 'RATE_LIMIT', 'Too many login attempts. Please wait a minute.');
    }

    const { rows } = await pool.query<{
      id: string;
      email: string;
      name: string;
      role: 'fan' | 'admin';
      password_hash: string;
    }>(`SELECT id, email, name, role, password_hash FROM users WHERE email = $1`, [email]);

    const row = rows[0];
    if (!row || !(await verifyPassword(parsed.data.password, row.password_hash))) {
      return sendError(reply, 401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const user: UserPublic = { id: row.id, email: row.email, name: row.name, role: row.role };
    const token = signToken(user, config.jwtSecret);
    return { token, user };
  });

  app.get('/api/auth/me', { preHandler: requireAuth }, async (req) => {
    return { user: req.user };
  });

  // Match routes
  app.get('/api/matches', async () => {
    return {
      matches: [
        {
          id: DEMO_MATCH_ID,
          title: DEMO_MATCH_TITLE,
          status: 'live',
          teams: DEMO_TEAMS,
          cycle: matchState.cycle,
          seq: matchState.seq,
          innings: matchState.innings,
          battingTeam: matchState.battingTeam,
          bowlingTeam: matchState.bowlingTeam,
          score: {
            runs: matchState.runs,
            wickets: matchState.wickets,
            overs: matchState.overs,
            runRate: matchState.runRate,
            target: matchState.target
          },
          openPrediction: matchState.openPrediction
        }
      ]
    };
  });

  app.get<{ Params: { id: string } }>('/api/matches/:id/state', async (req, reply) => {
    if (req.params.id !== DEMO_MATCH_ID) {
      return sendError(reply, 404, 'MATCH_NOT_FOUND', 'Match not found');
    }
    const [leaderboard, chat] = await Promise.all([
      getLeaderboard(pool, DEMO_MATCH_ID),
      loadRecentChat(DEMO_MATCH_ID)
    ]);
    return {
      state: matchState,
      leaderboard,
      chat,
      summary: latestSummary
    };
  });

  app.get<{ Params: { id: string }; Querystring: { since?: string } }>(
    '/api/matches/:id/balls',
    async (req, reply) => {
      if (req.params.id !== DEMO_MATCH_ID) {
        return sendError(reply, 404, 'MATCH_NOT_FOUND', 'Match not found');
      }
      const sinceRaw = req.query.since;
      let since = 0;
      if (sinceRaw !== undefined && sinceRaw !== '') {
        since = Number(sinceRaw);
        if (!Number.isInteger(since) || since < 0) {
          return sendError(reply, 400, 'INVALID_SINCE', '`since` must be a non-negative integer');
        }
      }
      const balls = await hub.getBallsSince(DEMO_MATCH_ID, since);
      balls.sort((a, b) => a.seq - b.seq);
      return { balls };
    }
  );

  // Predictions
  app.post<{ Params: { id: string } }>(
    '/api/matches/:id/predictions',
    { preHandler: requireAuth },
    async (req, reply) => {
      if (req.params.id !== DEMO_MATCH_ID) {
        return sendError(reply, 404, 'MATCH_NOT_FOUND', 'Match not found');
      }
      const parsed = predictionSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(reply, 400, 'INVALID_INPUT', parsed.error.issues[0]?.message || 'Invalid prediction');
      }
      const prediction = await createPrediction(pool, {
        userId: req.user!.id,
        matchId: DEMO_MATCH_ID,
        cycle: matchState.cycle,
        innings: parsed.data.innings,
        over: parsed.data.over,
        bucket: parsed.data.bucket as PredictionBucket,
        openPrediction: matchState.openPrediction
      });
      return reply.code(201).send({ prediction });
    }
  );

  app.get<{ Params: { id: string } }>('/api/matches/:id/leaderboard', async (req, reply) => {
    if (req.params.id !== DEMO_MATCH_ID) {
      return sendError(reply, 404, 'MATCH_NOT_FOUND', 'Match not found');
    }
    const leaderboard = await getLeaderboard(pool, DEMO_MATCH_ID);
    return { leaderboard };
  });

  // Chat
  app.get<{ Params: { id: string } }>('/api/matches/:id/chat', async (req, reply) => {
    if (req.params.id !== DEMO_MATCH_ID) {
      return sendError(reply, 404, 'MATCH_NOT_FOUND', 'Match not found');
    }
    const messages = await loadRecentChat(DEMO_MATCH_ID);
    return { messages };
  });

  app.post<{ Params: { id: string } }>(
    '/api/matches/:id/chat',
    { preHandler: requireAuth },
    async (req, reply) => {
      if (req.params.id !== DEMO_MATCH_ID) {
        return sendError(reply, 404, 'MATCH_NOT_FOUND', 'Match not found');
      }
      const parsed = chatSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(reply, 400, 'INVALID_INPUT', 'Message must be between 1 and 300 characters');
      }

      const allowed = await checkRateLimit(`chat:${req.user!.id}`, 5, 10_000, chatLimiterMem);
      if (!allowed) {
        return sendError(reply, 429, 'RATE_LIMIT', 'Rate limit exceeded: max 5 messages per 10 seconds');
      }

      const mod = await moderateMessage(parsed.data.text, llm);
      if (!mod.allowed) {
        return sendError(reply, 422, 'ABUSIVE_CONTENT', 'Message blocked by moderation policy');
      }

      const safeText = escapeHtml(parsed.data.text);
      const { rows } = await pool.query<{ id: string; created_at: Date }>(
        `INSERT INTO chat_messages (match_id, user_id, user_name, text)
         VALUES ($1, $2, $3, $4)
         RETURNING id, created_at`,
        [DEMO_MATCH_ID, req.user!.id, req.user!.name, safeText]
      );

      const chatMsg: ChatMessage = {
        type: 'chat',
        id: rows[0].id,
        matchId: DEMO_MATCH_ID,
        userId: req.user!.id,
        name: req.user!.name,
        text: safeText,
        ts: new Date(rows[0].created_at).toISOString()
      };
      publishEvent(DEMO_MATCH_ID, chatMsg);
      return reply.code(201).send({ message: chatMsg });
    }
  );

  // Ask the Match
  app.post<{ Params: { id: string } }>('/api/matches/:id/ask', async (req, reply) => {
    if (req.params.id !== DEMO_MATCH_ID) {
      return sendError(reply, 404, 'MATCH_NOT_FOUND', 'Match not found');
    }
    const parsed = askSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'INVALID_INPUT', 'Question must be between 1 and 300 characters');
    }

    const { rows } = await pool.query<{ payload: BallEvent }>(
      `SELECT payload FROM balls WHERE match_id = $1 AND cycle = $2 ORDER BY seq ASC`,
      [DEMO_MATCH_ID, matchState.cycle]
    );
    const balls = rows.map((r) => r.payload);
    const res = await askMatch(parsed.data.question, balls, DEMO_MATCH_ID, matchState.cycle, DEMO_TEAMS, llm);
    return { answer: res.answer };
  });

  // Innings Summary
  app.get<{ Params: { id: string } }>('/api/matches/:id/summary', async (req, reply) => {
    if (req.params.id !== DEMO_MATCH_ID) {
      return sendError(reply, 404, 'MATCH_NOT_FOUND', 'Match not found');
    }
    if (latestSummary) return { summary: latestSummary };
    const inn = matchState.innings2 ?? matchState.innings1;
    const summary = await generateInningsSummary(pool, DEMO_MATCH_ID, matchState.cycle, inn, llm);
    return { summary };
  });

  // Admin simulate endpoint
  app.post<{ Params: { id: string } }>(
    '/api/matches/:id/simulate',
    { preHandler: requireAdmin },
    async (req, reply) => {
      if (req.params.id !== DEMO_MATCH_ID) {
        return sendError(reply, 404, 'MATCH_NOT_FOUND', 'Match not found');
      }
      const parsed = simulateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return sendError(reply, 400, 'INVALID_INPUT', '`balls` must be an integer between 1 and 30');
      }
      const balls = await simulateCount(parsed.data.balls);
      return { balls, count: balls.length, state: matchState };
    }
  );

  // Web Push endpoints
  app.get('/api/push/vapid-key', async () => {
    return { publicKey: push.publicKey };
  });

  app.post('/api/push/subscribe', async (req, reply) => {
    const user = optionalAuth(req);
    const parsed = pushSubscribeSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'INVALID_SUBSCRIPTION', 'Invalid push subscription payload');
    }
    await push.subscribe(parsed.data, user?.id);
    return reply.code(201).send({ ok: true });
  });

  app.delete('/api/push/subscribe', async (req, reply) => {
    const body = req.body as { endpoint?: string } | undefined;
    if (!body?.endpoint || typeof body.endpoint !== 'string') {
      return sendError(reply, 400, 'INVALID_INPUT', 'Subscription endpoint required');
    }
    await push.unsubscribe(body.endpoint);
    return { ok: true };
  });

  // Static client serving (if dist/client exists)
  const clientDist = path.resolve(process.cwd(), 'dist/client');
  if (fs.existsSync(clientDist)) {
    await app.register(fastifyStatic, {
      root: clientDist,
      prefix: '/'
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/ws')) {
        return sendError(reply, 404, 'NOT_FOUND', 'Route not found');
      }
      return reply.sendFile('index.html');
    });
  } else {
    app.setNotFoundHandler((_req, reply) => {
      return sendError(reply, 404, 'NOT_FOUND', 'Route not found');
    });
  }

  // Attach WebSocket server on the shared HTTP server
  const wss = new WebSocketServer({ server: app.server, path: '/ws' });
  hub.attach(wss);

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url || '/ws', 'http://localhost');
    const matchId = url.searchParams.get('matchId') || DEMO_MATCH_ID;
    if (matchId !== DEMO_MATCH_ID) {
      ws.send(JSON.stringify({ error: { code: 'MATCH_NOT_FOUND', message: 'Match not found' } }));
      ws.close(1008, 'Unknown match');
      return;
    }
    const sinceParam = url.searchParams.get('since');
    const sinceSeq = sinceParam !== null && sinceParam !== '' ? Number(sinceParam) : null;
    hub.handleConnection(ws, matchId, sinceSeq).catch(() => {
      ws.terminate();
    });
  });

  // Drift-corrected simulator loop with optional Redis leader election
  let stopped = true;
  let simTimer: ReturnType<typeof setTimeout> | null = null;
  let nextTickAt = 0;

  const scheduleNextTick = (): void => {
    if (stopped) return;
    const interval = Math.max(200, config.ballIntervalMs);
    if (nextTickAt === 0) {
      nextTickAt = Date.now() + interval;
    } else {
      nextTickAt += interval;
      if (nextTickAt < Date.now() - interval) {
        nextTickAt = Date.now() + interval;
      }
    }
    const delay = Math.max(10, nextTickAt - Date.now());
    simTimer = setTimeout(async () => {
      try {
        let isLeader = true;
        if (redis.enabled) {
          isLeader =
            (await redis.renewLeaderLock(LEADER_LOCK_KEY, LEADER_LOCK_TTL_MS)) ||
            (await redis.acquireLeaderLock(LEADER_LOCK_KEY, LEADER_LOCK_TTL_MS));
        }
        if (isLeader) {
          await emitNextBall();
        }
      } catch {
        // Keep loop alive on transient DB error
      }
      scheduleNextTick();
    }, delay);
  };

  const startBackgroundLoops = (): void => {
    if (!stopped) return;
    stopped = false;
    nextTickAt = 0;
    commentaryCache.warmBatch(simulator.peekNext(25)).catch(() => {});
    scheduleNextTick();
  };

  const stopBackgroundLoops = async (): Promise<void> => {
    stopped = true;
    if (simTimer) {
      clearTimeout(simTimer);
      simTimer = null;
    }
    hub.closeAll();
    wss.close();
    if (redis.enabled) {
      await redis.releaseLeaderLock(LEADER_LOCK_KEY);
      await redis.close();
    }
  };

  if (options.autoStartLoops) {
    startBackgroundLoops();
  }

  return {
    app,
    hub,
    simulator,
    redis,
    emitNextBall,
    simulateCount,
    getMatchState: (id: string) => (id === DEMO_MATCH_ID ? matchState : null),
    startBackgroundLoops,
    stopBackgroundLoops
  };
}

// Re-export helper for tests
export { AppError };
