// routes/api.js - all features that need a signed-in user.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { query } from '../db.js';
import { requireAuthApi } from '../middleware/auth.js';
import { chatReply, analyzeThought, generateInsights } from '../services/gemini.js';
import { keywordRisk, maxRisk, CRISIS_RESOURCES } from '../services/safety.js';

const router = Router();
router.use(requireAuthApi); // every route below requires login

// Protect the free Gemini quota: max 20 AI requests per user per minute.
const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  keyGenerator: (req) => String(req.session.userId),
  message: { error: 'You are sending messages very quickly. Take a breath and try again in a moment.' },
});

const toInt = (v) => Number.parseInt(v, 10);
const cleanText = (v, max) => String(v ?? '').trim().slice(0, max);

// Makes sure the conversation exists AND belongs to the logged-in user.
async function getOwnedConversation(id, userId) {
  const { rows } = await query('SELECT * FROM conversations WHERE id = $1 AND user_id = $2', [id, userId]);
  return rows[0];
}

// Builds the personal context we give Gemini so replies reflect the user's own data.
async function buildUserContext(userId, username) {
  const checkins = await query(
    `SELECT mood, energy, sleep_hours, emotions, created_at FROM mood_checkins
     WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5`,
    [userId]
  );
  const thoughts = await query(
    `SELECT analysis FROM thought_records WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5`,
    [userId]
  );

  const checkinSummary = checkins.rows
    .map((c) => {
      const day = c.created_at.toISOString().slice(0, 10);
      const sleep = c.sleep_hours !== null ? `, slept ${c.sleep_hours}h` : '';
      const em = c.emotions.length ? `, felt ${c.emotions.join('/')}` : '';
      return `${day}: mood ${c.mood}, energy ${c.energy}${sleep}${em}`;
    })
    .join('; ');

  const counts = {};
  thoughts.rows.forEach((t) => (t.analysis?.distortions || []).forEach((d) => (counts[d.name] = (counts[d.name] || 0) + 1)));
  const distortionSummary = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => `${name} (x${n})`)
    .join(', ');

  return { username, checkinSummary, distortionSummary };
}

// ======================= CONVERSATIONS / CHAT =======================

