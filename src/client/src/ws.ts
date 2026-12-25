import type { BallEvent, WsServerMessage } from '../../shared/types.js';

export type ConnectionStatus = 'connecting' | 'live' | 'reconnecting' | 'offline';

export interface LiveSocketOptions {
  matchId: string;
  onMessage: (msg: WsServerMessage) => void;
  onStatus: (status: ConnectionStatus) => void;
  onGapBalls: (balls: BallEvent[]) => void;
}

export class LiveMatchSocket {
  private ws: WebSocket | null = null;
  private closedByUser = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSeq = 0;
  private seenSeqs = new Set<number>();
  private hasInitialSnapshot = false;

  constructor(private readonly opts: LiveSocketOptions) {}

  connect(): void {
    this.closedByUser = false;
    this.openSocket();
  }

  disconnect(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  private openSocket(): void {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const base = `${proto}//${window.location.host}/ws`;
    const url = this.hasInitialSnapshot
      ? `${base}?matchId=${encodeURIComponent(this.opts.matchId)}&since=${this.lastSeq}`
      : `${base}?matchId=${encodeURIComponent(this.opts.matchId)}`;

    this.opts.onStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.attempt = 0;
      this.opts.onStatus('live');
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as WsServerMessage;
        if (msg.type === 'state') {
          this.hasInitialSnapshot = true;
          this.lastSeq = Math.max(this.lastSeq, msg.state.seq);
          for (const b of msg.state.recentBalls) {
            this.seenSeqs.add(b.seq);
          }
          this.opts.onMessage(msg);
          return;
        }
        if (msg.type === 'ball') {
          if (this.seenSeqs.has(msg.seq)) return;
          if (this.lastSeq > 0 && msg.seq > this.lastSeq + 1) {
            const gapFrom = this.lastSeq;
            this.seenSeqs.add(msg.seq);
            this.lastSeq = msg.seq;
            this.fetchGap(gapFrom).then((balls) => {
              if (balls.length > 0) this.opts.onGapBalls(balls);
            });
            this.opts.onMessage(msg);
            return;
          }
          this.seenSeqs.add(msg.seq);
          if (msg.seq > this.lastSeq) this.lastSeq = msg.seq;
          this.opts.onMessage(msg);
          return;
        }
        this.opts.onMessage(msg);
      } catch {
        // ignore
      }
    };

    ws.onclose = () => {
      if (this.closedByUser) return;
      this.opts.onStatus('offline');
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  private scheduleReconnect(): void {
    this.attempt += 1;
    const baseDelay = Math.min(15_000, 500 * Math.pow(1.8, Math.min(this.attempt, 6)));
    const jitter = Math.floor(Math.random() * 400);
    this.reconnectTimer = setTimeout(() => {
      if (!this.closedByUser) this.openSocket();
    }, baseDelay + jitter);
  }

  private async fetchGap(sinceSeq: number): Promise<BallEvent[]> {
    try {
      const res = await fetch(`/api/matches/${encodeURIComponent(this.opts.matchId)}/balls?since=${sinceSeq}`);
      if (!res.ok) return [];
      const data = (await res.json()) as { balls: BallEvent[] };
      const fresh = data.balls.filter((b) => !this.seenSeqs.has(b.seq));
      for (const b of fresh) {
        this.seenSeqs.add(b.seq);
        if (b.seq > this.lastSeq) this.lastSeq = b.seq;
      }
      return fresh;
    } catch {
      return [];
    }
  }
}
