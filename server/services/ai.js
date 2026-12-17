// AI Receptionist - Knowledge Base answer engine.
//
// Design rules (important):
//   1. The saved FAQs are the ONLY approved source of business information.
//   2. The LLM is used as a *router + translator*, not as a writer. It may pick
//      an FAQ id and translate that FAQ's saved answer, but it must never
//      invent policies, prices, payment details, task details or promises.
//   3. If no approved FAQ matches, a polite human-support message is sent and
//      the chat is moved to the human support queue.
//
// Free usage:
//   - No API key: the built-in multilingual keyword matcher works offline.
//   - No API key + internet: Pollinations (free, no key) is tried for semantic
//     matching / translation.
//   - Free API key: Groq, Google Gemini, or OpenRouter free models.
//
// Admin settings (provider, key, model, auto-reply) are stored in app_meta in
// the real SQLite DB, so changes are live immediately - no redeploy.

const db = require('../db');
const { dispatchSend } = require('./send');
const { broadcast } = require('../realtime');
const { encrypt, decrypt, mask } = require('./crypto');

const SETTINGS_KEY = 'ai_settings';
const DEFAULT_FALLBACK =
  "Thank you for your message. I don't have an approved answer for this yet, so I'm moving your chat to our human support team. Someone will assist you shortly.";
const DEFAULT_GREETING = 'Hello! 👋 How can I help you today?';
const CHANNELS = ['facebook', 'instagram', 'telegram', 'whatsapp'];
const PROVIDER_IDS = ['auto', 'pollinations', 'groq', 'gemini', 'openrouter', 'none'];

function numberFromEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

function envDefaults() {
  return {
    autoReply: process.env.AI_AUTO_REPLY !== 'false',
    provider: process.env.AI_PROVIDER || 'auto',
    model: process.env.AI_MODEL || '',
    apiKey:
      process.env.AI_API_KEY ||
      process.env.GROQ_API_KEY ||
      process.env.GEMINI_API_KEY ||
      process.env.OPENROUTER_API_KEY ||
      '',
    fallbackMessage: process.env.AI_FALLBACK_MESSAGE || DEFAULT_FALLBACK,
    confidence: numberFromEnv('AI_CONFIDENCE', 0.5),
    channels: (process.env.AI_CHANNELS || CHANNELS.join(','))
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter((value) => CHANNELS.includes(value)),
  };
}

function readStoredSettings() {
  try {
    const row = db.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(SETTINGS_KEY);
    if (!row || !row.value) return {};
    return JSON.parse(row.value) || {};
  } catch (error) {
    console.warn('[ai] settings read failed:', error.message);
    return {};
  }
}

function getSettings() {
  const env = envDefaults();
  const stored = readStoredSettings();
  const provider = PROVIDER_IDS.includes(stored.provider) ? stored.provider : env.provider;
  const channels = Array.isArray(stored.channels)
    ? stored.channels.filter((value) => CHANNELS.includes(value))
    : env.channels;
  const dbApiKey = stored.apiKeyEnc ? decrypt(stored.apiKeyEnc) : '';
  const apiKey = dbApiKey || env.apiKey || '';
  return {
    autoReply: stored.autoReply !== undefined ? !!stored.autoReply : env.autoReply,
    provider: PROVIDER_IDS.includes(provider) ? provider : 'auto',
    model: stored.model !== undefined ? String(stored.model || '') : env.model,
    apiKey,
    keySource: dbApiKey ? 'database' : env.apiKey ? 'env' : 'none',
    fallbackMessage:
      stored.fallbackMessage !== undefined
        ? String(stored.fallbackMessage || '').slice(0, 4000)
        : env.fallbackMessage,
    confidence:
      stored.confidence !== undefined ? Number(stored.confidence) || env.confidence : env.confidence,
    channels: channels.length ? channels : CHANNELS,
    greetingMessage: stored.greetingMessage || DEFAULT_GREETING,
  };
}

