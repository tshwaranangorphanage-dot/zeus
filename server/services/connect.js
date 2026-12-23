const config = require('../config');
const db = require('../db');
const { graphUrl } = require('./send');
const { telegramApi, secretForToken } = require('./telegram');
const metaRate = require('./meta-rate');

// Verify a token against the Meta Graph - if the token is valid, we also get
// the account name/ID, which is ideal for showing in the UI.
async function verifyToken(channel, creds) {
  if (!creds || !creds.token) {
    return { ok: false, error: 'Access token missing' };
  }

  if (channel === 'telegram') {
    const result = await telegramApi(creds.token, 'getMe', {});
    if (!result.ok) return { ok: false, error: result.error };
    const bot = result.data || {};
    return {
      ok: true,
      id: bot.id ? String(bot.id) : null,
      name: [bot.first_name, bot.last_name].filter(Boolean).join(' ') || bot.username || null,
      username: bot.username || null,
    };
  }

  const host = creds.apiHost === 'instagram' ? 'instagram' : 'facebook';

  // Instagram Login (graph.instagram.com) has no node lookup by account id -
  // the token's /me endpoint returns the professional account id + username.
  if (channel === 'instagram' && host === 'instagram') {
    try {
      const res = await fetch(
        `${graphUrl('instagram', 'me')}?fields=user_id,username,name,profile_picture_url&access_token=${encodeURIComponent(creds.token)}`
      );
      const data = await res.json();
      if (data.error) {
        if (metaRate.isRateLimitError(data.error)) {
          metaRate.markRateLimited();
          return { ok: false, error: metaRate.friendlyMessage(), rate_limited: true };
        }
        return { ok: false, error: data.error.message };
      }
      const me = Array.isArray(data.data) ? data.data[0] : data;
      if (me && (me.user_id || me.id || me.username)) {
        return {
          ok: true,
          id: String(me.user_id || me.id || creds.accountId || ''),
          name: me.name || me.username || null,
          username: me.username || null,
        };
      }
      return { ok: false, error: 'Token is valid but no Instagram account was found' };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  const node = creds.accountId || 'me';
  try {
    const fetchNode = async (fields) => {
      const res = await fetch(
        `${graphUrl(host, node)}?fields=${encodeURIComponent(fields)}&access_token=${encodeURIComponent(creds.token)}`
      );
      return res.json();
    };

    let data = await fetchNode('id,name,username');
    if (data.error) {
      const msg = String(data.error.message || '').toLowerCase();
      // Some tokens/nodes reject the deprecated `username` field on newer Graph
      // behavior; retry without it so a valid token still verifies.
      if (data.error.code === 12 || msg.includes('username')) {
        data = await fetchNode('id,name');
      }
    }

    if (data.error) {
      if (metaRate.isRateLimitError(data.error)) {
        metaRate.markRateLimited();
        return { ok: false, error: metaRate.friendlyMessage(), rate_limited: true };
      }
      return { ok: false, error: data.error.message };
    }
    if (data.id) {
      return {
        ok: true,
        id: data.id,
        name: data.name || data.username || null,
        username: data.username || null,
      };
    }
    return { ok: false, error: 'Token is valid but no account was found' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Subscribes the webhook to the Meta app (page/instagram/whatsapp).
// Two steps: app-level subscription + page/IG-level subscribe.
async function subscribeWebhook(channel, creds, callbackUrl) {
  if (!creds || !creds.token) return { ok: false, error: 'Access token missing' };
  if (!callbackUrl) return { ok: false, error: 'A public callback URL is required (on the server public host)' };

  // Telegram sets its webhook automatically. We put a hash of the token in the
  // URL so updates reach the right bot in a multi-bot setup, and secret_token
  // confirms the request was sent by Telegram.
  if (channel === 'telegram') {
    // The URL contains a hash of the token, not the connection id. A Render
    // deploy can reset the DB and change the connection id, but as long as the
    // token stays the same the hash stays the same - the webhook still reaches
    // the right place.
    const secret = secretForToken(creds.token);
    const url = `${callbackUrl.replace(/\/$/, '')}/telegram/${secret}`;
    const result = await telegramApi(creds.token, 'setWebhook', {
      url,
      secret_token: secret,
      allowed_updates: ['message'],
      drop_pending_updates: true,
    });
    if (!result.ok) return { ok: false, error: result.error };
    return {
      ok: true,
      success: true,
      object: 'telegram',
      message: 'Telegram webhook set',
      url,
    };
  }

  // Instagram Login only needs the account-level subscription; its webhook
  // fields live in the App Dashboard, so an App ID is optional there.
  const instagramLogin = channel === 'instagram' && creds.apiHost === 'instagram';
  if (!creds.appId && !instagramLogin) {
    return { ok: false, error: 'App ID is missing - it is required for subscription' };
  }

  const objectMap = {
    facebook: 'page',
    instagram: 'instagram',
    whatsapp: 'whatsapp_business_account',
  };
  const object = objectMap[channel];
  if (!object) return { ok: false, error: `Channel ${channel} is not supported` };

  const verifyToken = creds.verifyToken || config.verifyToken;
  if (!verifyToken) return { ok: false, error: 'Verify token missing' };

  // The app-level /subscriptions endpoint only accepts an APP access token
  // ({app-id}|{app-secret}); a page token makes Meta return a
  // "(#15) app access_token" error. The app secret is only available when it
  // has been saved in the connection.
  const appAccessToken = creds.appSecret ? `${creds.appId}|${creds.appSecret}` : creds.token;

  const subscribeApp = () =>
    trySubscribe(
      (fields) =>
        `${graphUrl('facebook', `${creds.appId}/subscriptions`)}` +
        `?object=${encodeURIComponent(object)}` +
        `&callback_url=${encodeURIComponent(callbackUrl)}` +
        `&verify_token=${encodeURIComponent(verifyToken)}` +
        `&fields=${encodeURIComponent(fields)}` +
        `&access_token=${encodeURIComponent(appAccessToken)}`,
      fieldSetsFor(channel, creds.apiHost)
    );

  // Instagram Login (graph.instagram.com): notifications are enabled per
  // account via /subscribed_apps (done before this) and webhook fields are
  // configured in the App Dashboard. The Facebook-app /subscriptions call is
  // optional here - never let it fail the whole Instagram setup.
  if (channel === 'instagram' && creds.apiHost === 'instagram') {
    let message =
      'Account subscribed. In the App Dashboard open Instagram > Webhooks, set the callback URL + verify token and select the messages fields.';
    let fields = null;
    if (creds.appId && creds.appSecret) {
      try {
        const result = await subscribeApp();
        if (result.ok) {
          fields = result.fields || null;
          message = `Webhook subscribed on app ${creds.appId}${fields ? ` [${fields}]` : ''}.`;
        } else {
          message = `Account subscribed, but app-level subscribe failed: ${result.error}. Set the Instagram webhook fields in the App Dashboard.`;
        }
      } catch (err) {
        message = `Account subscribed, but app-level subscribe failed: ${err.message}. Set the Instagram webhook fields in the App Dashboard.`;
      }
    }
    return { ok: true, success: true, object, fields, message };
  }

  try {
    // Step 1: app-level webhook subscription. `messaging_referrals` carries the
    // click-to-message ad referral, but if the app/account does not allow it we
    // still subscribe to plain messages so the inbox keeps working.
    const result = await subscribeApp();
    if (!result.ok) return result;

    return {
      ok: true,
      success: result.success,
      object,
      fields: result.fields,
      message: result.success ? 'Webhook subscribed' : 'Subscription failed',
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Meta accounts differ in which webhook fields they accept. Instagram in
// particular can reject a subscription as a whole if one field (for example
// messaging_referrals) is not enabled for that app/account. The inbox must keep
// working even then, so we try the rich field set first and fall back to plain
// messages. The ad attribution fields are a bonus, not a requirement.
const FULL_FIELDS = 'messages,messaging_postbacks,messaging_referrals';
const BASIC_FIELDS = 'messages,messaging_postbacks';
const MINIMAL_FIELDS = 'messages';

function fieldSetsFor(channel, apiHost) {
  if (channel === 'whatsapp') return [MINIMAL_FIELDS];
  // Instagram Login uses the singular `messaging_referral` field (Facebook
  // Login / Messenger uses the plural one shown above).
  if (channel === 'instagram' && apiHost === 'instagram') {
    return ['messages,messaging_postbacks,messaging_referral', BASIC_FIELDS, MINIMAL_FIELDS];
  }
  return [FULL_FIELDS, BASIC_FIELDS, MINIMAL_FIELDS];
}

// Returns the first field set Meta accepts. Only retries when the error looks
// like a field/parameter problem; token/permission errors are returned as-is.
async function trySubscribe(buildUrl, fieldSets) {
  let lastError = null;
  for (const fields of fieldSets) {
    const res = await fetch(buildUrl(fields), { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!data.error) {
      return { ok: true, success: data.success !== false, fields };
    }
    if (metaRate.isRateLimitError(data.error)) {
      metaRate.markRateLimited();
      lastError = metaRate.friendlyMessage();
      break;
    }
    lastError = data.error.message || data.error.type || `Subscription failed (HTTP ${res.status})`;
    const message = String(lastError).toLowerCase();
    if (!/field|parameter|unknown|invalid|not supported|#100|#10\b/.test(message)) break;
  }
  return { ok: false, error: lastError || 'Subscription failed' };
}

// Links the Page/IG account to the app (page-level subscribe).
async function subscribeAccount(channel, creds) {
  if (!creds || !creds.token) return { ok: false, error: 'Access token missing' };
  // Telegram has no page/IG-style account-level subscribe - the webhook is
  // attached directly to the bot via setWebhook.
  if (channel === 'telegram') return { ok: true, success: true };

  const host = creds.apiHost === 'instagram' ? 'instagram' : 'facebook';
  const instagramLogin = channel === 'instagram' && host === 'instagram';
  if (!creds.accountId && !instagramLogin) {
    return { ok: false, error: 'Account ID is missing' };
  }

  // For Instagram, account_id = IG account id; for a Page, the page id.
  // Instagram Login also accepts /me (the token's own professional account).
  const node = creds.accountId || 'me';

  try {
    // Meta requires `subscribed_fields` explicitly, otherwise:
    // "(#100) The parameter subscribed_fields is required."
    const result = await trySubscribe(
      (fields) =>
        `${graphUrl(host, `${node}/subscribed_apps`)}` +
        `?subscribed_fields=${encodeURIComponent(fields)}` +
        `&access_token=${encodeURIComponent(creds.token)}`,
      fieldSetsFor(channel, creds.apiHost)
    );
    if (!result.ok) return result;
    return { ok: true, success: result.success, fields: result.fields };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { verifyToken, subscribeWebhook, subscribeAccount };