// GET /api/conversations - list the user's chat sessions
router.get('/conversations', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT c.id, c.title, c.updated_at,
              (SELECT COUNT(*)::int FROM messages m WHERE m.conversation_id = c.id) AS message_count
       FROM conversations c WHERE c.user_id = $1 ORDER BY c.updated_at DESC LIMIT 50`,
      [req.session.userId]
    );
    res.json({ conversations: rows });
  } catch (err) { next(err); }
});

// POST /api/conversations - start a new session
router.post('/conversations', async (req, res, next) => {
  try {
    const { rows } = await query(
      'INSERT INTO conversations (user_id) VALUES ($1) RETURNING id, title, updated_at',
      [req.session.userId]
    );
    res.status(201).json({ conversation: { ...rows[0], message_count: 0 } });
  } catch (err) { next(err); }
});

// GET /api/conversations/:id/messages
router.get('/conversations/:id/messages', async (req, res, next) => {
  try {
    const convo = await getOwnedConversation(toInt(req.params.id), req.session.userId);
    if (!convo) return res.status(404).json({ error: 'Conversation not found.' });
    const { rows } = await query(
      `SELECT id, role, content, emotions, exercise, risk_level, created_at
       FROM messages WHERE conversation_id = $1 ORDER BY created_at, id`,
      [convo.id]
    );
    res.json({ conversation: convo, messages: rows });
  } catch (err) { next(err); }
});

// DELETE /api/conversations/:id
router.delete('/conversations/:id', async (req, res, next) => {
  try {
    const { rowCount } = await query('DELETE FROM conversations WHERE id = $1 AND user_id = $2', [
      toInt(req.params.id),
      req.session.userId,
    ]);
    if (!rowCount) return res.status(404).json({ error: 'Conversation not found.' });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// POST /api/conversations/:id/messages - send a message and get Gemini's reply
router.post('/conversations/:id/messages', aiLimiter, async (req, res, next) => {
  try {
    const content = cleanText(req.body.content, 2000);
    if (!content) return res.status(400).json({ error: 'Message cannot be empty.' });

    const convo = await getOwnedConversation(toInt(req.params.id), req.session.userId);
    if (!convo) return res.status(404).json({ error: 'Conversation not found.' });

    // Last 20 messages give Gemini the conversation's memory.
    const history = (
      await query(
        `SELECT role, content FROM (
           SELECT role, content, created_at, id FROM messages WHERE conversation_id = $1
           ORDER BY created_at DESC, id DESC LIMIT 20
         ) recent ORDER BY created_at, id`,
        [convo.id]
      )
    ).rows;

    const context = await buildUserContext(req.session.userId, req.session.username);
    const preRisk = keywordRisk(content);

    // Call Gemini. If it fails, we still save nothing and return a clear error.
    const ai = await chatReply({ history, userMessage: content, context });
    const risk = maxRisk(preRisk, ai.risk_level);

    // Save both messages. The user's message stores the emotions/risk Gemini detected in it.
    const userMsg = await query(
      `INSERT INTO messages (conversation_id, role, content, emotions, risk_level)
       VALUES ($1, 'user', $2, $3, $4) RETURNING id, role, content, emotions, risk_level, created_at`,
      [convo.id, content, ai.emotions, risk]
    );
    const modelMsg = await query(
      `INSERT INTO messages (conversation_id, role, content, exercise, risk_level)
       VALUES ($1, 'model', $2, $3, $4) RETURNING id, role, content, exercise, risk_level, created_at`,
      [convo.id, ai.reply, ai.exercise, risk]
    );

    // First message becomes the session title.
    const title = convo.title === 'New session' ? content.slice(0, 60) + (content.length > 60 ? '…' : '') : convo.title;
    await query('UPDATE conversations SET title = $1, updated_at = NOW() WHERE id = $2', [title, convo.id]);

    res.json({
      userMessage: userMsg.rows[0],
      modelMessage: modelMsg.rows[0],
      title,
      showCrisisResources: risk === 'crisis' || risk === 'elevated',
      resources: CRISIS_RESOURCES,
    });
  } catch (err) { next(err); }
});

// ============================ MOOD CHECK-INS ============================

const ALLOWED_EMOTIONS = [
  'happy', 'calm', 'grateful', 'hopeful', 'proud', 'energized',
  'anxious', 'stressed', 'sad', 'lonely', 'angry', 'tired', 'overwhelmed', 'numb',
];

// GET /api/checkins?days=30
router.get('/checkins', async (req, res, next) => {
  try {
    const days = Math.min(Math.max(toInt(req.query.days) || 30, 1), 365);
    const { rows } = await query(
      `SELECT id, mood, energy, sleep_hours, emotions, note, created_at FROM mood_checkins
       WHERE user_id = $1 AND created_at > NOW() - ($2 || ' days')::interval
       ORDER BY created_at ASC`,
      [req.session.userId, String(days)]
    );
    res.json({ checkins: rows, emotionOptions: ALLOWED_EMOTIONS });
  } catch (err) { next(err); }
});

// POST /api/checkins
router.post('/checkins', async (req, res, next) => {
  try {
    const mood = toInt(req.body.mood);
    const energy = toInt(req.body.energy);
    const sleepRaw = req.body.sleep_hours;
    const sleep = sleepRaw === '' || sleepRaw === null || sleepRaw === undefined ? null : Number(sleepRaw);
    const emotions = Array.isArray(req.body.emotions) ? [...new Set(req.body.emotions.filter((e) => ALLOWED_EMOTIONS.includes(e)))] : [];
    const note = cleanText(req.body.note, 1000) || null;

    if (!(mood >= 1 && mood <= 10)) return res.status(400).json({ error: 'Mood must be between 1 and 10.' });
    if (!(energy >= 1 && energy <= 10)) return res.status(400).json({ error: 'Energy must be between 1 and 10.' });
    if (sleep !== null && !(sleep >= 0 && sleep <= 24)) return res.status(400).json({ error: 'Sleep must be 0-24 hours.' });

    const { rows } = await query(
      `INSERT INTO mood_checkins (user_id, mood, energy, sleep_hours, emotions, note)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, mood, energy, sleep_hours, emotions, note, created_at`,
      [req.session.userId, mood, energy, sleep, emotions, note]
    );
    const risk = note ? keywordRisk(note) : 'none';
    res.status(201).json({ checkin: rows[0], showCrisisResources: risk === 'crisis', resources: CRISIS_RESOURCES });
  } catch (err) { next(err); }
});

// ============================ THOUGHT RECORDS ============================

router.get('/thoughts', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT id, situation, automatic_thought, emotion, intensity_before, analysis, created_at
       FROM thought_records WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30`,
      [req.session.userId]
    );
    res.json({ thoughts: rows });
  } catch (err) { next(err); }
});

router.post('/thoughts', aiLimiter, async (req, res, next) => {
  try {
    const situation = cleanText(req.body.situation, 1000);
    const automatic_thought = cleanText(req.body.automatic_thought, 1000);
    const emotion = cleanText(req.body.emotion, 40);
    const intensity_before = toInt(req.body.intensity_before);

    if (!situation || !automatic_thought || !emotion)
      return res.status(400).json({ error: 'Please fill in the situation, the thought, and the emotion.' });
    if (!(intensity_before >= 0 && intensity_before <= 100))
      return res.status(400).json({ error: 'Intensity must be 0-100.' });

    const analysis = await analyzeThought({ situation, automatic_thought, emotion, intensity_before });
    const { rows } = await query(
      `INSERT INTO thought_records (user_id, situation, automatic_thought, emotion, intensity_before, analysis)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, situation, automatic_thought, emotion, intensity_before, analysis, created_at`,
      [req.session.userId, situation, automatic_thought, emotion, intensity_before, analysis]
    );
    const risk = maxRisk(keywordRisk(situation), keywordRisk(automatic_thought));
    res.status(201).json({ thought: rows[0], showCrisisResources: risk === 'crisis', resources: CRISIS_RESOURCES });
  } catch (err) { next(err); }
});

