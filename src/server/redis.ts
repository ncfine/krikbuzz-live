import { Redis } from 'ioredis';
import crypto from 'node:crypto';

export type PubSubMessageHandler = (channel: string, payload: string) => void;

export interface RedisCoordinator {
  enabled: boolean;
  instanceId: string;
  publish(channel: string, message: string): Promise<void>;
  subscribe(channel: string, handler: PubSubMessageHandler): Promise<void>;
  acquireLeaderLock(lockKey: string, ttlMs: number): Promise<boolean>;
  renewLeaderLock(lockKey: string, ttlMs: number): Promise<boolean>;
  releaseLeaderLock(lockKey: string): Promise<void>;
  slidingWindowAllow(key: string, maxRequests: number, windowMs: number): Promise<boolean | null>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

const RELEASE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

const RENEW_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`;

const SLIDING_WINDOW_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
redis.call("ZREMRANGEBYSCORE", key, 0, now - window)
local count = redis.call("ZCARD", key)
if count >= limit then
  return 0
end
redis.call("ZADD", key, now, member)
redis.call("PEXPIRE", key, window + 1000)
return 1
`;

export function createRedisCoordinator(redisUrl?: string): RedisCoordinator {
  const instanceId = crypto.randomUUID();
  if (!redisUrl) {
    return {
      enabled: false,
      instanceId,
      async publish() {},
      async subscribe() {},
      async acquireLeaderLock() {
        return true;
      },
      async renewLeaderLock() {
        return true;
      },
      async releaseLeaderLock() {},
      async slidingWindowAllow() {
        return null;
      },
      async ping() {
        return false;
      },
      async close() {}
    };
  }

  const pub = new Redis(redisUrl, { maxRetriesPerRequest: 3, lazyConnect: true });
  const sub = new Redis(redisUrl, { maxRetriesPerRequest: 3, lazyConnect: true });
  const handlers = new Map<string, Set<PubSubMessageHandler>>();
  let connected = false;

  const ensureConnected = async (): Promise<void> => {
    if (connected) return;
    await Promise.all([pub.connect(), sub.connect()]);
    connected = true;
    sub.on('message', (channel, message) => {
      const set = handlers.get(channel);
      if (!set) return;
      for (const h of set) {
        h(channel, message);
      }
    });
  };

  return {
    enabled: true,
    instanceId,
    async publish(channel, message) {
      await ensureConnected();
      await pub.publish(channel, message);
    },
    async subscribe(channel, handler) {
      await ensureConnected();
      let set = handlers.get(channel);
      if (!set) {
        set = new Set();
        handlers.set(channel, set);
        await sub.subscribe(channel);
      }
      set.add(handler);
    },
    async acquireLeaderLock(lockKey, ttlMs) {
      await ensureConnected();
      const res = await pub.set(lockKey, instanceId, 'PX', ttlMs, 'NX');
      return res === 'OK';
    },
    async renewLeaderLock(lockKey, ttlMs) {
      await ensureConnected();
      const res = await pub.eval(RENEW_SCRIPT, 1, lockKey, instanceId, String(ttlMs));
      return Number(res) === 1;
    },
    async releaseLeaderLock(lockKey) {
      if (!connected) return;
      await pub.eval(RELEASE_SCRIPT, 1, lockKey, instanceId).catch(() => {});
    },
    async slidingWindowAllow(key, maxRequests, windowMs) {
      try {
        await ensureConnected();
        const now = Date.now();
        const member = `${now}-${crypto.randomBytes(4).toString('hex')}`;
        const res = await pub.eval(
          SLIDING_WINDOW_SCRIPT,
          1,
          key,
          String(now),
          String(windowMs),
          String(maxRequests),
          member
        );
        return Number(res) === 1;
      } catch {
        return null;
      }
    },
    async ping() {
      try {
        await ensureConnected();
        return (await pub.ping()) === 'PONG';
      } catch {
        return false;
      }
    },
    async close() {
      if (!connected) return;
      connected = false;
      await Promise.allSettled([pub.quit(), sub.quit()]);
    }
  };
}
