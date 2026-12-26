import WebSocket from 'ws';
import type { BallEvent } from '../src/shared/types.js';

const baseUrl = (process.argv[2] || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const wsBaseUrl = baseUrl.replace(/^http/i, 'ws');
const CLIENT_COUNT = Number(process.env.LOAD_CLIENTS || 50);
const KILL_COUNT = Number(process.env.LOAD_KILL || 10);
const MATCH_ID = 'demo';

interface ClientTracker {
  id: number;
  ws: WebSocket | null;
  receivedSeqs: number[];
  seen: Set<number>;
  duplicates: number;
  startSeq: number;
  lastSeq: number;
  connected: boolean;
  killed: boolean;
  latenciesMs: number[];
}

function connectClient(tracker: ClientTracker, since: number | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const qs = since !== null ? `matchId=${MATCH_ID}&since=${since}` : `matchId=${MATCH_ID}`;
    const ws = new WebSocket(`${wsBaseUrl}/ws?${qs}`);
    tracker.ws = ws;

    const timer = setTimeout(() => {
      reject(new Error(`Client ${tracker.id} timed out connecting`));
    }, 10_000);

    ws.on('open', () => {
      tracker.connected = true;
    });

    ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as { type?: string; seq?: number; ts?: string; state?: { seq: number; recentBalls?: BallEvent[] } };
      if (msg.type === 'state' && msg.state) {
        tracker.startSeq = msg.state.seq;
        tracker.lastSeq = Math.max(tracker.lastSeq, msg.state.seq);
        clearTimeout(timer);
        resolve();
        return;
      }
      if (msg.type === 'ball' && typeof msg.seq === 'number') {
        const ball = msg as BallEvent;
        if (tracker.seen.has(ball.seq)) {
          tracker.duplicates += 1;
        } else {
          tracker.seen.add(ball.seq);
          tracker.receivedSeqs.push(ball.seq);
          if (ball.seq > tracker.lastSeq) tracker.lastSeq = ball.seq;
        }
        const latency = Date.now() - new Date(ball.ts).getTime();
        if (latency >= 0 && latency < 60_000) {
          tracker.latenciesMs.push(latency);
        }
        if (since !== null) {
          clearTimeout(timer);
          resolve();
        }
      }
    });

    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    ws.on('close', () => {
      tracker.connected = false;
    });

    if (since !== null) {
      // Allow immediate resolve after short replay window if no new balls yet
      setTimeout(() => {
        if (tracker.connected) {
          clearTimeout(timer);
          resolve();
        }
      }, 400);
    }
  });
}

async function waitForAllSeq(clients: ClientTracker[], targetSeq: number, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (clients.every((c) => c.lastSeq >= targetSeq)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  const lagging = clients.filter((c) => c.lastSeq < targetSeq).map((c) => `${c.id}:${c.lastSeq}`);
  throw new Error(`Timed out waiting for seq ${targetSeq}. Lagging clients: ${lagging.slice(0, 10).join(', ')}`);
}

async function main(): Promise<void> {
  console.log(`Load test starting: ${CLIENT_COUNT} clients -> ${baseUrl} (kill/reconnect ${KILL_COUNT})`);

  // Fetch initial latest seq
  const matchesRes = await fetch(`${baseUrl}/api/matches`);
  if (!matchesRes.ok) throw new Error(`GET /api/matches failed: ${matchesRes.status}`);
  const matchesData = (await matchesRes.json()) as { matches: Array<{ id: string; seq: number }> };
  const initialSeq = matchesData.matches[0]?.seq || 0;

  // Connect 50 clients
  const clients: ClientTracker[] = [];
  for (let i = 0; i < CLIENT_COUNT; i++) {
    clients.push({
      id: i,
      ws: null,
      receivedSeqs: [],
      seen: new Set(),
      duplicates: 0,
      startSeq: initialSeq,
      lastSeq: initialSeq,
      connected: false,
      killed: false,
      latenciesMs: []
    });
  }

  await Promise.all(clients.map((c) => connectClient(c, null)));
  const maxStartSeq = Math.max(...clients.map((c) => c.startSeq));
  console.log(`Connected ${CLIENT_COUNT} clients at startSeq=${maxStartSeq}`);

  // Phase A: wait for 2 live balls across all clients within 1s of each ball emission
  const targetA = maxStartSeq + 2;
  const phaseAStart = Date.now();
  await waitForAllSeq(clients, targetA, 15_000);
  console.log(`Phase A passed: all ${CLIENT_COUNT} clients reached seq=${targetA} in ${Date.now() - phaseAStart}ms`);

  // Phase B: kill 10 clients
  const killed = clients.slice(0, KILL_COUNT);
  const survivors = clients.slice(KILL_COUNT);
  const killPoints = new Map<number, number>();
  for (const c of killed) {
    c.killed = true;
    killPoints.set(c.id, c.lastSeq);
    c.ws?.terminate();
  }

  // Wait for 2 more balls while the 10 clients are disconnected
  const targetB = targetA + 2;
  await waitForAllSeq(survivors, targetB, 15_000);
  console.log(`Phase B: survivors reached seq=${targetB} while ${KILL_COUNT} clients were offline`);

  // Reconnect the 10 killed clients with their exact lastSeq
  await Promise.all(killed.map((c) => connectClient(c, killPoints.get(c.id) ?? maxStartSeq)));

  // Wait for 1 more live ball after reconnect
  const targetC = targetB + 1;
  await waitForAllSeq(clients, targetC, 15_000);

  // Assert zero gaps and zero duplicates for EVERY client from its snapshot startSeq + 1 to targetC
  let totalDuplicates = 0;
  let totalGaps = 0;
  const allLatencies: number[] = [];

  for (const c of clients) {
    totalDuplicates += c.duplicates;
    allLatencies.push(...c.latenciesMs);
    for (let seq = c.startSeq + 1; seq <= targetC; seq++) {
      if (!c.seen.has(seq)) {
        totalGaps += 1;
        console.error(`GAP client=${c.id} missing seq=${seq} (startSeq=${c.startSeq})`);
      }
    }
  }

  // Clean up sockets
  for (const c of clients) {
    try {
      c.ws?.close();
    } catch {
      // ignore
    }
  }

  allLatencies.sort((a, b) => a - b);
  const p50 = allLatencies.length ? allLatencies[Math.floor(allLatencies.length * 0.5)] : 0;
  const p95 = allLatencies.length ? allLatencies[Math.floor(allLatencies.length * 0.95)] : 0;
  const max = allLatencies.length ? allLatencies[allLatencies.length - 1] : 0;

  console.log(
    JSON.stringify(
      {
        clients: CLIENT_COUNT,
        reconnected: KILL_COUNT,
        range: [initialSeq + 1, targetC],
        gaps: totalGaps,
        duplicates: totalDuplicates,
        latencyMs: { p50, p95, max }
      },
      null,
      2
    )
  );

  if (totalGaps > 0 || totalDuplicates > 0) {
    throw new Error(`Load test FAILED: gaps=${totalGaps}, duplicates=${totalDuplicates}`);
  }
  console.log('LOAD TEST PASSED: zero gaps, zero duplicates.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
