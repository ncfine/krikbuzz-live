import pg from 'pg';

const { Pool } = pg;

export function buildPoolConfig(databaseUrl: string): pg.PoolConfig {
  const isSsl =
    databaseUrl.includes('sslmode=require') ||
    databaseUrl.includes('neon.tech') ||
    databaseUrl.includes('supabase.com');

  let connectionString = databaseUrl;
  // node-pg handles SSL via the `ssl` option; strip channel_binding which can fail on some pg builds
  if (connectionString.includes('channel_binding=')) {
    const url = new URL(connectionString);
    url.searchParams.delete('channel_binding');
    connectionString = url.toString();
  }

  return {
    connectionString,
    ssl: isSsl ? { rejectUnauthorized: false } : undefined,
    max: 15,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000
  };
}

let sharedPool: pg.Pool | null = null;

export function getPool(databaseUrl?: string): pg.Pool {
  if (!sharedPool) {
    const url = databaseUrl || process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/krikbuzz';
    sharedPool = new Pool(buildPoolConfig(url));
  }
  return sharedPool;
}

export async function closePool(): Promise<void> {
  if (sharedPool) {
    await sharedPool.end();
    sharedPool = null;
  }
}
