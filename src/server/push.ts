import webpush from 'web-push';
import type pg from 'pg';

export interface PushServiceConfig {
  publicKey?: string;
  privateKey?: string;
  subject?: string;
}

export class PushService {
  readonly publicKey: string;
  private readonly enabled: boolean;

  constructor(private readonly pool: pg.Pool, config: PushServiceConfig = {}) {
    let pub = config.publicKey || '';
    let priv = config.privateKey || '';
    if (!pub || !priv) {
      const generated = webpush.generateVAPIDKeys();
      pub = generated.publicKey;
      priv = generated.privateKey;
    }
    this.publicKey = pub;
    try {
      webpush.setVapidDetails(config.subject || 'mailto:admin@krikbuzz.live', pub, priv);
      this.enabled = true;
    } catch {
      this.enabled = false;
    }
  }

  async subscribe(
    sub: { endpoint: string; keys: { p256dh: string; auth: string } },
    userId?: string
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint) DO UPDATE
       SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, user_id = COALESCE(EXCLUDED.user_id, push_subscriptions.user_id)`,
      [sub.endpoint, sub.keys.p256dh, sub.keys.auth, userId ?? null]
    );
  }

  async unsubscribe(endpoint: string): Promise<void> {
    await this.pool.query(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [endpoint]);
  }

  async notifyWicket(title: string, body: string, matchId: string): Promise<{ sent: number; removed: number }> {
    if (!this.enabled) return { sent: 0, removed: 0 };
    const { rows } = await this.pool.query<{ endpoint: string; p256dh: string; auth: string }>(
      `SELECT endpoint, p256dh, auth FROM push_subscriptions`
    );
    if (rows.length === 0) return { sent: 0, removed: 0 };

    const payload = JSON.stringify({ title, body, matchId, url: '/' });
    let sent = 0;
    let removed = 0;

    await Promise.allSettled(
      rows.map(async (row) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: row.endpoint,
              keys: { p256dh: row.p256dh, auth: row.auth }
            },
            payload
          );
          sent += 1;
        } catch (err: unknown) {
          const statusCode = (err as { statusCode?: number })?.statusCode;
          if (statusCode === 404 || statusCode === 410) {
            await this.unsubscribe(row.endpoint);
            removed += 1;
          }
        }
      })
    );

    return { sent, removed };
  }
}
