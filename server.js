// server.js - entry point. Sets up Express, security, sessions, routes.
import 'dotenv/config';
import express from 'express';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import helmet from 'helmet';
import path from 'path';
import { fileURLToPath } from 'url';

import { pool, initDb } from './db.js';
import authRoutes from './routes/auth.js';
import apiRoutes from './routes/api.js';
import { requireAuthPage, redirectIfAuthed } from './middleware/auth.js';
import { AIError } from './services/gemini.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const isProd = process.env.NODE_ENV === 'production';

if (isProd && !process.env.SESSION_SECRET) {
  console.error('SESSION_SECRET must be set in production.');
  process.exit(1);
}

// Render/Heroku sit behind a proxy; this lets secure cookies work over HTTPS.
app.set('trust proxy', 1);

// Security headers (Content-Security-Policy, X-Frame-Options, etc.).
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", 'https://fonts.googleapis.com'],
        styleSrcAttr: ["'unsafe-inline'"], // allows style="" attributes (used for chart bar widths); scripts stay locked down
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        scriptSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
      },
    },
  })
);

app.use(express.json({ limit: '20kb' }));

// Sessions are stored in PostgreSQL, so users stay logged in even after the server restarts.
const PgStore = connectPgSimple(session);
app.use(
  session({
    store: new PgStore({ pool, tableName: 'session' }),
    name: 'mindease.sid',
    secret: process.env.SESSION_SECRET || 'dev-only-secret-change-me',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,          // JavaScript in the browser can't read the cookie (stops XSS cookie theft)
      secure: isProd,          // only sent over HTTPS in production
      sameSite: 'lax',         // not sent on cross-site POSTs (CSRF protection)
      maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
    },
  })
);

// Simple CSRF guard: state-changing API requests must be JSON (HTML forms on other sites can't send JSON).
app.use('/api', (req, res, next) => {
  const isJson = (req.headers['content-type'] || '').toLowerCase().startsWith('application/json');
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !isJson) {
    return res.status(415).json({ error: 'Requests must be JSON.' });
  }
  next();
});

// ---------- API routes ----------
app.use('/api/auth', authRoutes);
app.use('/api', apiRoutes);
app.get('/health', (req, res) => res.json({ ok: true }));

// ---------- Pages ----------
const page = (name) => (req, res) => res.sendFile(path.join(__dirname, 'public', `${name}.html`));
app.get('/', page('index'));
app.get('/signin', redirectIfAuthed, page('signin'));
app.get('/signup', redirectIfAuthed, page('signup'));
app.get('/app', requireAuthPage, page('app'));

app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// 404 for unknown API routes, otherwise send home.
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((req, res) => res.redirect('/'));

// Central error handler: AI errors get their own friendly message; anything else is a generic 500.
app.use((err, req, res, _next) => {
  if (err instanceof AIError) return res.status(err.status).json({ error: err.message });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on our end. Please try again.' });
});

initDb()
  .then(() => app.listen(PORT, () => console.log(`MindEase running on http://localhost:${PORT}`)))
  .catch((err) => {
    console.error('Failed to start:', err);
    process.exit(1);
  });
