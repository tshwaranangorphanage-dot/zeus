// Auto-seeds DB connections from the `.env` fallback tokens.
//
// The app used to run only on .env tokens (PAGE_ACCESS_TOKEN, IG_ACCESS_TOKEN)
// — now it is DB-first. So that older setups do not lose their data, on server
// start, if .env has a token/account but no connection for that channel+account
// exists in the DB, one is created from it. The user can then view/change/delete
// it in the UI.
//
// Idempotent: if the connection already exists (however it was created), no
// duplicate is made.

const config = require('../config');
const db = require('../db');
const { graphUrl } = require('./send');
const { telegramApi } = require('./telegram');

// Looks up the account's name/screen-name (best-effort — falls back on failure).
// Instagram Login (IGAA...) tokens identify the account through /me, not a
// node lookup. Handles both response shapes Meta uses (object or {data:[...]}).
async function instagramMe(token) {
  try {
    const res = await fetch(
      `${graphUrl('instagram', 'me')}?fields=user_id,username,name&access_token=${encodeURIComponent(token)}`
    );
    const data = await res.json().catch(() => ({}));
    if (data.error) return null;
    const node = Array.isArray(data.data) ? data.data[0] : data;
    return node && (node.user_id || node.id || node.username) ? node : null;
  } catch {
    return null;
  }
}

async function resolveAccountLabel(channel, accountId, token, fallback, apiHost) {
  try {
    const host = apiHost || (channel === 'instagram' ? 'instagram' : 'facebook');
    if (channel === 'instagram' && host === 'instagram') {
      const me = await instagramMe(token);
      return (me && (me.username || me.name)) || fallback;
    }
    const res = await fetch(
      `${graphUrl(host, accountId)}?fields=name,username&access_token=${encodeURIComponent(token)}`
    );
    const data = await res.json().catch(() => ({}));
    return data.name || data.username || fallback;
  } catch {
    return fallback;
  }
}

// Extra connections can be seeded from a JSON env var. This is useful when a
// second Meta app/page is added: the regular PAGE_* env vars stay untouched, so
// existing connections are not replaced.
//
// EXTRA_CONNECTIONS=[{"channel":"facebook","name":"Gemini Trades","account_id":"123","token":"EAA...","app_id":"456","app_secret":"...","verify_token":"..."}]
function extraConnectionsFromEnv() {
  const raw = process.env.EXTRA_CONNECTIONS;
  if (!raw) return [];
  let list;
  try {
    list = JSON.parse(raw);
  } catch (err) {
    console.warn(`[bootstrap] EXTRA_CONNECTIONS is not valid JSON: ${err.message}`);
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => item && item.channel && item.account_id && item.token)
    .map((item) => ({
      channel: item.channel,
      accountId: String(item.account_id),
      token: item.token,
      appId: item.app_id || config.appId,
      appSecret: item.app_secret || config.appSecret,
      // Derive the host from the token: IGAA... = Instagram Login
      // (graph.instagram.com), EAA... = Facebook Login (graph.facebook.com).
      // An explicit api_host still wins.
      apiHost:
        item.api_host ||
        (item.channel === 'instagram' && !String(item.token).startsWith('IGAA')
          ? 'facebook'
          : item.channel === 'instagram'
            ? 'instagram'
            : 'facebook'),
      verifyToken: item.verify_token || config.verifyToken,
      extra: item.extra || {},
      fallbackName: item.name || `${item.channel} (env)`,
      fixedName: Boolean(item.name),
    }));
}

