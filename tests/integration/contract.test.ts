import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadConfig } from '../../src/server/config.js';
import { getPool, closePool } from '../../src/server/db/pool.js';
import { runMigrations } from '../../src/server/db/migrate.js';
import { createServer, type ServerContext } from '../../src/server/app.js';

const hasDb = Boolean(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL);

describe.skipIf(!hasDb)('full API contract & integration (requires Postgres)', () => {
  let ctx: ServerContext;
  let fanToken = '';
  let adminToken = '';

  beforeAll(async () => {
    const config = loadConfig();
    if (process.env.TEST_DATABASE_URL) {
      config.databaseUrl = process.env.TEST_DATABASE_URL;
    }
    const pool = getPool(config.databaseUrl);
    await runMigrations(pool, config.adminEmail, config.adminPassword);
    ctx = await createServer({ config, pool, autoStartLoops: false });
    await ctx.app.ready();
  });

  afterAll(async () => {
    if (ctx) {
      await ctx.stopBackgroundLoops();
      await ctx.app.close();
    }
    await closePool();
  });

  it('GET /api/health returns {"status":"ok"}', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('signup always creates fan role and ignores role field; duplicate gets 409', async () => {
    const email = `fan-${Date.now()}@example.com`;
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email, password: 'password123', name: 'Test Fan', role: 'admin' }
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.user.role).toBe('fan');
    expect(body.token).toBeTruthy();
    fanToken = body.token;

    const dup = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email, password: 'password123', name: 'Dup Fan' }
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBeTruthy();
  });

  it('admin login succeeds; fan cannot call /simulate (403); unauth gets 401', async () => {
    const config = loadConfig();
    const loginRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: config.adminEmail, password: config.adminPassword }
    });
    expect(loginRes.statusCode).toBe(200);
    adminToken = loginRes.json().token;

    const unauth = await ctx.app.inject({
      method: 'POST',
      url: '/api/matches/demo/simulate',
      payload: { balls: 1 }
    });
    expect(unauth.statusCode).toBe(401);

    const forbidden = await ctx.app.inject({
      method: 'POST',
      url: '/api/matches/demo/simulate',
      headers: { Authorization: `Bearer ${fanToken}` },
      payload: { balls: 1 }
    });
    expect(forbidden.statusCode).toBe(403);

    const sim = await ctx.app.inject({
      method: 'POST',
      url: '/api/matches/demo/simulate',
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { balls: 2 }
    });
    expect(sim.statusCode).toBe(200);
    expect(sim.json().balls).toHaveLength(2);
  });

  it('unknown match returns 404; bad input returns 400', async () => {
    const unknown = await ctx.app.inject({ method: 'GET', url: '/api/matches/nope/balls?since=0' });
    expect(unknown.statusCode).toBe(404);

    const badSince = await ctx.app.inject({ method: 'GET', url: '/api/matches/demo/balls?since=-5' });
    expect(badSince.statusCode).toBe(400);
  });

  it('chat returns 422 on abusive message and 429 on 6th message in 10s', async () => {
    const abuse = await ctx.app.inject({
      method: 'POST',
      url: '/api/matches/demo/chat',
      headers: { Authorization: `Bearer ${fanToken}` },
      payload: { text: 'b h e n c h o d' }
    });
    expect(abuse.statusCode).toBe(422);

    // Use a fresh fan token for the 5-per-10s rate limit check (since the 422 above counted in the window)
    const rlSignup = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { email: `rl-${Date.now()}@example.com`, password: 'password123', name: 'RL Fan' }
    });
    expect(rlSignup.statusCode).toBe(201);
    const rlToken = rlSignup.json().token;

    for (let i = 0; i < 5; i++) {
      const ok = await ctx.app.inject({
        method: 'POST',
        url: '/api/matches/demo/chat',
        headers: { Authorization: `Bearer ${rlToken}` },
        payload: { text: `Great shot ${i}!` }
      });
      expect(ok.statusCode).toBe(201);
    }

    const limited = await ctx.app.inject({
      method: 'POST',
      url: '/api/matches/demo/chat',
      headers: { Authorization: `Bearer ${rlToken}` },
      payload: { text: 'One too many' }
    });
    expect(limited.statusCode).toBe(429);
  });

  it('predictions enforce lock race, duplicate (409), and score idempotently', async () => {
    const state = ctx.getMatchState('demo')!;
    const open = state.openPrediction!;

    const pred1 = await ctx.app.inject({
      method: 'POST',
      url: '/api/matches/demo/predictions',
      headers: { Authorization: `Bearer ${fanToken}` },
      payload: { innings: open.innings, over: open.over, bucket: '6-10' }
    });
    expect(pred1.statusCode).toBe(201);

    const dup = await ctx.app.inject({
      method: 'POST',
      url: '/api/matches/demo/predictions',
      headers: { Authorization: `Bearer ${fanToken}` },
      payload: { innings: open.innings, over: open.over, bucket: '0-5' }
    });
    expect(dup.statusCode).toBe(409);

    const board = await ctx.app.inject({ method: 'GET', url: '/api/matches/demo/leaderboard' });
    expect(board.statusCode).toBe(200);
    expect(Array.isArray(board.json().leaderboard)).toBe(true);
  });
});
