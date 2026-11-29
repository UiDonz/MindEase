// db.js - PostgreSQL connection pool + schema setup.
import pg from 'pg';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

// Hosted databases (Neon, Render) need SSL; a local Postgres usually doesn't.
const isLocal = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isLocal ? false : { rejectUnauthorized: false },
  max: 5,
});

// Small helper so routes can write: const { rows } = await query(sql, params)
// Always pass user input as params ($1, $2...) - never build SQL with string concatenation.
// That is what prevents SQL injection.
export const query = (text, params) => pool.query(text, params);

// Runs schema.sql once at startup. Every statement uses IF NOT EXISTS, so it's safe.
export async function initDb() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
  console.log('Database ready');
}
