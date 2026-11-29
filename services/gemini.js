// services/gemini.js - every call to Google's Gemini API lives here.
//
// Key idea: we ask Gemini for STRUCTURED JSON (responseMimeType + responseSchema)
// instead of free text. Then we parse it and validate every field ourselves,
// so the frontend always receives clean, predictable data.
import { GoogleGenAI, Type } from '@google/genai';

const MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const MOCK = process.env.MOCK_AI === 'true'; // dev-only: fake responses without an API key

const ai = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;

// Custom error so routes can send a friendly message + correct status code.
export class AIError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

// ---------- helpers that validate the parsed JSON ----------
const str = (v, max = 2000, fallback = '') => (typeof v === 'string' ? v.trim().slice(0, max) : fallback);
const strArray = (v, maxItems = 6, maxLen = 300) =>
  Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, maxLen)).slice(0, maxItems) : [];
const oneOf = (v, allowed, fallback) => (allowed.includes(v) ? v : fallback);

// Core function: send a request, get JSON back, parse it. Retries once if the
// API hiccups or returns something that isn't valid JSON.
async function generateJSON({ systemInstruction, contents, schema, temperature = 0.7 }) {
  if (!ai) throw new AIError('The AI service is not configured (missing GEMINI_API_KEY).', 503);

  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: MODEL,
        contents,
        config: {
          systemInstruction,
          temperature,
          responseMimeType: 'application/json',
          responseSchema: schema,
        },
      });

      const text = response.text;
      if (!text) {
        // Empty text usually means Gemini's own safety filter blocked the reply.
        throw new AIError('The AI could not respond to that message. Please try rephrasing.', 502);
      }
      return JSON.parse(text);
    } catch (err) {
      lastErr = err;
      const status = err.status || err.code;
      if (status === 429) throw new AIError('The AI is getting a lot of requests right now. Please wait a minute and try again.', 429);
      if (status === 400 || status === 401 || status === 403) break; // retrying won't help
      if (attempt === 1) await new Promise((r) => setTimeout(r, 800));
    }
  }
  console.error('Gemini error:', lastErr?.message || lastErr);
  if (lastErr instanceof AIError) throw lastErr;
  throw new AIError('The AI service is temporarily unavailable. Please try again shortly.', 502);
}

// =====================================================================
// 1) CHAT - supportive conversation, personalized with the user's data
// =====================================================================
const CHAT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    reply: { type: Type.STRING, description: 'Your warm, supportive response to the user (2-6 short paragraphs max).' },
    emotions: { type: Type.ARRAY, items: { type: Type.STRING }, description: '1-3 single-word emotions the user seems to feel, lowercase.' },
    risk_level: { type: Type.STRING, enum: ['none', 'low', 'elevated', 'crisis'] },
    suggested_exercise: {
      type: Type.OBJECT,
      nullable: true,
      description: 'A short coping exercise if it would genuinely help right now, otherwise null.',
      properties: {
        name: { type: Type.STRING },
        steps: { type: Type.ARRAY, items: { type: Type.STRING } },
      },
      required: ['name', 'steps'],
    },
  },
  required: ['reply', 'emotions', 'risk_level'],
  propertyOrdering: ['reply', 'emotions', 'risk_level', 'suggested_exercise'],
};

function chatSystemPrompt(ctx) {
  return `You are MindEase, a warm, emotionally intelligent wellness companion that uses evidence-based techniques
from Cognitive Behavioral Therapy (CBT), mindfulness, and motivational interviewing.

Guidelines:
- Listen first. Reflect feelings back before offering ideas. Ask at most one gentle open question per reply.
- Keep replies conversational and concise. No bullet lists in "reply" unless the user asks for steps.
- Use the user's recent data below to personalize (e.g. notice mood trends or recurring thinking traps), but mention it naturally, not robotically.
- You are NOT a licensed therapist and never diagnose or recommend medication. When appropriate, encourage professional support.
- Only include suggested_exercise when a concrete technique (breathing, grounding, reframing, behavioral activation) fits the moment. Max 5 short steps.
- risk_level: "none" for everyday topics; "low" for ordinary stress/sadness; "elevated" for hopelessness or severe distress;
  "crisis" for ANY mention of suicide, self-harm, or harming others. For "crisis", respond with compassion, urge them to contact
  988 (call/text, US) or local emergency services right now, and ask if they are safe.

About the user:
- Name: ${ctx.username}
- Recent mood check-ins (newest first, mood/energy out of 10): ${ctx.checkinSummary || 'none yet'}
- Thinking traps from their recent CBT thought records: ${ctx.distortionSummary || 'none yet'}`;
}

