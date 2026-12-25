import { loadConfig } from './config.js';
import { getPool, closePool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { createServer } from './app.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = getPool(config.databaseUrl);

  await runMigrations(pool, config.adminEmail, config.adminPassword);

  const server = await createServer({
    config,
    pool,
    autoStartLoops: true
  });

  await server.app.listen({ port: config.port, host: config.host });
  console.log(`Krikbuzz Live listening on http://${config.host}:${config.port}`);

  const shutdown = async () => {
    await server.stopBackgroundLoops();
    await server.app.close();
    await closePool();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