router.delete('/thoughts/:id', async (req, res, next) => {
  try {
    const { rowCount } = await query('DELETE FROM thought_records WHERE id = $1 AND user_id = $2', [
      toInt(req.params.id),
      req.session.userId,
    ]);
    if (!rowCount) return res.status(404).json({ error: 'Thought record not found.' });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ============================ DASHBOARD + INSIGHTS ============================

// Validates an IANA time zone name like "America/New_York" (falls back to UTC).
function safeTimeZone(tz) {
  try {
    if (typeof tz !== 'string' || tz.length > 64) return 'UTC';
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}
const dayString = (date, tz) => date.toLocaleDateString('en-CA', { timeZone: tz }); // "YYYY-MM-DD"

// GET /api/stats?tz=America/New_York - quick numbers for the dashboard (pure SQL, no AI)
router.get('/stats', async (req, res, next) => {
  try {
    const uid = req.session.userId;
    const tz = safeTimeZone(req.query.tz);
    const [week, prevWeek, days, emotions, distortions, counts] = await Promise.all([
      query(`SELECT ROUND(AVG(mood)::numeric, 1) AS avg FROM mood_checkins WHERE user_id = $1 AND created_at > NOW() - INTERVAL '7 days'`, [uid]),
      query(`SELECT ROUND(AVG(mood)::numeric, 1) AS avg FROM mood_checkins WHERE user_id = $1 AND created_at BETWEEN NOW() - INTERVAL '14 days' AND NOW() - INTERVAL '7 days'`, [uid]),
      query(`SELECT DISTINCT TO_CHAR(created_at AT TIME ZONE $2, 'YYYY-MM-DD') AS d FROM mood_checkins WHERE user_id = $1 ORDER BY d DESC LIMIT 60`, [uid, tz]),
      query(`SELECT e AS emotion, COUNT(*)::int AS n FROM mood_checkins, UNNEST(emotions) e WHERE user_id = $1 AND created_at > NOW() - INTERVAL '30 days' GROUP BY e ORDER BY n DESC LIMIT 5`, [uid]),
      query(`SELECT d->>'name' AS name, COUNT(*)::int AS n FROM thought_records, JSONB_ARRAY_ELEMENTS(analysis->'distortions') d WHERE user_id = $1 GROUP BY name ORDER BY n DESC LIMIT 3`, [uid]),
      query(`SELECT (SELECT COUNT(*) FROM mood_checkins WHERE user_id = $1)::int AS checkins,
                    (SELECT COUNT(*) FROM thought_records WHERE user_id = $1)::int AS thoughts,
                    (SELECT COUNT(*) FROM conversations WHERE user_id = $1)::int AS sessions`, [uid]),
    ]);

    // Streak = consecutive days (in the user's time zone) with at least one check-in,
    // ending today, or yesterday if they haven't checked in yet today.
    const dates = days.rows.map((r) => r.d); // newest first, e.g. ["2026-11-24", "2026-11-23", ...]
    const cursor = new Date();
    if (dates[0] !== dayString(cursor, tz)) cursor.setDate(cursor.getDate() - 1);
    let streak = 0;
    for (const d of dates) {
      if (d !== dayString(cursor, tz)) break;
      streak++;
      cursor.setDate(cursor.getDate() - 1);
    }

    res.json({
      avgMood7d: week.rows[0].avg === null ? null : Number(week.rows[0].avg),
      avgMoodPrev7d: prevWeek.rows[0].avg === null ? null : Number(prevWeek.rows[0].avg),
      streak,
      topEmotions: emotions.rows,
      topDistortions: distortions.rows,
      totals: counts.rows[0],
    });
  } catch (err) { next(err); }
});

// GET /api/insights - Gemini analyzes the last 14 days of the user's data
router.get('/insights', aiLimiter, async (req, res, next) => {
  try {
    const uid = req.session.userId;
    const [checkins, thoughts, chatEmotions] = await Promise.all([
      query(`SELECT mood, energy, sleep_hours, emotions, note, created_at FROM mood_checkins WHERE user_id = $1 AND created_at > NOW() - INTERVAL '14 days' ORDER BY created_at`, [uid]),
      query(`SELECT emotion, analysis, created_at FROM thought_records WHERE user_id = $1 AND created_at > NOW() - INTERVAL '14 days' ORDER BY created_at`, [uid]),
      query(`SELECT e AS emotion, COUNT(*)::int AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id, UNNEST(m.emotions) e
             WHERE c.user_id = $1 AND m.created_at > NOW() - INTERVAL '14 days' GROUP BY e ORDER BY n DESC LIMIT 8`, [uid]),
    ]);

    if (checkins.rows.length < 2) {
      return res.json({
        insufficient: true,
        message: 'Log at least 2 mood check-ins and MindEase will start finding patterns for you.',
      });
    }

    const insights = await generateInsights({
      username: req.session.username,
      checkins: checkins.rows,
      thoughts: thoughts.rows,
      chatEmotions: chatEmotions.rows,
    });
    res.json({ insights, basedOn: { checkins: checkins.rows.length, thoughts: thoughts.rows.length } });
  } catch (err) { next(err); }
});

export default router;