// Public settings for the dashboard - the API key is only ever sent masked.
function publicSettings() {
  const settings = getSettings();
  const provider = resolveProvider(settings);
  const skipping = provider.ready && provider.id !== 'none' && providerInCooldown(provider.id);
  return {
    autoReply: settings.autoReply,
    provider: settings.provider,
    model: settings.model,
    hasKey: !!settings.apiKey,
    keyMasked: mask(settings.apiKey, { head: 6, tail: 4 }),
    keySource: settings.keySource,
    fallbackMessage: settings.fallbackMessage,
    confidence: settings.confidence,
    channels: settings.channels,
    greetingMessage: settings.greetingMessage,
    provider_ready: provider.ready && !skipping,
    provider_status: skipping
      ? `${provider.status} (temporarily skipped after a failed request)`
      : provider.status,
  };
}

function saveSettings(patch = {}) {
  const current = readStoredSettings();
  const next = { ...current };

  if (patch.autoReply !== undefined) next.autoReply = !!patch.autoReply;
  if (patch.provider !== undefined) {
    const provider = String(patch.provider || 'auto');
    next.provider = PROVIDER_IDS.includes(provider) ? provider : 'auto';
  }
  if (patch.model !== undefined) next.model = String(patch.model || '').slice(0, 200);
  if (patch.fallbackMessage !== undefined) {
    next.fallbackMessage = String(patch.fallbackMessage || '').slice(0, 4000) || DEFAULT_FALLBACK;
  }
  if (patch.confidence !== undefined) {
    const value = Number(patch.confidence);
    next.confidence = Number.isFinite(value) ? Math.min(0.9, Math.max(0.15, value)) : 0.5;
  }
  if (Array.isArray(patch.channels)) {
    next.channels = patch.channels
      .map((value) => String(value || '').toLowerCase())
      .filter((value) => CHANNELS.includes(value));
    if (!next.channels.length) next.channels = [...CHANNELS];
  }
  if (patch.greetingMessage !== undefined) {
    next.greetingMessage = String(patch.greetingMessage || '').slice(0, 1000) || DEFAULT_GREETING;
  }
  if (patch.clearKey) {
    next.apiKeyEnc = null;
  } else if (patch.apiKey !== undefined && String(patch.apiKey).trim()) {
    next.apiKeyEnc = encrypt(String(patch.apiKey).trim());
  }

  db.db
    .prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')
    .run(SETTINGS_KEY, JSON.stringify(next));
  try {
    require('./db-snapshot').requestSnapshot();
  } catch {}
  return getSettings();
}

// ------------------------------------------------------------ text helpers
const STOPWORDS = new Set(
  `a an the is are am was were be been being do does did doing have has had having
   i you he she it we they me him her us them my your his its our their mine yours
   to for of in on at by with from as and or but if then than so such that this
   these those there here what which who whom whose when where why how can could
   would should will shall may might must please kindly sir madam
   kya kia kyaa hai hain ho hoga hogi ga gi ge ka ki ke ko se mein main mujhe mera
   meri mere aap ap hum ham tum tumhara tumhari yeh ye wo woh koi kuch bhi na nahi
   aur ya par pr k l liye lie kar karo karte karta karti kiya kia kr rha raha rahi
   batao bataye bataen btao chahiye chaiye please plz pls
   kaise kese kaisay kis kahan kaha kab kabtak kitna kitne kitni kyun kyu`
    .split(/\s+/)
    .filter(Boolean)
);

// Phrase-level synonyms are expanded before tokenization. This is what lets
// "kitne ka hai" / "how much" match an approved "What is the price?" FAQ.
const PHRASE_SYNONYMS = [
  [/\bhow much\b/gi, ' price '],
  [/\bhow many\b/gi, ' quantity '],
  [/\bhow long\b/gi, ' time '],
  [/\bkitne din(?:o|on)?\b/gi, ' time '],
  [/\bkitna (?:time|waqt)\b/gi, ' time '],
  [/\bkitne ka\b/gi, ' price '],
  [/\bkitne ki\b/gi, ' price '],
  [/\bkitna hai\b/gi, ' price '],
  [/\bcash on delivery\b/gi, ' cod '],
  [/\bcod available\b/gi, ' cod available '],
  [/\bdelivery charges?\b/gi, ' delivery price '],
  [/\bdelivery fees?\b/gi, ' delivery price '],
  [/\bshipping charges?\b/gi, ' delivery price '],
  [/\bhour timing\b/gi, ' hours '],
  [/\bopen hours?\b/gi, ' hours '],
  [/\bcontact number\b/gi, ' contact '],
  [/\bphone number\b/gi, ' contact '],
  [/\bwhatsapp number\b/gi, ' contact '],
  [/\bwhere are you\b/gi, ' location '],
  [/\bwhere is your shop\b/gi, ' location '],
  [/\baap kahan\b/gi, ' location '],
  [/\bkahan par\b/gi, ' location '],
  [/\bmoney back\b/gi, ' refund '],
  [/\bwapas kar\b/gi, ' refund '],
  [/\bwapas karna\b/gi, ' refund '],
  [/\baccount ban\b/gi, ' account '],
  [/\bsign up\b/gi, ' account '],
  [/\bsignup\b/gi, ' account '],
  [/\blog in\b/gi, ' login '],
];

