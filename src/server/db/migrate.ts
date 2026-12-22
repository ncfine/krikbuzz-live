import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { loadConfig } from '../config.js';
import { getPool, closePool } from './pool.js';
import { hashPassword } from '../auth.js';
import { DEMO_MATCH_ID, DEMO_MATCH_TITLE, DEMO_TEAMS } from '../simulator.js';

export async function runMigrations(pool: pg.Pool, adminEmail: string, adminPassword: string): Promise<void> {
  const migrationsDir = path.resolve(process.cwd(), 'src/server/db/migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    await pool.query(sql);
  }

  // Seed demo match
  await pool.query(
    `INSERT INTO matches (id, title, status, teams, current_cycle, last_seq)
     VALUES ($1, $2, 'live', $3::jsonb, 1, 0)
     ON CONFLICT (id) DO NOTHING`,
    [DEMO_MATCH_ID, DEMO_MATCH_TITLE, JSON.stringify(DEMO_TEAMS)]
  );

  // Seed admin user
  const passwordHash = await hashPassword(adminPassword);
  await pool.query(
    `INSERT INTO users (email, password_hash, name, role)
     VALUES ($1, $2, 'Admin', 'admin')
     ON CONFLICT (email) DO UPDATE SET role = 'admin', password_hash = EXCLUDED.password_hash`,
    [adminEmail.toLowerCase().trim(), passwordHash]
  );
}

// Allow running directly: npm run migrate
if (process.argv[1] && path.resolve(process.argv[1]).endsWith('migrate.ts')) {
  const cfg = loadConfig();
  const pool = getPool(cfg.databaseUrl);
  runMigrations(pool, cfg.adminEmail, cfg.adminPassword)
    .then(() => {
      console.log('Migrations and seed complete.');
      return closePool();
    })
    .catch(async (err) => {
      console.error('Migration failed:', err);
      await closePool();
      process.exit(1);
    });
}
