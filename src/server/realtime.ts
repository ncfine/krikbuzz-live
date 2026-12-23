import type { WebSocket, WebSocketServer } from 'ws';
import type { BallEvent, WsServerMessage } from '../shared/types.js';

const RING_BUFFER_SIZE = 1000;
const MAX_BUFFERED_AMOUNT = 1_048_576; // 1 MB backpressure drop threshold
const HEARTBEAT_MS = 25_000;

interface ClientConn {
  ws: WebSocket;
  matchId: string;
  mode: 'buffering' | 'live';
  buffer: Array<{ seq?: number; raw: string }>;
  lastSentSeq: number;
  alive: boolean;
}

export class BallRingBuffer {
  private buf: BallEvent[] = [];

  constructor(private readonly capacity = RING_BUFFER_SIZE) {}

  push(ball: BallEvent): void {
    this.buf.push(ball);
    if (this.buf.length > this.capacity) {
      this.buf.shift();
    }
  }

  getOldestSeq(): number | null {
    return this.buf.length > 0 ? this.buf[0].seq : null;
  }

  getLatestSeq(): number {
    return this.buf.length > 0 ? this.buf[this.buf.length - 1].seq : 0;
  }

  getSince(sinceSeq: number): BallEvent[] {
    return this.buf.filter((b) => b.seq > sinceSeq);
  }

  getAll(): BallEvent[] {
    return [...this.buf];
  }
}

export interface ReplayLoader {
  loadBallsSince(matchId: string, sinceSeq: number): Promise<BallEvent[]>;
  buildSnapshot(matchId: string): Promise<WsServerMessage | null>;
}

export class RealtimeHub {
  private rings = new Map<string, BallRingBuffer>();
  private clients = new Set<ClientConn>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly loader: ReplayLoader) {}

  attach(wss: WebSocketServer): void {
    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) {
        if (!client.alive) {
          client.ws.terminate();
          this.clients.delete(client);
          continue;
        }
        client.alive = false;
        try {
          client.ws.ping();
        } catch {
          client.ws.terminate();
          this.clients.delete(client);
        }
      }
    }, HEARTBEAT_MS);

    wss.on('close', () => {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
    });
  }

  recordBall(ball: BallEvent): void {
    let ring = this.rings.get(ball.matchId);
    if (!ring) {
      ring = new BallRingBuffer();
      this.rings.set(ball.matchId, ring);
    }
    ring.push(ball);
  }

  getRing(matchId: string): BallRingBuffer {
    let ring = this.rings.get(matchId);
    if (!ring) {
      ring = new BallRingBuffer();
      this.rings.set(matchId, ring);
    }
    return ring;
  }

  async getBallsSince(matchId: string, sinceSeq: number): Promise<BallEvent[]> {
    const ring = this.getRing(matchId);
    const oldest = ring.getOldestSeq();
    if (oldest !== null && sinceSeq >= oldest - 1) {
      return ring.getSince(sinceSeq);
    }
    return this.loader.loadBallsSince(matchId, sinceSeq);
  }

  /**
   * Serialises payload once and sends to all clients subscribed to matchId.
   * Clients in 'buffering' mode queue the message until their replay completes.
   */
  broadcast(matchId: string, msg: WsServerMessage): void {
    const raw = JSON.stringify(msg);
    const seq = msg.type === 'ball' ? msg.seq : undefined;

    for (const client of this.clients) {
      if (client.matchId !== matchId) continue;
      if (client.ws.readyState !== 1 /* OPEN */) continue;

      if (client.mode === 'buffering') {
        client.buffer.push({ seq, raw });
        continue;
      }

      if (client.ws.bufferedAmount > MAX_BUFFERED_AMOUNT) {
        client.ws.terminate();
        this.clients.delete(client);
        continue;
      }

      try {
        client.ws.send(raw);
        if (seq !== undefined && seq > client.lastSentSeq) {
          client.lastSentSeq = seq;
        }
      } catch {
        client.ws.terminate();
        this.clients.delete(client);
      }
    }
  }

  async handleConnection(ws: WebSocket, matchId: string, sinceSeq: number | null): Promise<void> {
    const client: ClientConn = {
      ws,
      matchId,
      mode: 'buffering',
      buffer: [],
      lastSentSeq: sinceSeq ?? 0,
      alive: true
    };
    this.clients.add(client);

    ws.on('pong', () => {
      client.alive = true;
    });

    ws.on('close', () => {
      this.clients.delete(client);
    });

    ws.on('error', () => {
      this.clients.delete(client);
    });

    ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(String(data)) as { type?: string };
        if (parsed?.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    try {
      if (sinceSeq !== null && !Number.isNaN(sinceSeq) && sinceSeq >= 0) {
        // Replay missed balls (seq > sinceSeq) in ascending order
        const missed = await this.getBallsSince(matchId, sinceSeq);
        missed.sort((a, b) => a.seq - b.seq);
        for (const ball of missed) {
          if (ws.readyState !== 1) return;
          ws.send(JSON.stringify(ball));
          if (ball.seq > client.lastSentSeq) client.lastSentSeq = ball.seq;
        }
      } else {
        // No `since`: send full state snapshot then switch to live
        const snapshot = await this.loader.buildSnapshot(matchId);
        if (snapshot && ws.readyState === 1) {
          ws.send(JSON.stringify(snapshot));
          if (snapshot.type === 'state') {
            client.lastSentSeq = snapshot.state.seq;
          }
        }
      }

      // Flush buffer, skipping any ball seq already sent during replay/snapshot
      for (const item of client.buffer) {
        if (ws.readyState !== 1) return;
        if (item.seq !== undefined && item.seq <= client.lastSentSeq) continue;
        ws.send(item.raw);
        if (item.seq !== undefined && item.seq > client.lastSentSeq) {
          client.lastSentSeq = item.seq;
        }
      }
      client.buffer = [];
      client.mode = 'live';
    } catch {
      ws.terminate();
      this.clients.delete(client);
    }
  }

  getClientCount(matchId?: string): number {
    if (!matchId) return this.clients.size;
    let count = 0;
    for (const c of this.clients) {
      if (c.matchId === matchId) count += 1;
    }
    return count;
  }

  closeAll(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const c of this.clients) {
      try {
        c.ws.close();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }
}