const SYNONYM_GROUPS = {
  price: [
    'price', 'prices', 'pricing', 'cost', 'costs', 'rate', 'rates', 'charge',
    'charges', 'fee', 'fees', 'amount', 'kitna', 'kitne', 'kitni', 'qeemat',
    'qimat', 'keemat', 'rupees', 'rs', 'pkr', 'dollar', 'dollars', 'budget',
  ],
  payment: [
    'payment', 'payments', 'pay', 'paid', 'paying', 'jazzcash', 'easypaisa',
    'bank', 'transfer', 'card', 'visa', 'mastercard', 'transaction', 'billing',
    'invoice', 'receipt', 'paisa', 'paisay', 'paise', 'adaigi', 'accountnumber',
  ],
  delivery: [
    'delivery', 'deliver', 'delivers', 'delivered', 'delivering', 'shipping',
    'ship', 'ships', 'courier', 'dispatch', 'parcel', 'order', 'orders',
    'tracking', 'track', 'pohanch', 'pahunch', 'jaega', 'bhej', 'bhejo',
  ],
  refund: [
    'refund', 'refunds', 'return', 'returns', 'exchange', 'replacement',
    'moneyback', 'wapas', 'wapsi', 'returnable',
  ],
  location: [
    'location', 'address', 'shop', 'store', 'branch', 'office', 'jagah',
    'kahan', 'city', 'map', 'directions',
  ],
  time: [
    'time', 'timing', 'timings', 'hours', 'open', 'opened', 'opening', 'close',
    'closed', 'closing', 'schedule', 'kab', 'kabtak', 'khula', 'khulta',
    'band', 'duration', 'take', 'takes', 'day', 'days', 'din', 'dino',
    'waqt',
  ],
  contact: [
    'contact', 'phone', 'number', 'call', 'email', 'helpline', 'rabta', 'whatsapp',
    'mobile', 'landline',
  ],
  account: [
    'account', 'signup', 'registration', 'register', 'login', 'signin', 'create',
  ],
  warranty: ['warranty', 'guarantee', 'guaranty', 'warrenty', 'guaranteed'],
  stock: ['stock', 'available', 'availability', 'mojood', 'instock', 'outofstock'],
  size: ['size', 'sizes', 'measurement', 'measurements', 'fit', 'fitting'],
  color: ['color', 'colors', 'colour', 'colours', 'rang'],
  greeting: ['hi', 'hello', 'hey', 'salam', 'asalam', 'assalam', 'alaikum', 'ola'],
  thanks: ['thanks', 'thank', 'shukriya', 'shukria', 'jazakallah', 'jzk', 'dhanyavad'],
  help: ['help', 'madad', 'assist', 'assistance', 'guide', 'support', 'problem', 'issue'],
};
const SYNONYM_INDEX = new Map();
for (const [canonical, words] of Object.entries(SYNONYM_GROUPS)) {
  for (const word of words) SYNONYM_INDEX.set(word, canonical);
}

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’']/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stemToken(token) {
  if (token.length > 5 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 5 && /(ses|xes|zes|ches|shes)$/.test(token)) return token.slice(0, -2);
  if (token.length > 4 && /[^s]s$/.test(token)) return token.slice(0, -1);
  if (token.length > 6 && token.endsWith('ing')) return token.slice(0, -3);
  if (token.length > 5 && token.endsWith('ed')) return token.slice(0, -2);
  return token;
}

