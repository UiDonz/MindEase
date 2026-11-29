// routes/auth.js - sign up, sign in, sign out, current user, delete account.
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { query } from '../db.js';
import { requireAuthApi } from '../middleware/auth.js';

const router = Router();

// Slow down password guessing: max 10 attempts per IP every 15 minutes.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait a few minutes and try again.' },
});

const USERNAME_RE = /^[a-zA-Z0-9_]{3,30}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const BCRYPT_ROUNDS = 12;

// Creates a fresh session id after login/signup (prevents "session fixation" attacks).
function startSession(req, user) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.userId = user.id;
      req.session.username = user.username;
      req.session.save((err2) => (err2 ? reject(err2) : resolve()));
    });
  });
}

// POST /api/auth/signup
router.post('/signup', authLimiter, async (req, res, next) => {
  try {
    const username = String(req.body.username || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    // Server-side validation (never trust the browser's validation alone).
    if (!USERNAME_RE.test(username))
      return res.status(400).json({ error: 'Username must be 3-30 characters: letters, numbers, or underscores.' });
    if (!EMAIL_RE.test(email) || email.length > 255)
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    if (password.length < 8 || password.length > 72 || !/[A-Za-z]/.test(password) || !/\d/.test(password))
      return res.status(400).json({ error: 'Password must be 8-72 characters and include a letter and a number.' });

    const existing = await query(
      'SELECT username, email FROM users WHERE LOWER(username) = LOWER($1) OR email = $2',
      [username, email]
    );
    if (existing.rows.length) {
      const taken = existing.rows[0].email === email ? 'email' : 'username';
      return res.status(409).json({ error: `That ${taken} is already registered.` });
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const { rows } = await query(
      'INSERT INTO users (username, email, password_hash) VALUES ($1, $2, $3) RETURNING id, username',
      [username, email, passwordHash]
    );

    await startSession(req, rows[0]);
    res.status(201).json({ user: { username: rows[0].username } });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/signin  (accepts username OR email)
router.post('/signin', authLimiter, async (req, res, next) => {
  try {
    const identifier = String(req.body.identifier || '').trim();
    const password = String(req.body.password || '');
    if (!identifier || !password)
      return res.status(400).json({ error: 'Enter your username/email and password.' });

    const { rows } = await query(
      'SELECT id, username, password_hash FROM users WHERE LOWER(username) = LOWER($1) OR email = LOWER($1)',
      [identifier]
    );
    const user = rows[0];
    // Same message whether the user doesn't exist or the password is wrong,
    // so attackers can't use this form to discover which accounts exist.
    const ok = user && (await bcrypt.compare(password, user.password_hash));
    if (!ok) return res.status(401).json({ error: 'Incorrect username/email or password.' });

    await startSession(req, user);
    res.json({ user: { username: user.username } });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/signout
router.post('/signout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('mindease.sid');
    res.json({ ok: true });
  });
});

// GET /api/auth/me - who is logged in?
router.get('/me', requireAuthApi, async (req, res, next) => {
  try {
    const { rows } = await query('SELECT username, email, created_at FROM users WHERE id = $1', [req.session.userId]);
    if (!rows.length) return res.status(401).json({ error: 'Account not found.' });
    res.json({ user: rows[0] });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/auth/account - permanently delete the user and ALL their data.
// (ON DELETE CASCADE in schema.sql removes their chats, check-ins and thought records.)
router.delete('/account', requireAuthApi, async (req, res, next) => {
  try {
    const password = String(req.body.password || '');
    const { rows } = await query('SELECT password_hash FROM users WHERE id = $1', [req.session.userId]);
    if (!rows.length || !(await bcrypt.compare(password, rows[0].password_hash)))
      return res.status(401).json({ error: 'Password is incorrect.' });

    await query('DELETE FROM users WHERE id = $1', [req.session.userId]);
    req.session.destroy(() => {
      res.clearCookie('mindease.sid');
      res.json({ ok: true });
    });
  } catch (err) {
    next(err);
  }
});

export default router;