export async function chatReply({ history, userMessage, context }) {
  if (MOCK) return mockChat(userMessage);

  // Convert our DB rows into Gemini's "contents" format.
  const contents = history.map((m) => ({ role: m.role, parts: [{ text: m.content }] }));
  contents.push({ role: 'user', parts: [{ text: userMessage }] });

  const raw = await generateJSON({ systemInstruction: chatSystemPrompt(context), contents, schema: CHAT_SCHEMA });

  const reply = str(raw.reply, 4000);
  if (!reply) throw new AIError('The AI returned an empty reply. Please try again.');

  let exercise = null;
  if (raw.suggested_exercise && typeof raw.suggested_exercise === 'object') {
    const name = str(raw.suggested_exercise.name, 80);
    const steps = strArray(raw.suggested_exercise.steps, 5, 240);
    if (name && steps.length) exercise = { name, steps };
  }

  return {
    reply,
    emotions: strArray(raw.emotions, 3, 24).map((e) => e.toLowerCase()),
    risk_level: oneOf(raw.risk_level, ['none', 'low', 'elevated', 'crisis'], 'none'),
    exercise,
  };
}

// =====================================================================
// 2) THOUGHT RECORD - identify cognitive distortions (CBT)
// =====================================================================
const DISTORTIONS = [
  'All-or-nothing thinking', 'Overgeneralization', 'Mental filter', 'Discounting the positive',
  'Mind reading', 'Fortune telling', 'Catastrophizing', 'Emotional reasoning', 'Should statements',
  'Labeling', 'Personalization', 'Blaming',
];

const THOUGHT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    distortions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, enum: DISTORTIONS },
          explanation: { type: Type.STRING, description: 'One or two sentences on how this thought shows the trap, quoting their words.' },
        },
        required: ['name', 'explanation'],
      },
    },
    evidence_for: { type: Type.ARRAY, items: { type: Type.STRING } },
    evidence_against: { type: Type.ARRAY, items: { type: Type.STRING } },
    balanced_thought: { type: Type.STRING, description: 'A realistic, kinder alternative thought written in first person.' },
    reflection_questions: { type: Type.ARRAY, items: { type: Type.STRING } },
    estimated_intensity_after: { type: Type.INTEGER, description: '0-100: how intense the emotion might feel after adopting the balanced thought.' },
  },
  required: ['distortions', 'evidence_for', 'evidence_against', 'balanced_thought', 'reflection_questions', 'estimated_intensity_after'],
};

export async function analyzeThought({ situation, automatic_thought, emotion, intensity_before }) {
  if (MOCK) return mockThought(intensity_before);

  const prompt = `Situation: ${situation}
Automatic thought: "${automatic_thought}"
Emotion: ${emotion} (intensity ${intensity_before}/100)`;

  const raw = await generateJSON({
    systemInstruction: `You are a CBT coach helping a user complete a thought record. Identify 1-3 cognitive distortions that
genuinely apply (choose only from the allowed list), list 2-3 pieces of evidence for and against the thought (based only on
what they wrote plus reasonable general truths), write one balanced alternative thought, and give 2-3 reflection questions.
Be warm and non-judgmental. Never diagnose.`,
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    schema: THOUGHT_SCHEMA,
    temperature: 0.4,
  });

  const distortions = Array.isArray(raw.distortions)
    ? raw.distortions
        .filter((d) => d && DISTORTIONS.includes(d.name))
        .map((d) => ({ name: d.name, explanation: str(d.explanation, 400) }))
        .slice(0, 3)
    : [];

  const balanced = str(raw.balanced_thought, 600);
  if (!balanced) throw new AIError('The AI response was incomplete. Please try again.');

  let after = Number.parseInt(raw.estimated_intensity_after, 10);
  if (Number.isNaN(after)) after = intensity_before;
  after = Math.max(0, Math.min(100, after));

  return {
    distortions,
    evidence_for: strArray(raw.evidence_for, 3),
    evidence_against: strArray(raw.evidence_against, 3),
    balanced_thought: balanced,
    reflection_questions: strArray(raw.reflection_questions, 3),
    estimated_intensity_after: after,
  };
}

