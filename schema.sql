-- TerraRun PostgreSQL schema
-- server.js creates these tables automatically at startup.
-- Run this file manually only if you want to create the schema separately.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  email VARCHAR(255) NOT NULL UNIQUE,
  password_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name VARCHAR(40) NOT NULL DEFAULT 'Loop',
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  distance_m DOUBLE PRECISION NOT NULL CHECK (distance_m >= 0),
  duration_sec INTEGER NOT NULL CHECK (duration_sec > 0),
  speed_kmh NUMERIC(6,2) NOT NULL CHECK (speed_kmh BETWEEN 0 AND 30),
  is_closed BOOLEAN NOT NULL DEFAULT FALSE,
  gap_m INTEGER NOT NULL DEFAULT 0 CHECK (gap_m >= 0),
  area_km2 NUMERIC(12,4) NOT NULL DEFAULT 0 CHECK (area_km2 >= 0)
);
CREATE INDEX IF NOT EXISTS runs_user_recorded_idx ON runs(user_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS run_points (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  sequence_no INTEGER NOT NULL CHECK (sequence_no >= 0),
  latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  UNIQUE(run_id, sequence_no)
);
CREATE INDEX IF NOT EXISTS run_points_run_idx ON run_points(run_id, sequence_no);

CREATE TABLE IF NOT EXISTS kingdoms (
  id TEXT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  owner_name VARCHAR(100) NOT NULL,
  polygon JSONB NOT NULL CHECK (jsonb_typeof(polygon) = 'array'),
  strength INTEGER NOT NULL DEFAULT 0 CHECK (strength BETWEEN 0 AND 100),
  last_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kingdoms_owner_idx ON kingdoms(owner_id);

CREATE TABLE IF NOT EXISTS kingdom_claims (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kingdom_id TEXT NOT NULL REFERENCES kingdoms(id) ON DELETE CASCADE,
  previous_owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  new_owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  event_type VARCHAR(20) NOT NULL CHECK (event_type IN ('claimed','conquered','reinforced')),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kingdom_claims_kingdom_time_idx
  ON kingdom_claims(kingdom_id, claimed_at DESC);