function canonicalToken(token) {
  const stemmed = stemToken(token);
  return SYNONYM_INDEX.get(token) || SYNONYM_INDEX.get(stemmed) || stemmed;
}

function tokenize(value) {
  let text = normalizeText(value);
  for (const [pattern, replacement] of PHRASE_SYNONYMS) text = text.replace(pattern, replacement);
  const tokens = [];
  for (const raw of text.split(' ')) {
    if (!raw || STOPWORDS.has(raw)) continue;
    const token = canonicalToken(raw);
    if (!token || STOPWORDS.has(token)) continue;
    tokens.push(token);
  }
  return tokens;
}

function unique(values) {
  return [...new Set(values)];
}

function overlapFraction(a, b) {
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const value of a) if (b.has(value)) hit += 1;
  return hit / a.size;
}

function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const value of a) if (b.has(value)) hit += 1;
  return (2 * hit) / (a.size + b.size);
}

function aliasPhrases(value) {
  return String(value || '')
    .split(/[,;\n|]+/)
    .map((part) => normalizeText(part))
    .filter((part) => part.length >= 2);
}

function phraseMatches(messageNorm, aliasNorm) {
  if (!aliasNorm) return false;
  const escaped = aliasNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)${escaped}($|\\s)`, 'i').test(messageNorm);
}

function rankFaqs(message, faqs) {
  const messageNorm = normalizeText(message);
  const queryTokens = tokenize(message);
  const querySet = new Set(queryTokens);
  if (!querySet.size) return [];

  return faqs
    .map((faq) => {
      const questionNorm = normalizeText(faq.question);
      const profileSet = new Set([
        ...tokenize(faq.question),
        ...tokenize(faq.aliases),
      ]);
      const answerSet = new Set(tokenize(faq.answer));
      const categorySet = new Set(tokenize(faq.category_name || ''));

      const direct = overlapFraction(querySet, profileSet);
      const inverse = overlapFraction(profileSet, querySet);
      const d = dice(querySet, profileSet);
      const answerOverlap = overlapFraction(querySet, answerSet);
      const categoryOverlap = overlapFraction(querySet, categorySet);

      let score =
        direct * 0.55 + d * 0.2 + inverse * 0.15 + answerOverlap * 0.08 + categoryOverlap * 0.02;

      // Explicit admin aliases are a strong signal.
      const aliases = aliasPhrases(faq.aliases);
      if (aliases.some((alias) => phraseMatches(messageNorm, alias))) score = Math.max(score, 0.96);

      // Whole-question substring (e.g. typing the exact saved question).
      if (
        questionNorm.length >= 4 &&
        (messageNorm.includes(questionNorm) || questionNorm.includes(messageNorm)) &&
        Math.min(messageNorm.length, questionNorm.length) >= 4
      ) {
        score = Math.max(score, 0.92);
      }

      return {
        faq,
        score: Math.max(0, Math.min(1, score)),
        matchedTokens: [...querySet].filter((token) => profileSet.has(token)),
      };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
}

// --------------------------------------------------------------- LLM layer
function resolveProvider(settings) {
  const provider = settings.provider || 'auto';
  const key = settings.apiKey || '';
  const modelOverride = settings.model || '';

  function build(id, ready, status, model) {
    return { id, ready, status, model: modelOverride || model, apiKey: key };
  }

  if (provider === 'none') {
    return build('none', false, 'Local keyword matcher only - no LLM calls.', '');
  }

  if (provider === 'pollinations') {
    return build('pollinations', true, 'Free, no API key required.', 'openai');
  }

  if (provider === 'groq') {
    return build(
      'groq',
      !!key,
      key ? 'Free Groq API key configured.' : 'A free Groq API key is required.',
      'llama-3.3-70b-versatile'
    );
  }

  if (provider === 'gemini') {
    return build(
      'gemini',
      !!key,
      key ? 'Free Google AI Studio key configured.' : 'A free Google AI Studio key is required.',
      'gemini-2.0-flash'
    );
  }

  if (provider === 'openrouter') {
    return build(
      'openrouter',
      !!key,
      key ? 'OpenRouter free model configured.' : 'An OpenRouter API key is required.',
      'meta-llama/llama-3.3-70b-instruct:free'
    );
  }

  // auto: use a key when present, otherwise Pollinations (free/no key).
  if (!key) return build('pollinations', true, 'Free, no API key required.', 'openai');
  if (key.startsWith('gsk_')) {
    return build('groq', true, 'Detected a Groq key.', 'llama-3.3-70b-versatile');
  }
  if (key.startsWith('AIza')) {
    return build('gemini', true, 'Detected a Google AI Studio key.', 'gemini-2.0-flash');
  }
  if (key.startsWith('sk-or-')) {
    return build(
      'openrouter',
      true,
      'Detected an OpenRouter key.',
      'meta-llama/llama-3.3-70b-instruct:free'
    );
  }
  return build('groq', true, 'Using Groq with the configured key.', 'llama-3.3-70b-versatile');
}

async function callOpenAiCompatible(provider, system, user, model, apiKey) {
  const endpoints = {
    groq: 'https://api.groq.com/openai/v1/chat/completions',
    openrouter: 'https://openrouter.ai/api/v1/chat/completions',
    pollinations: 'https://text.pollinations.ai/openai',
  };
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = process.env.PUBLIC_URL || 'https://zeus.local';
    headers['X-Title'] = 'ZEUS AI Receptionist';
  }
  const response = await fetch(endpoints[provider], {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.1,
      max_tokens: 900,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${provider} HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${provider} returned non-JSON: ${text.slice(0, 200)}`);
  }
  const content = data?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) {
    return content.map((part) => part?.text || '').join('');
  }
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error(`${provider} returned an empty response`);
  }
  return content;
}