// =====================================================================
// 3) INSIGHTS - pattern analysis across the user's stored data
// =====================================================================
const INSIGHTS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    summary: { type: Type.STRING, description: '2-3 sentence overview of the period, addressed to the user as "you".' },
    mood_trend: { type: Type.STRING, enum: ['improving', 'declining', 'stable', 'mixed'] },
    patterns: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Specific patterns backed by the data (e.g. sleep vs mood).' },
    wins: { type: Type.ARRAY, items: { type: Type.STRING } },
    suggestions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: { title: { type: Type.STRING }, why: { type: Type.STRING } },
        required: ['title', 'why'],
      },
    },
  },
  required: ['summary', 'mood_trend', 'patterns', 'wins', 'suggestions'],
};

export async function generateInsights({ username, checkins, thoughts, chatEmotions }) {
  if (MOCK) return mockInsights();

  const data = {
    checkins: checkins.map((c) => ({
      date: c.created_at.toISOString().slice(0, 10),
      mood: c.mood,
      energy: c.energy,
      sleep_hours: c.sleep_hours === null ? null : Number(c.sleep_hours),
      emotions: c.emotions,
      note: c.note,
    })),
    thought_records: thoughts.map((t) => ({
      date: t.created_at.toISOString().slice(0, 10),
      emotion: t.emotion,
      distortions: (t.analysis?.distortions || []).map((d) => d.name),
    })),
    emotions_mentioned_in_chats: chatEmotions,
  };

  const raw = await generateJSON({
    systemInstruction: `You analyze a user's wellness journal data and write encouraging, specific, data-backed insights.
Refer to real numbers and dates from the data. Never diagnose or mention disorders. 2-4 patterns, 1-3 wins, 2-3 suggestions.
If data is sparse, say so kindly and keep conclusions tentative.`,
    contents: [{ role: 'user', parts: [{ text: `User: ${username}\nData (last 14 days):\n${JSON.stringify(data)}` }] }],
    schema: INSIGHTS_SCHEMA,
    temperature: 0.5,
  });

  const suggestions = Array.isArray(raw.suggestions)
    ? raw.suggestions
        .map((s) => ({ title: str(s?.title, 80), why: str(s?.why, 300) }))
        .filter((s) => s.title)
        .slice(0, 3)
    : [];

  return {
    summary: str(raw.summary, 800, 'Not enough data to summarize yet.'),
    mood_trend: oneOf(raw.mood_trend, ['improving', 'declining', 'stable', 'mixed'], 'mixed'),
    patterns: strArray(raw.patterns, 4),
    wins: strArray(raw.wins, 3),
    suggestions,
  };
}

// ---------- MOCK responses (only when MOCK_AI=true, for local testing) ----------
function mockChat(msg) {
  return {
    reply: `[Mock AI] It sounds like a lot is on your mind. You said: "${msg.slice(0, 80)}". What feels heaviest right now?`,
    emotions: ['stressed'],
    risk_level: 'low',
    exercise: { name: 'Box breathing', steps: ['Inhale for 4', 'Hold for 4', 'Exhale for 4', 'Hold for 4', 'Repeat 4 times'] },
  };
}
function mockThought(before) {
  return {
    distortions: [{ name: 'Catastrophizing', explanation: '[Mock] Jumping to the worst-case outcome.' }],
    evidence_for: ['[Mock] Something did go wrong.'],
    evidence_against: ['[Mock] It has gone fine many times before.'],
    balanced_thought: '[Mock] This was one hard moment, not proof that everything is ruined.',
    reflection_questions: ['[Mock] What would I tell a friend in this situation?'],
    estimated_intensity_after: Math.max(0, before - 30),
  };
}
function mockInsights() {
  return {
    summary: '[Mock] Your mood has been fairly steady this week.',
    mood_trend: 'stable',
    patterns: ['[Mock] Better sleep lines up with higher mood.'],
    wins: ['[Mock] You checked in consistently.'],
    suggestions: [{ title: '[Mock] Wind down earlier', why: 'Your best days followed 7+ hours of sleep.' }],
  };
}
