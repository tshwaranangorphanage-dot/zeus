const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const db = require('../db');
const { telegramApi, botUrl } = require('./telegram');
const metaRate = require('./meta-rate');

// There are two credential sources:
//  1) A connection added via the UI (connections table) -> priority
//  2) .env fallback (old setup, still supported)
// First the connection linked to the conversation, otherwise the first enabled
// connection for the channel, then .env.

function resolveCredentials(channel, connectionId) {
  let conn = null;
  if (connectionId) conn = db.getConnection(connectionId);

  // No connection attached to this conversation after the webhook? Use the
  // channel default.
  if (!conn || !conn.enabled) {
    conn = db.findConnectionForChannel(channel, null) || conn;
  }

  if (conn && conn.enabled) {
    // Instagram can be linked through both Facebook Login and Instagram Login.
    // If this conversation is attached to an old Facebook-hosted connection but
    // an Instagram Login connection exists for the same account, send through
    // the independent one (replies keep working after a Facebook suspension).
    if (channel === 'instagram' && conn.apiHost !== 'instagram' && conn.accountId) {
      const better = db.findConnectionForChannel('instagram', conn.accountId);
      if (better && better.apiHost === 'instagram') conn = better;
    }
    return {
      source: 'connection',
      connectionId: conn.id,
      connectionName: conn.name,
      token: conn.token || '',
      accountId: conn.accountId || '',
      appId: conn.appId || '',
      appSecret: conn.appSecret || '',
      apiHost: conn.apiHost || 'facebook',
      extra: conn.extra || {},
    };
  }

  // ---- .env fallback
  if (channel === 'facebook') {
    return {
      source: 'env',
      connectionId: null,
      token: config.pageAccessToken,
      accountId: config.pageId,
      appSecret: config.appSecret,
      apiHost: 'facebook',
      extra: {},
    };
  }
  if (channel === 'instagram') {
    // For Instagram via Facebook Login (EAA...), the Page access token works.
    const igToken =
      config.igAccessToken && config.igAccessToken.startsWith('IGAA')
        ? config.igAccessToken
        : config.pageAccessToken || config.igAccessToken;
    const isIgLogin = Boolean(igToken && igToken.startsWith('IGAA'));
    return {
      source: 'env',
      connectionId: null,
      token: igToken,
      accountId: config.igAccountId,
      appId: isIgLogin ? config.igAppId || config.appId : config.appId,
      appSecret: isIgLogin ? config.igAppSecret || config.appSecret : config.appSecret,
      apiHost: isIgLogin ? 'instagram' : 'facebook',
      extra: {},
    };
  }
  if (channel === 'whatsapp') {
    return {
      source: 'env',
      connectionId: null,
      token: config.waAccessToken,
      accountId: config.waPhoneNumberId,
      appSecret: config.appSecret,
      apiHost: 'facebook',
      extra: { wa_own_number: config.waOwnNumber },
    };
  }
  if (channel === 'telegram') {
    return {
      source: 'env',
      connectionId: null,
      token: config.telegramBotToken,
      accountId: config.telegramAccountId,
      appSecret: '',
      apiHost: 'telegram',
      extra: {},
    };
  }

  return { source: 'none', connectionId: null, token: '', accountId: '', extra: {} };
}

const graphUrl = (host, path) => `https://graph.${host}.com/${config.graphVersion}/${path}`;

