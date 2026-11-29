-- MindEase database schema (PostgreSQL)
-- This file is run automatically on server start (see db.js), and every
-- statement uses IF NOT EXISTS so it is safe to run more than once.

-- 1. Users: the required account information.
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  username      VARCHAR(30)  NOT NULL UNIQUE,
  email         VARCHAR(255) NOT NULL UNIQUE,
  password_hash TEXT         NOT NULL,          -- bcrypt hash, never the plain password
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- 2. Conversations: each chat "session" a user starts with the AI companion.
CREATE TABLE IF NOT EXISTS conversations (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      VARCHAR(80) NOT NULL DEFAULT 'New session',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Messages: every message inside a conversation (user or AI).
CREATE TABLE IF NOT EXISTS messages (
  id              SERIAL PRIMARY KEY,
  conversation_id INTEGER     NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role            VARCHAR(10) NOT NULL CHECK (role IN ('user', 'model')),
  content         TEXT        NOT NULL,
  emotions        TEXT[]      NOT NULL DEFAULT '{}',  -- emotions Gemini detected in the user's message
  exercise        JSONB,                              -- optional coping exercise Gemini suggested
  risk_level      VARCHAR(10) NOT NULL DEFAULT 'none',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Mood check-ins: daily mood tracking data.
CREATE TABLE IF NOT EXISTS mood_checkins (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mood        SMALLINT     NOT NULL CHECK (mood BETWEEN 1 AND 10),
  energy      SMALLINT     NOT NULL CHECK (energy BETWEEN 1 AND 10),
  sleep_hours NUMERIC(3,1) CHECK (sleep_hours BETWEEN 0 AND 24),
  emotions    TEXT[]       NOT NULL DEFAULT '{}',
  note        TEXT,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- 5. Thought records: CBT exercise where Gemini spots thinking traps.
CREATE TABLE IF NOT EXISTS thought_records (
  id                SERIAL PRIMARY KEY,
  user_id           INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  situation         TEXT        NOT NULL,
  automatic_thought TEXT        NOT NULL,
  emotion           VARCHAR(40) NOT NULL,
  intensity_before  SMALLINT    NOT NULL CHECK (intensity_before BETWEEN 0 AND 100),
  analysis          JSONB       NOT NULL,   -- parsed Gemini output: distortions, balanced thought, questions
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Sessions table used by connect-pg-simple so logins survive server restarts.
CREATE TABLE IF NOT EXISTS "session" (
  "sid"    VARCHAR      NOT NULL PRIMARY KEY,
  "sess"   JSON         NOT NULL,
  "expire" TIMESTAMP(6) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_expire       ON "session" ("expire");
CREATE INDEX IF NOT EXISTS idx_conversations_user   ON conversations (user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages (conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_checkins_user        ON mood_checkins (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_thoughts_user        ON thought_records (user_id, created_at DESC);
