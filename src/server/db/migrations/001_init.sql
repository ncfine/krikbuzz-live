CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'live',
  teams JSONB NOT NULL,
  current_cycle INT NOT NULL DEFAULT 1,
  last_seq BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS balls (
  id BIGSERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq BIGINT NOT NULL,
  cycle INT NOT NULL,
  innings SMALLINT NOT NULL CHECK (innings IN (1, 2)),
  over_num SMALLINT NOT NULL,
  ball_num SMALLINT NOT NULL,
  legal BOOLEAN NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls (match_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_balls_match_cycle_inn_over ON balls (match_id, cycle, innings, over_num);

CREATE TABLE IF NOT EXISTS predictions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle INT NOT NULL,
  innings SMALLINT NOT NULL CHECK (innings IN (1, 2)),
  over_num SMALLINT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  actual_runs INT,
  points INT,
  scored BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, match_id, cycle, innings, over_num)
);

CREATE INDEX IF NOT EXISTS idx_predictions_match_scored ON predictions (match_id, scored);
CREATE INDEX IF NOT EXISTS idx_predictions_match_user ON predictions (match_id, user_id);

CREATE TABLE IF NOT EXISTS chat_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_match_created ON chat_messages (match_id, created_at DESC);

CREATE TABLE IF NOT EXISTS commentary_cache (
  ball_hash TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ai', 'template')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS innings_summaries (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle INT NOT NULL,
  innings SMALLINT NOT NULL CHECK (innings IN (1, 2)),
  highlights JSONB NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ai', 'template')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (match_id, cycle, innings)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  endpoint TEXT UNIQUE NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