async function callGemini(system, user, model, apiKey) {
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}` +
    `:generateContent?key=${encodeURIComponent(apiKey)}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { temperature: 0.1, maxOutputTokens: 900 },
    }),
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`gemini HTTP ${response.status}: ${text.slice(0, 300)}`);
  const data = JSON.parse(text);
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const content = parts.map((part) => part?.text || '').join('');
  if (!content.trim()) throw new Error('gemini returned an empty response');
  return content;
}

async function callLlm(provider, system, user) {
  if (provider.id === 'gemini') {
    return callGemini(system, user, provider.model, provider.apiKey);
  }
  return callOpenAiCompatible(provider.id, system, user, provider.model, provider.apiKey);
}

function parseJsonObject(text) {
  let value = String(text || '').trim();
  value = value.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    return JSON.parse(value);
  } catch {}

  const start = value.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < value.length; i += 1) {
    const char = value[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(value.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function detectLanguage(text) {
  const value = String(text || '');
  if (/[\u0600-\u06FF]/.test(value)) return 'ur';
  if (/[\u0900-\u097F]/.test(value)) return 'hi';
  if (/[\u0400-\u04FF]/.test(value)) return 'ru';
  if (/[\u4E00-\u9FFF]/.test(value)) return 'zh';
  if (/[\u3040-\u30FF]/.test(value)) return 'ja';
  if (/[\uAC00-\uD7AF]/.test(value)) return 'ko';
  const romanUrdu = [
    'kya', 'kia', 'hai', 'hain', 'kaise', 'kese', 'kitna', 'kitne', 'kitni',
    'aap', 'ap', 'mujhe', 'mera', 'meri', 'nahi', 'karo', 'karna', 'batao',
    'chahiye', 'kahan', 'kab', 'kyun', 'shukriya', 'salam', 'bhai', 'ji',
  ];
  const tokens = normalizeText(value).split(' ');
  if (tokens.filter((token) => romanUrdu.includes(token)).length >= 2) return 'ur';
  return 'en';
}

function lllmPrompt(message, faqs) {
  const ranked = rankFaqs(message, faqs);
  let candidates;
  if (faqs.length <= 80) {
    candidates = faqs;
  } else {
    const topIds = new Set(ranked.slice(0, 35).map((entry) => entry.faq.id));
    const top = faqs.filter((faq) => topIds.has(faq.id));
    const rest = faqs.filter((faq) => !topIds.has(faq.id)).slice(0, 45);
    candidates = [...top, ...rest];
  }

  const catalog = candidates
    .map((faq) => {
      const question = String(faq.question || '').replace(/\s+/g, ' ').slice(0, 300);
      const aliases = String(faq.aliases || '').replace(/\s+/g, ' ').slice(0, 300);
      const answer = String(faq.answer || '').replace(/\s+/g, ' ').slice(0, 900);
      const category = String(faq.category_name || '').slice(0, 80);
      return `${faq.id}. question: ${question}\n   aliases: ${aliases || '-'}\n   category: ${category || '-'}\n   approved answer: ${answer}`;
    })
    .join('\n\n');

  const system = `You are the FAQ router for a business customer-support bot.

STRICT RULES:
- The "approved answer" lines are the ONLY business knowledge you may use.
- Never invent, modify, extend or guess policies, prices, payment details, delivery times, product/task details, availability, or promises.
- Pick exactly ONE FAQ whose question and aliases match the customer's meaning, including paraphrases, synonyms, spelling mistakes, Roman Urdu, Urdu, Hindi, Arabic or other languages.
- If no FAQ is a clear match, set faq_id to null. Do not force a match.
- If a match is found, set confidence from 0 to 1.
- Detect the customer's language as a 2-letter ISO code (for example en, ur, hi, ar, es).
- If the customer's language differs from the approved answer's language, translate the approved answer faithfully into the customer's language. Never add, remove, update or reinterpret any fact.
- If you cannot translate safely, return the approved answer unchanged.
- Return strict JSON only, with no markdown and no extra text:
{"faq_id": 123 or null, "confidence": 0.0-1.0, "language": "en", "answer": "final reply text"}`;

  const user = `CUSTOMER MESSAGE:
"""${String(message || '').slice(0, 4000)}"""

FAQ CATALOG (only these ids are valid):
${catalog || '(empty - no saved FAQs)'}`;

  return { system, user, candidates };
}

async function llmMatch(message, faqs, settings) {
  const provider = resolveProvider(settings);
  if (!provider.ready || provider.id === 'none' || !faqs.length) {
    return { result: null, provider };
  }
  const { system, user, candidates } = lllmPrompt(message, faqs);
  const raw = await callLlm(provider, system, user);
  const parsed = parseJsonObject(raw);
  if (!parsed) throw new Error(`Could not parse AI response: ${String(raw).slice(0, 200)}`);

  const id = Number(parsed.faq_id);
  const faq = Number.isFinite(id) ? candidates.find((entry) => entry.id === id) || faqs.find((entry) => entry.id === id) : null;
  const confidence = Number(parsed.confidence);
  return {
    result: {
      faq: faq || null,
      confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
      language: String(parsed.language || '').toLowerCase().slice(0, 8) || detectLanguage(message),
      answer: typeof parsed.answer === 'string' ? parsed.answer.trim().slice(0, 5000) : '',
    },
    provider,
  };
}

function safeTranslatedAnswer(candidateAnswer, storedAnswer) {
  if (!candidateAnswer) return storedAnswer;
  if (candidateAnswer.length < 2) return storedAnswer;
  // Guard against a model that ignores the rules and writes an essay.
  if (candidateAnswer.length > Math.max(300, storedAnswer.length * 4)) return storedAnswer;
  // Never let a translation silently change a price, phone number or quantity.
  const numbers = String(storedAnswer).match(/\d+(?:[.,]\d+)?/g) || [];
  if (numbers.some((value) => !candidateAnswer.includes(value))) return storedAnswer;
  return candidateAnswer;
}

// ---------------------------------------------------------- answer engine
// If a provider times out or errors, skip it for a few minutes instead of
// making every customer wait for the timeout. The local matcher answers
// immediately in the meantime.
const llmCooldown = new Map();
const LLM_COOLDOWN_MS = 5 * 60 * 1000;

function providerInCooldown(id) {
  const until = llmCooldown.get(id) || 0;
  return until > Date.now();
}

async function answerQuestion(message, options = {}) {
  const settings = options.settings || getSettings();
  const threshold =
    options.confidence !== undefined ? Number(options.confidence) : settings.confidence;
  const faqs = db.listFaqs({ enabled: true, limit: 2000 });
  const ranked = rankFaqs(message, faqs);
  const localBest = ranked[0] || null;

  const provider = resolveProvider(settings);
  const llmReady =
    provider.ready && provider.id !== 'none' && !providerInCooldown(provider.id);
  const response = {
    matched: false,
    faq: null,
    reply: '',
    confidence: localBest ? localBest.score : 0,
    language: detectLanguage(message),
    mode: llmReady ? 'llm' : 'local',
    provider: provider.id,
    provider_status: llmReady
      ? provider.status
      : providerInCooldown(provider.id)
        ? `${provider.status} (temporarily skipped after a failed request)`
        : provider.status,
    error: null,
    candidates: ranked.slice(0, 5).map((entry) => ({
      id: entry.faq.id,
      question: entry.faq.question,
      score: Number(entry.score.toFixed(3)),
    })),
  };

  let llm = null;
  // An exact English question/alias hit is already safe and deterministic.
  // Skip the network call so the customer gets an instant reply (and so a free
  // provider's rate limit cannot delay an obvious answer). Multilingual
  // messages still go through the provider so the saved answer can be
  // translated faithfully.
  if (
    llmReady &&
    localBest &&
    localBest.score >= 0.9 &&
    localBest.score >= threshold &&
    response.language === 'en' &&
    detectLanguage(localBest.faq.answer) === 'en'
  ) {
    response.matched = true;
    response.faq = localBest.faq;
    response.confidence = localBest.score;
    response.reply = String(localBest.faq.answer || '').trim();
    response.mode = 'local-strong';
    return response;
  }

  if (llmReady && faqs.length) {
    try {
      llm = await llmMatch(message, faqs, settings);
      llmCooldown.delete(provider.id);
    } catch (error) {
      response.error = error.message;
      response.mode = 'local';
      llmCooldown.set(provider.id, Date.now() + LLM_COOLDOWN_MS);
      console.warn(`[ai] ${provider.id} failed, using local matcher: ${error.message}`);
    }
  }

  if (llm && llm.result) {
    const { faq, confidence, language, answer } = llm.result;
    response.language = language || response.language;
    if (faq && confidence >= threshold) {
      const storedAnswer = String(faq.answer || '').trim();
      const answerLanguage = detectLanguage(storedAnswer);
      const translated =
        language && language !== answerLanguage
          ? safeTranslatedAnswer(answer, storedAnswer)
          : storedAnswer;
      response.matched = true;
      response.faq = faq;
      response.confidence = confidence;
      response.reply = translated || storedAnswer;
      return response;
    }

    // If the LLM explicitly found no match but the lexical score is extremely
    // strong (an exact question/alias hit), trust the deterministic match.
    if (!faq && localBest && localBest.score >= 0.85) {
      response.matched = true;
      response.faq = localBest.faq;
      response.confidence = localBest.score;
      response.reply = String(localBest.faq.answer || '').trim();
      response.mode = 'local-strong';
      return response;
    }
    return response;
  }

  // No LLM available/failed -> deterministic matching over approved FAQs.
  if (localBest && localBest.score >= threshold) {
    response.matched = true;
    response.faq = localBest.faq;
    response.confidence = localBest.score;
    response.reply = String(localBest.faq.answer || '').trim();
    response.mode = 'local';
  }
  return response;
}

// --------------------------------------------------------- auto-reply flow
const pendingReplies = new Map();
const lastAiReplyAt = new Map();

function isPlaceholderBody(body) {
  const text = String(body || '').trim();
  if (!text) return true;
  if (text.startsWith('[') && text.endsWith(']')) return true;
  // Bot commands like /start are not customer questions.
  if (text.startsWith('/')) return true;
  return false;
}

function isAcknowledgement(body) {
  const text = normalizeText(body);
  if (!text) return true;
  if (text.length > 60) return false;
  return /^(ok|okay|k|thanks|thank you|thx|shukriya|shukria|jazakallah|jzk|great|good|nice|perfect|yes|yeah|yep|han|haan|ji|theek|thik|done|received|👍|🙏|❤️|❤)$/i.test(
    text
  );
}

function isGreeting(body) {
  const text = normalizeText(body);
  if (!text || text.length > 40) return false;
  return /^(?:hi|hello|hey|ola|salam|asalam|assalam|assalamu alaikum|assalam o alaikum|asalam o alaikum|salam alaikum|alaikum|good morning|good afternoon|good evening)(?: there)?$/i.test(
    text
  );
}

function hasLaterAgentReply(conversationId, messageId) {
  try {
    const row = db.db
      .prepare(
        `SELECT id FROM messages
         WHERE conversation_id = ? AND id > ? AND direction = 'outbound' AND sender != 'ai'
         LIMIT 1`
      )
      .get(conversationId, messageId);
    return !!row;
  } catch {
    return false;
  }
}

async function sendAiReply(conversation, body) {
  const result = await dispatchSend(conversation, conversation.external_id, body, null);
  if (!result.ok) {
    console.warn(`[ai] send failed for conversation ${conversation.id}: ${result.error || 'unknown'}`);
    return { ok: false, error: result.error || 'Send failed' };
  }
  const record = db.addMessage({
    conversationId: conversation.id,
    direction: 'outbound',
    body,
    type: 'text',
    metaId: (result.data && result.data.message_id) || null,
    sender: 'ai',
  });
  record.agent_name = 'AI Assistant';
  const full = db.getConversation(conversation.id);
  broadcast('message', { conversation: full, message: record });
  lastAiReplyAt.set(conversation.id, Date.now());
  return { ok: true, message: record, conversation: full };
}

function queueForHuman(conversation, message) {
  const miss = db.addFaqMiss({
    conversationId: conversation.id,
    channel: conversation.channel,
    question: message.body,
    customerName: conversation.contact_name,
  });
  const updated = db.setConversationStatus(conversation.id, 'pending');
  broadcast('faq-miss', { miss });
  broadcast('conversation', { conversation: updated });
  return miss;
}

async function runAutoReply(conversationId, messageId) {
  const settings = getSettings();
  if (!settings.autoReply) return;

  const conversation = db.getConversation(conversationId);
  const message = db.getMessage(messageId);
  if (!conversation || !message || message.direction !== 'inbound') return;
  if (conversation.blocked) return;
  if (!settings.channels.includes(conversation.channel)) return;
  if (isPlaceholderBody(message.body)) return;
  if (hasLaterAgentReply(conversation.id, message.id)) return;

  const result = await answerQuestion(message.body, { settings });

  if (result.matched) {
    const sent = await sendAiReply(conversation, result.reply);
    // If delivery failed, a human should still see the question.
    if (!sent.ok) queueForHuman(conversation, message);
    return;
  }

  // Simple acknowledgements ("ok", "thanks", emoji) do not need a queue entry.
  if (isAcknowledgement(message.body)) return;

  // A greeting with no FAQ gets a safe, generic greeting - not a fake policy.
  if (isGreeting(message.body)) {
    await sendAiReply(conversation, settings.greetingMessage || DEFAULT_GREETING);
    return;
  }

  // No approved answer: tell the customer human support will help, move the
  // conversation to the support queue, and save the pending question.
  queueForHuman(conversation, message);
  await sendAiReply(conversation, settings.fallbackMessage || DEFAULT_FALLBACK);
  console.log(`[ai] no FAQ match for conversation ${conversation.id} - moved to human queue`);
}

function scheduleAutoReply({ conversationId, messageId, body }) {
  try {
    const settings = getSettings();
    if (!settings.autoReply) return;
    if (isPlaceholderBody(body)) return;

    const previous = pendingReplies.get(conversationId);
    if (previous && previous.timer) clearTimeout(previous.timer);

    const timer = setTimeout(() => {
      pendingReplies.delete(conversationId);
      runAutoReply(conversationId, messageId).catch((error) => {
        console.warn('[ai] auto-reply error:', error.message);
      });
    }, 1400);
    if (typeof timer.unref === 'function') timer.unref();
    pendingReplies.set(conversationId, { timer, messageId });
  } catch (error) {
    console.warn('[ai] schedule failed:', error.message);
  }
}

module.exports = {
  CHANNELS,
  DEFAULT_FALLBACK,
  getSettings,
  publicSettings,
  saveSettings,
  resolveProvider,
  answerQuestion,
  scheduleAutoReply,
  rankFaqs,
  tokenize,
  normalizeText,
  detectLanguage,
};