async function graphPost(host, path, accessToken, body) {
  const url = `${graphUrl(host, path)}?access_token=${encodeURIComponent(accessToken)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const err = data.error || {};
    // App-level quota hit (#4 etc.) - show a clear message and start a cooldown
    // so background jobs (sync, contact lookups) stop adding to the problem.
    if (metaRate.isRateLimitError(err)) {
      metaRate.markRateLimited();
      return {
        ok: false,
        error: metaRate.friendlyMessage(),
        blocked: false,
        rate_limited: true,
        code: err.code,
        subcode: err.error_subcode,
      };
    }
    const code = err.code;
    const sub = err.error_subcode;
    const blocked = code === 10 || code === 200 || code === 551 || sub === 2018109 || /blocked|not available|recipient/i.test(err.message || '');
    return { ok: false, error: err.message || `HTTP ${res.status}`, blocked, code, subcode: sub };
  }
  return { ok: true, data };
}

function buildAttachmentMessage(attachment) {
  if (!attachment || !attachment.url) return null;
  if (attachment.url.startsWith('/')) return { __local: true };
  const typeMap = { audio: 'audio', video: 'video', image: 'image', document: 'file' };
  const type = typeMap[attachment.type] || 'file';
  return { attachment: { type, payload: { url: attachment.url } } };
}

// The send endpoint for Messenger is "me/messages". Instagram must be sent to
// the IG account id ("{ig-id}/messages"): with a system-user token `me` is the
// system user, not the Instagram account, and Meta rejects it with
// "Unsupported post request. Object with ID 'me' ...". Older page-token setups
// accept `me`, so we retry there if the account node is not supported.
async function sendMetaMessage(creds, recipientId, text, attachment, options = {}) {
  if (!creds.token) return { ok: false, error: 'No access token configured for this channel' };
  const host = creds.apiHost === 'instagram' ? 'instagram' : 'facebook';
  const { node = 'me', fallbackNode = null, humanAgent = false } = options;
  const msg = buildAttachmentMessage(attachment);
  if (msg?.__local) return { ok: false, error: 'Media URL must be public. Configure R2/storage for uploads.' };

  const payload = {
    recipient: { id: recipientId },
    message: msg || { text },
  };
  let result = await graphPost(host, `${node}/messages`, creds.token, payload);

  // Wrong node for this token type - try the alternate node once. Nothing was
  // delivered on this failure, so a retry cannot duplicate a message.
  if (
    !result.ok &&
    fallbackNode &&
    result.code === 100 &&
    /unsupported post request|object with id/i.test(result.error || '')
  ) {
    result = await graphPost(host, `${fallbackNode}/messages`, creds.token, payload);
  }
  if (result.ok || !humanAgent) return result;

  // If Meta's 24-hour standard window has ended, a normal reply (#10) is
  // rejected. An agent is replying manually from the dashboard, so we try the
  // Messenger HUMAN_AGENT tag (valid for up to 7 days). This tag is only for
  // Messenger - it is not sent on Instagram.
  const outsideWindow = result.code === 10 && /outside the allowed window/i.test(result.error || '');
  if (!outsideWindow) return result;

  const tagged = await graphPost(host, `${node}/messages`, creds.token, {
    ...payload,
    messaging_type: 'MESSAGE_TAG',
    tag: 'HUMAN_AGENT',
  });
  if (tagged.ok) return tagged;

  return {
    ...tagged,
    error:
      `The 24-hour reply window has ended and the HUMAN_AGENT tag (7 days) also did not work: ${tagged.error || result.error}`,
  };
}

function sendFacebook(creds, psid, text, attachment) {
  return sendMetaMessage(creds, psid, text, attachment, { node: 'me', humanAgent: true });
}

function sendInstagram(creds, igsid, text, attachment) {
  // Instagram Login (graph.instagram.com) accepts /me for the token's own
  // professional account, so a blank account id is still usable there.
  const instagramLogin = creds.apiHost === 'instagram';
  if (!creds.accountId && !instagramLogin) {
    return { ok: false, error: 'Instagram account id (IG account ID) is required to send' };
  }
  if (!creds.token) return { ok: false, error: 'No Instagram access token configured' };
  // Send through the IG account node. Old page-token connections may only
  // accept "me", so fall back to it if Meta says the account node is not
  // supported. HUMAN_AGENT tagging is Messenger-only, so it is disabled here.
  return sendMetaMessage(creds, igsid, text, attachment, {
    node: creds.accountId || 'me',
    fallbackNode: creds.accountId ? 'me' : null,
    humanAgent: false,
  });
}

async function sendWhatsApp(creds, to, text, attachment) {
  if (!creds.accountId) {
    return { ok: false, error: 'WhatsApp Phone Number ID is required to send' };
  }
  if (!creds.token) return { ok: false, error: 'No WhatsApp access token configured' };

  if (attachment?.url?.startsWith('/')) return { ok: false, error: 'Media URL must be public. Configure R2/storage for uploads.' };
  const payload = attachment
    ? {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: attachment.type === 'image' ? 'image' : 'document',
        [attachment.type === 'image' ? 'image' : 'document']: { link: attachment.url },
      }
    : {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'text',
        text: { body: text },
      };

  return graphPost('facebook', `${creds.accountId}/messages`, creds.token, payload);
}

const TELEGRAM_MEDIA = {
  image: { method: 'sendPhoto', field: 'photo' },
  video: { method: 'sendVideo', field: 'video' },
  audio: { method: 'sendAudio', field: 'audio' },
  document: { method: 'sendDocument', field: 'document' },
};

// Sends Telegram text as JSON. For media, either supplies a public URL or
// sends a local upload as a file in a multipart request (Telegram cannot reach
// our server itself, so a local file has to be attached).
async function sendTelegram(creds, chatId, text, attachment) {
  if (!creds.token) return { ok: false, error: 'No Telegram bot token configured' };
  const id = String(chatId);

  if (!attachment || !attachment.url) {
    const result = await telegramApi(creds.token, 'sendMessage', {
      chat_id: id,
      text: text || '',
      disable_web_page_preview: true,
    });
    return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
  }

  const media = TELEGRAM_MEDIA[attachment.type] || TELEGRAM_MEDIA.document;
  const form = new FormData();
  form.append('chat_id', id);
  if (text) form.append('caption', text);

  try {
    if (/^https?:\/\//i.test(attachment.url)) {
      form.append(media.field, attachment.url);
    } else if (attachment.url.startsWith('/uploads/')) {
      const filePath = path.join(config.uploadDir, path.basename(attachment.url));
      const buffer = fs.readFileSync(filePath);
      form.append(media.field, new Blob([buffer]), path.basename(filePath));
    } else if (attachment.url.startsWith('/')) {
      return { ok: false, error: 'Telegram media URL must be public' };
    } else {
      form.append(media.field, attachment.url);
    }

    const res = await fetch(botUrl(creds.token, media.method), {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(60000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      const desc = data.description || `HTTP ${res.status}`;
      const blocked = /blocked|forbidden|can't be messaged|chat not found|bot was blocked/i.test(desc);
      return { ok: false, error: desc, blocked };
    }
    return { ok: true, data: data.result };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// channel + optional conversation data. The old call signature
// (channel, externalId, ...) still works so no existing caller breaks.
function dispatchSend(channelOrConversation, externalId, text, attachment) {
  let channel = channelOrConversation;
  let connectionId = null;
  if (channelOrConversation && typeof channelOrConversation === 'object') {
    channel = channelOrConversation.channel;
    connectionId = channelOrConversation.connection_id || null;
  }

  const creds = resolveCredentials(channel, connectionId);

  switch (channel) {
    case 'facebook':
      return sendFacebook(creds, externalId, text, attachment);
    case 'instagram':
      return sendInstagram(creds, externalId, text, attachment);
    case 'whatsapp':
      return sendWhatsApp(creds, externalId, text, attachment);
    case 'telegram':
      return sendTelegram(creds, externalId, text, attachment);
    case 'whatsapp_qr': {
      // Personal number linked through WhatsApp Web (QR). Required lazily so
      // the Meta/Telegram senders stay independent of the Baileys module.
      const waQr = require('./wa-qr');
      return waQr.sendText(externalId, text, attachment);
    }
    default:
      return Promise.resolve({ ok: false, error: `Unknown channel: ${channel}` });
  }
}

// Looks up the channel's page/IG account/WABA name (to show in the UI).
async function describeAccount(channel, connectionId) {
  const creds = resolveCredentials(channel, connectionId);
  if (!creds.token) return { ok: false, error: 'No token configured' };

  if (channel === 'telegram') {
    const result = await telegramApi(creds.token, 'getMe', {});
    if (!result.ok) return { ok: false, error: result.error };
    const bot = result.data || {};
    return {
      ok: true,
      id: bot.id ? String(bot.id) : creds.accountId || null,
      name: [bot.first_name, bot.last_name].filter(Boolean).join(' ') || bot.username || null,
      username: bot.username || null,
    };
  }

  try {
    const host = creds.apiHost === 'instagram' ? 'instagram' : 'facebook';

    // Instagram Login (graph.instagram.com) uses /me?fields=user_id,username -
    // `id` there is app-scoped, not the professional account id.
    if (channel === 'instagram' && host === 'instagram') {
      const meRes = await fetch(
        `${graphUrl('instagram', 'me')}?fields=user_id,username,name,profile_picture_url&access_token=${encodeURIComponent(creds.token)}`
      );
      const meData = await meRes.json();
      if (meData.error) {
        if (metaRate.isRateLimitError(meData.error)) {
          metaRate.markRateLimited();
          return { ok: false, error: metaRate.friendlyMessage(), rate_limited: true };
        }
        return { ok: false, error: meData.error.message };
      }
      const me = Array.isArray(meData.data) ? meData.data[0] : meData;
      if (me) {
        return {
          ok: true,
          id: String(me.user_id || me.id || creds.accountId || ''),
          name: me.name || me.username || null,
          username: me.username || null,
        };
      }
    }

    const node = creds.accountId || 'me';
    const res = await fetch(
      `${graphUrl(host, node)}?fields=id,name,username&access_token=${encodeURIComponent(creds.token)}`
    );
    const data = await res.json();
    if (data.error) {
      if (metaRate.isRateLimitError(data.error)) {
        metaRate.markRateLimited();
        return { ok: false, error: metaRate.friendlyMessage(), rate_limited: true };
      }
      return { ok: false, error: data.error.message };
    }
    return {
      ok: true,
      id: data.id || creds.accountId || null,
      name: data.name || data.username || null,
      username: data.username || null,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = {
  dispatchSend,
  resolveCredentials,
  describeAccount,
  graphUrl,
  buildAttachmentMessage,
};