// Candidate sources (from .env only, DB connections do not count here).
function envCandidates() {
  const out = [];
  if (config.pageAccessToken && config.pageId) {
    out.push({
      channel: 'facebook',
      accountId: config.pageId,
      token: config.pageAccessToken,
      appId: config.appId,
      appSecret: config.appSecret,
      apiHost: 'facebook',
      fallbackName: 'Facebook Page (.env)',
      extra: {},
    });
  }
  if (config.igAccessToken || config.pageAccessToken) {
    // Instagram messaging via Facebook Login uses the Page access token
    // (Instagram Login IGAA... tokens are different). So if the IG token is
    // EAA..., give PAGE_ACCESS_TOKEN priority - both channels will then run on
    // the same app/token.
    const igToken =
      config.igAccessToken && config.igAccessToken.startsWith('IGAA')
        ? config.igAccessToken
        : config.pageAccessToken || config.igAccessToken;
    if (igToken) {
      const isIgLogin = igToken.startsWith('IGAA');
      out.push({
        channel: 'instagram',
        // For Instagram Login the account id can be auto-detected from /me.
        accountId: config.igAccountId || '',
        token: igToken,
        // A dedicated Instagram app keeps working when the Facebook app is
        // restricted. Fall back to the shared app only when IG_APP_* is absent.
        appId: isIgLogin ? config.igAppId || config.appId : config.appId,
        appSecret: isIgLogin ? config.igAppSecret || config.appSecret : config.appSecret,
        apiHost: isIgLogin ? 'instagram' : 'facebook',
        fallbackName: 'Instagram Account (.env)',
        extra: {},
      });
    }
  }
  if (config.waAccessToken && config.waPhoneNumberId) {
    out.push({
      channel: 'whatsapp',
      accountId: config.waPhoneNumberId,
      token: config.waAccessToken,
      appId: config.appId,
      appSecret: config.appSecret,
      apiHost: 'facebook',
      fallbackName: 'WhatsApp Business (.env)',
      extra: { wa_own_number: config.waOwnNumber },
    });
  }
  if (config.telegramBotToken) {
    out.push({
      channel: 'telegram',
      accountId: config.telegramAccountId,
      token: config.telegramBotToken,
      apiHost: 'telegram',
      fallbackName: 'Telegram Bot (.env)',
      extra: {},
    });
  }
  out.push(...extraConnectionsFromEnv());
  return out;
}

// Returns the list of connections created (already existing = not included).
async function seedFromEnv() {
  const created = [];
  for (const cand of envCandidates()) {
    if (!cand.token) continue;

    // Never use graph.instagram.com with a Facebook Login token (or the other
    // way round). A wrong host breaks verification and sending, so the token
    // prefix always decides for Instagram.
    if (cand.channel === 'instagram') {
      cand.apiHost = cand.token.startsWith('IGAA') ? 'instagram' : 'facebook';
    }

    let accountId = cand.accountId;
    let name = cand.fallbackName;

    if (cand.channel === 'telegram') {
      // Bot id/name come from the token. Duplicate detection uses this id,
      // so if the API fails we skip the connection.
      const me = await telegramApi(cand.token, 'getMe', {});
      if (!me.ok || !me.data) {
        console.warn(`[bootstrap] Telegram getMe fail: ${me.error || 'unknown'}`);
        continue;
      }
      accountId = accountId || String(me.data.id);
      name =
        [me.data.first_name, me.data.last_name].filter(Boolean).join(' ') ||
        me.data.username ||
        name;
    } else {
      // Instagram Login tokens expose their professional account id via /me.
      if (cand.channel === 'instagram' && cand.apiHost === 'instagram' && !accountId) {
        const me = await instagramMe(cand.token);
        if (me && me.user_id) accountId = String(me.user_id);
        if (me && me.username && !cand.fixedName) name = me.username;
      }
      if (!accountId) continue;
      // Extra connections may carry an explicit label; do not overwrite it
      // with a Graph API lookup (which can fail for a restricted page).
      if (!cand.fixedName) {
        name = await resolveAccountLabel(cand.channel, accountId, cand.token, cand.fallbackName, cand.apiHost);
      }
    }

    // Skip if a connection for the same channel+account+app already exists.
    // The app id matters: the same Instagram account can be linked to two Meta
    // apps (e.g. an old connection and a new one), and both need
    // their own connection so webhook signatures from either app are accepted.
    const existing = db.db
      .prepare(
        'SELECT id FROM connections WHERE channel = ? AND account_id = ? AND COALESCE(app_id, \'\') = ? LIMIT 1'
      )
      .get(cand.channel, String(accountId), String(cand.appId || ''));
    if (existing) continue;

    const conn = db.createConnection({
      channel: cand.channel,
      name,
      accountId,
      token: cand.token,
      appId: cand.appId,
      appSecret: cand.appSecret,
      verifyToken: cand.verifyToken,
      apiHost: cand.apiHost,
      extra: cand.extra,
    });
    console.log(`[bootstrap] created connection from .env: [${cand.channel}] ${name} (id ${conn.id})`);
    created.push(conn);
  }
  return created;
}

module.exports = { seedFromEnv };