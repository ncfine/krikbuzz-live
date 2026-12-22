import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const rootDir = process.cwd();
const envLocalPath = path.join(rootDir, '.env.local');
const envPath = path.join(rootDir, '.env');

if (fs.existsSync(envLocalPath)) {
  dotenv.config({ path: envLocalPath });
}
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

export interface AppConfig {
  port: number;
  host: string;
  nodeEnv: string;
  databaseUrl: string;
  jwtSecret: string;
  adminEmail: string;
  adminPassword: string;
  ballIntervalMs: number;
  geminiApiKey: string;
  geminiModel: string;
  groqApiKey: string;
  groqModel: string;
  redisUrl: string;
  vapidPublicKey: string;
  vapidPrivateKey: string;
  vapidSubject: string;
  neonAuthUrl: string;
  neonAiGatewayUrl: string;
  neonObjectStorageUrl: string;
  neonFunctionsUrl: string;
  neonRealtimeUrl: string;
}

const fallbackSecret = crypto.randomBytes(32).toString('hex');

export function loadConfig(): AppConfig {
  return {
    port: Number(process.env.PORT || 3000),
    host: process.env.HOST || '0.0.0.0',
    nodeEnv: process.env.NODE_ENV || 'development',
    databaseUrl: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/krikbuzz',
    jwtSecret: process.env.JWT_SECRET || fallbackSecret,
    adminEmail: process.env.ADMIN_EMAIL || 'admin@krikbuzz.live',
    adminPassword: process.env.ADMIN_PASSWORD || 'KrikbuzzAdmin#2026!',
    ballIntervalMs: Number(process.env.BALL_INTERVAL_MS || 2400),
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    geminiModel: process.env.GEMINI_MODEL || '',
    groqApiKey: process.env.GROQ_API_KEY || '',
    groqModel: process.env.GROQ_MODEL || '',
    redisUrl: process.env.REDIS_URL || '',
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY || '',
    vapidPrivateKey: process.env.VAPID_PRIVATE_KEY || '',
    vapidSubject: process.env.VAPID_SUBJECT || 'mailto:admin@krikbuzz.live',
    neonAuthUrl: process.env.NEON_AUTH_URL || process.env.NEXT_PUBLIC_NEON_AUTH_URL || '',
    neonAiGatewayUrl: process.env.NEON_AI_GATEWAY_URL || '',
    neonObjectStorageUrl: process.env.NEON_OBJECT_STORAGE_URL || '',
    neonFunctionsUrl: process.env.NEON_FUNCTIONS_URL || '',
    neonRealtimeUrl: process.env.NEON_REALTIME_URL || ''
  };
}
