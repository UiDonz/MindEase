// services/safety.js - crisis screening that runs BEFORE and AFTER the AI.
//
// Why both? A keyword check is fast and never misses obvious phrases, even if
// the AI API is down. Gemini also rates each message (risk_level), which catches
// things a keyword list misses. We take whichever is more serious.

const CRISIS_PATTERNS = [
  /\bkill(ing)?\s+my\s*self\b/i,
  /\bsuicid(e|al)\b/i,
  /\bend(ing)?\s+(my|it)\s+(life|all)\b/i,
  /\bwant\s+to\s+die\b/i,
  /\bdon'?t\s+want\s+to\s+(live|be\s+alive|wake\s+up)\b/i,
  /\bbetter\s+off\s+(dead|without\s+me)\b/i,
  /\bhurt(ing)?\s+my\s*self\b/i,
  /\bself[-\s]?harm\b/i,
  /\bno\s+reason\s+to\s+live\b/i,
  /\boverdose\b/i,
];

const RISK_ORDER = ['none', 'low', 'elevated', 'crisis'];

export function keywordRisk(text) {
  return CRISIS_PATTERNS.some((re) => re.test(text)) ? 'crisis' : 'none';
}

export function maxRisk(a, b) {
  return RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b;
}

// Shown in the UI whenever risk is "elevated" or "crisis".
export const CRISIS_RESOURCES = [
  { name: '988 Suicide & Crisis Lifeline', detail: 'Call or text 988 (US), 24/7', href: 'tel:988' },
  { name: 'Crisis Text Line', detail: 'Text HOME to 741741', href: 'sms:741741?body=HOME' },
  { name: 'Emergency services', detail: 'Call 911 if you are in immediate danger', href: 'tel:911' },
  { name: 'Outside the US', detail: 'Find a helpline at findahelpline.com', href: 'https://findahelpline.com' },
];
