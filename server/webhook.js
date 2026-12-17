const crypto = require('node:crypto');
const express = require('express');
const config = require('./config');
const db = require('./db');
const { resolveContact } = require('./services/userinfo');
const { saveUpload } = require('./services/uploads');
const { telegramApi, secretForToken, fileUrl } = require('./services/telegram');
const webhooklog = require('./services/webhooklog');
const { scheduleAutoReply } = require('./services/ai');
const { broadcast } = require('./realtime');

const router = express.Router();

// Secrets can come from .env as well as from UI-added connections. Each app
// has its own signature, so all of them have to be accepted.
const relaxSig = process.env.WEBHOOK_SIG_RELAX === 'true';

function allSecrets() {
  // A dedicated Instagram app (IG_APP_SECRET) has a different signature, so
  // include it alongside the shared Facebook app secret.
  const fromEnv = (config.appSecret || '')
    .split(',')
    .concat(config.igAppSecret || '')
    .map((s) => s.trim())
    .filter(Boolean);
  const fromDb = db.listAllAppSecrets();
  return [...new Set([...fromEnv, ...fromDb])];
}

function allVerifyTokens() {
  return [
    ...new Set([config.verifyToken, config.igVerifyToken, ...db.listAllVerifyTokens()].filter(Boolean)),
  ];
}

function verifyHubSignature(req) {
  const sig = req.get('x-hub-signature-256');
  const secrets = allSecrets();
  if (!secrets.length || !sig) return true;
  const raw = req.rawBody || JSON.stringify(req.body);
  for (const secret of secrets) {
    const expected = crypto
      .createHmac('sha256', secret)
      .update(raw)
      .digest('hex');
    if (`sha256=${expected}` === sig) return true;
  }
  if (relaxSig) {
    console.warn('[webhook] WEBHOOK_SIG_RELAX=true -> accepting without valid signature');
    return true;
  }
  return false;
}

// GET /webhook - Meta handshake when subscribing
router.get('/', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && allVerifyTokens().includes(token)) {
    console.log('[webhook] Subscription verified');
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

function messageBodyFromMessagingEvent(msg) {
  if (msg.text) return msg.text;
  if (msg.quick_reply && msg.quick_reply.payload) return msg.quick_reply.payload;
  if (msg.postback && msg.postback.payload) return msg.postback.payload;
  if (Array.isArray(msg.attachments) && msg.attachments.length) {
    return `[Attachment: ${msg.attachments[0].type || 'media'}]`;
  }
  return null;
}

// Click-to-message ads put a referral object on the message (or postback)
// event. Meta uses this for Messenger and Instagram ads; WhatsApp click-to-
// WhatsApp ads send their own referral shape on each message.
function referralFromMessagingEvent(event) {
  const candidates = [
    event && event.referral,
    event && event.message && event.message.referral,
    event && event.postback && event.postback.referral,
  ];
  return candidates.find(
    (ref) => ref && typeof ref === 'object' && Object.keys(ref).length
  ) || null;
}

// Along with emoji/sticker messages, Messenger sometimes sends a profile
// picture CDN URL in attachments. Storing it as media used to produce a long
// "📄 https://scontent...stp=cp0_dst-jpg...&_nc_cat=1" link in the chat.
// Such URLs are not files sent by the user.
function looksLikeProfilePicUrl(url) {
  const value = String(url || '');
  if (!value) return false;
  // Real Instagram/Facebook DM attachments are often served from lookaside
  // (e.g. /ig_messaging_cdn/?asset_id=...). Never filter those out.
  if (/\/ig_messaging_cdn\//i.test(value) || /\/messaging_cdn\//i.test(value) || /[?&]asset_id=/i.test(value)) {
    return false;
  }
  // Note: we do not filter on `_nc_cat` alone - it also appears in real
  // images. A profile pic is identified by `stp=cp0_dst-jpg` (crop) or a
  // platform lookaside profile-pic URL.
  return (
    /stp=cp0_dst-jpg/i.test(value) ||
    /platform-lookaside\.fbsbx\.com/i.test(value) ||
    (/lookaside\.fbsbx\.com/i.test(value) && !/[?&]asset_id=/i.test(value))
  );
}

function reactionBody(reaction) {
  const emoji = String((reaction && (reaction.emoji || reaction.reaction)) || '').trim() || '??';
  const action = String((reaction && reaction.action) || 'react').toLowerCase();
  if (action === 'unreact') return `Removed reaction ${emoji}`;
  return `Reacted ${emoji}`;
}

const MEDIA_ATTACHMENT_TYPES = new Set(['image', 'video', 'audio', 'file', 'sticker']);

// Only attachments that actually contain a media file. Types like
// share/template/fallback carry only a link or metadata, not a file.
function realMessagingAttachments(msg) {
  const list = Array.isArray(msg.attachments) ? msg.attachments : [];
  return list.filter((attach) => {
    const type = String((attach && attach.type) || '').toLowerCase();
    const url = (attach && attach.payload && attach.payload.url) || '';
    if (!MEDIA_ATTACHMENT_TYPES.has(type)) return false;
    if (looksLikeProfilePicUrl(url)) return false;
    return Boolean(url);
  });
}

// messenger-style payload (object: 'page' | 'instagram')
async function ingestMessaging(object, event, accountId) {
  const msg = event.message || event.postback || {};
  if (msg.is_echo) return; // outbound copy - ignore

  // Instagram/Facebook reactions can arrive as a separate messaging event.
  // Store them as visible timeline items instead of dropping them.
  const reaction = event.reaction;
  if (reaction && (reaction.emoji || reaction.reaction || reaction.action)) {
    const channel = object === 'instagram' ? 'instagram' : 'facebook';
    const extId = (event.sender && event.sender.id) || null;
    if (!extId) return;
    const connection = db.findConnectionForChannel(channel, accountId);
    let info = { name: extId, photo: null };
    try { info = await resolveContact(channel, extId, connection && connection.id); } catch {}
    const conversation = db.findOrCreateConversation({
      channel,
      externalId: extId,
      contactName: info.name,
      photo: info.photo,
      connectionId: connection && connection.id,
    });
    db.incrementUnread(conversation.id, false);
    db.reopenIfResolved(conversation.id);
    let replyToId = null;
    if (reaction.mid) {
      const quoted = db.findMessageByMetaId(reaction.mid, conversation.id);
      if (quoted) replyToId = quoted.id;
    }
    const record = db.addMessage({
      conversationId: conversation.id,
      direction: 'inbound',
      body: reactionBody(reaction),
      type: 'reaction',
      metaId: reaction.mid ? String(reaction.mid) + ':reaction:' + String(reaction.action || 'react') : null,
      sender: 'customer',
      replyToId,
    });
    const full = db.getConversation(conversation.id);
    broadcast('message', { conversation: full, message: record });
    console.log(`[webhook] ${channel} <- from ${info.name}: ${record.body}`);
    return;
  }

  const channel = object === 'instagram' ? 'instagram' : 'facebook';

  // sender lives on the EVENT, not on event.message
  const extId = (event.sender && event.sender.id) || null;
  if (!extId) return;

  // Find the connection for this page/IG account so the reply uses that same
  // token. (One page's token will not work in another page's conversation.)
  const connection = db.findConnectionForChannel(channel, accountId);

  let info = { name: extId, photo: null };
  try {
    info = await resolveContact(channel, extId, connection && connection.id);
  } catch {
    /* keep fallback */
  }

  // Store the photo only on facebook/webhook-first contact; for instagram the
  // scoped-user node usually has no profile_pic, so photo stays null there.
  const referral = referralFromMessagingEvent(event);
  const conversation = db.findOrCreateConversation({
    channel,
    externalId: extId,
    contactName: info.name,
    photo: info.photo,
    connectionId: connection && connection.id,
    ad: referral,
  });
  if (referral) {
    console.log(
      `[webhook] ${channel} ad referral for ${info.name}: ${referral.ad_id || referral.ref || referral.source || 'unknown'}`
    );
  }

  // A `messaging_referrals` event carries only ad attribution, not a message.
  // Create/label the conversation but do not mark it unread until the actual
  // message arrives.
  const hasMessageContent = Boolean(event.message || event.postback);
  if (hasMessageContent) {
    db.incrementUnread(conversation.id, false);
    db.reopenIfResolved(conversation.id);
  }

  const rawAttachments = Array.isArray(msg.attachments) ? msg.attachments : [];
  const attachments = realMessagingAttachments(msg);
  const hasMedia = attachments.length > 0;

  // Media workflows
  if (hasMedia) {
    let replyToId = null;
    if (msg.reply_to && msg.reply_to.mid) {
      const quoted = db.findMessageByMetaId(msg.reply_to.mid, conversation.id);
      if (quoted) replyToId = quoted.id;
    }
    attachments.forEach((attach, i) => {
      const attachType = String(attach.type || '').toLowerCase();
      // Stickers are images - render them like an image, otherwise the client
      // shows them as "📄 <url>".
      const mediaType = attachType === 'sticker' ? 'image' : attachType || 'document';
      const record = db.addMessage({
        conversationId: conversation.id,
        direction: 'inbound',
        body: i === 0 && msg.text ? msg.text : '',
        type: attachType && attachType !== 'file' ? attachType : 'document',
        metaId: msg.mid || null,
        mediaType,
        mediaUrl: (attach.payload && attach.payload.url) || null,
        sender: 'customer',
        replyToId,
      });
      const full = db.getConversation(conversation.id);
      broadcast('message', { conversation: full, message: record });
      console.log(`[webhook] ${channel} <- from ${info.name}: [${attach.type || 'media'}] ${record.media_url || ''}`);
      if (record.body) {
        scheduleAutoReply({ conversationId: conversation.id, messageId: record.id, body: record.body });
      }
    });
    return;
  }

  // Remove attachments that were not media (profile pic / share / fallback)
  // from the body - otherwise a useless label like `[Attachment: image]` shows up.
  let body = messageBodyFromMessagingEvent({ ...msg, attachments });
  if (body === null && rawAttachments.length) {
    const t = String(rawAttachments[0].type || '').toLowerCase();
    body = t === 'share' ? '[shared post]' : t === 'story_mention' ? '[story mention]' : '[attachment]';
  }
  if (body === null) return;

  // Customer replies carry a reply_to.mid — link it to the original message so
  // the quoted media/text shows in the thread.
  let replyToId = null;
  if (msg.reply_to && msg.reply_to.mid) {
    const quoted = db.findMessageByMetaId(msg.reply_to.mid, conversation.id);
    if (quoted) replyToId = quoted.id;
  }

  const record = db.addMessage({
    conversationId: conversation.id,
    direction: 'inbound',
    body,
    type: msg.sticker ? 'sticker' : 'text',
    metaId: msg.mid || null,
    sender: 'customer',
    replyToId,
  });

  const full = db.getConversation(conversation.id);
  broadcast('message', { conversation: full, message: record });
  console.log(`[webhook] ${channel} <- from ${info.name}: ${body}`);
  scheduleAutoReply({ conversationId: conversation.id, messageId: record.id, body });
}

function ingestWhatsApp(entry) {
  // entry.id is the WABA ID, while our connection stores the phone number ID.
  // So we try matching by WABA id first, then fall back to the default.
  const accountId = entry.id;
  const connection = db.findConnectionForChannel('whatsapp', accountId);
  const ownNumber = String(
    (connection && connection.extra && connection.extra.wa_own_number) || config.waOwnNumber || ''
  ).replace(/\D/g, '');

  for (const change of entry.changes || []) {
    const value = change.value || {};
    const messages = Array.isArray(value.messages) ? value.messages : [];
    if (!messages.length) continue; // statuses / unknown

    const contacts = Array.isArray(value.contacts) ? value.contacts : [];

    for (const msg of messages) {
      const from = msg.from;
      if (!from || (ownNumber && from.replace(/\D/g, '') === ownNumber)) {
        continue; // echo of our own outbound message
      }

      const contact = contacts.find((c) => String(c.wa_id) === String(from));
      const name = (contact && contact.profile && contact.profile.name) || from;
      const referral =
        msg.referral && typeof msg.referral === 'object' && Object.keys(msg.referral).length
          ? msg.referral
          : null;

      const conversation = db.findOrCreateConversation({
        channel: 'whatsapp',
        externalId: from,
        contactName: name,
        connectionId: connection && connection.id,
        ad: referral,
      });
      if (referral) {
        console.log(
          `[webhook] whatsapp ad referral for ${name}: ${referral.source_id || referral.ref || referral.source_type || 'unknown'}`
        );
      }

      db.incrementUnread(conversation.id, false);
      db.reopenIfResolved(conversation.id);

      const body = msg.type === 'text' && msg.text
        ? msg.text.body
        : `[${msg.type || 'unknown'} attachment]`;

      const record = db.addMessage({
        conversationId: conversation.id,
        direction: 'inbound',
        body,
        type: msg.type || 'text',
        metaId: msg.id || null,
      });

      const full = db.getConversation(conversation.id);
      broadcast('message', { conversation: full, message: record });
      console.log(`[webhook] whatsapp <- from ${name} (${from}): ${body}`);
      if (msg.type === 'text') {
        scheduleAutoReply({ conversationId: conversation.id, messageId: record.id, body });
      }
    }
  }
}

// --------------------------------------------------------------- Telegram
// Telegram updates contain message.photo/video/document etc. The largest
// photo size is the last one.
function telegramMediaFromMessage(msg) {
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const photo = msg.photo[msg.photo.length - 1];
    return {
      type: 'image',
      mediaType: 'image',
      fileId: photo.file_id,
      mime: 'image/jpeg',
      placeholder: '[Photo]',
      fileName: `telegram-photo-${msg.message_id}.jpg`,
    };
  }
  if (msg.video) {
    return {
      type: 'video',
      mediaType: 'video',
      fileId: msg.video.file_id,
      mime: msg.video.mime_type || 'video/mp4',
      placeholder: '[Video]',
      fileName: msg.video.file_name || `telegram-video-${msg.message_id}.mp4`,
    };
  }
  if (msg.animation) {
    return {
      type: 'video',
      mediaType: 'video',
      fileId: msg.animation.file_id,
      mime: msg.animation.mime_type || 'video/mp4',
      placeholder: '[Animation]',
      fileName: msg.animation.file_name || `telegram-animation-${msg.message_id}.mp4`,
    };
  }
  if (msg.voice) {
    return {
      type: 'audio',
      mediaType: 'audio',
      fileId: msg.voice.file_id,
      mime: msg.voice.mime_type || 'audio/ogg',
      placeholder: '[Voice message]',
      fileName: `telegram-voice-${msg.message_id}.ogg`,
    };
  }
  if (msg.audio) {
    return {
      type: 'audio',
      mediaType: 'audio',
      fileId: msg.audio.file_id,
      mime: msg.audio.mime_type || 'audio/mpeg',
      placeholder: '[Audio]',
      fileName: msg.audio.file_name || `telegram-audio-${msg.message_id}.mp3`,
    };
  }
  if (msg.sticker) {
    return {
      type: 'sticker',
      mediaType: 'image',
      fileId: msg.sticker.file_id,
      mime: 'image/webp',
      placeholder: '[Sticker]',
      fileName: `telegram-sticker-${msg.message_id}.webp`,
    };
  }
  if (msg.document) {
    return {
      type: 'document',
      mediaType: 'document',
      fileId: msg.document.file_id,
      mime: msg.document.mime_type || 'application/octet-stream',
      placeholder: '[Document]',
      fileName: msg.document.file_name || `telegram-document-${msg.message_id}`,
    };
  }
  return null;
}

// Downloads a file from the Telegram server and saves it to our uploads (or
// R2). We do not send the direct file URL containing the bot token to the
// browser - that would leak the token. On failure, the message still goes
// through with a placeholder.
async function downloadTelegramMedia(token, media) {
  const info = await telegramApi(token, 'getFile', { file_id: media.fileId });
  if (!info.ok || !info.data || !info.data.file_path) {
    console.warn(`[webhook] telegram getFile fail: ${info.error || 'no file_path'}`);
    return null;
  }
  try {
    const res = await fetch(fileUrl(token, info.data.file_path), {
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    const saved = await saveUpload(buffer, media.fileName, media.mime);
    return saved.url;
  } catch (err) {
    console.warn(`[webhook] telegram media save fail: ${err.message}`);
    return null;
  }
}

// Fetches the sender's Telegram profile photo and saves it as a normal upload,
// so the browser never sees a URL containing the bot token.
async function downloadTelegramProfilePhoto(token, userId) {
  try {
    const info = await telegramApi(token, 'getUserProfilePhotos', {
      user_id: Number(userId),
      limit: 1,
      offset: 0,
    });
    const photos = info.ok && info.data && info.data.photos ? info.data.photos : [];
    const sizes = photos[0];
    if (!Array.isArray(sizes) || !sizes.length) return null;
    // Sizes are ordered smallest to largest; the last one is the best quality.
    const file = sizes[sizes.length - 1];
    if (!file || !file.file_id) return null;
    return await downloadTelegramMedia(token, {
      fileId: file.file_id,
      fileName: `telegram-profile-${userId}.jpg`,
      mime: 'image/jpeg',
    });
  } catch (err) {
    console.warn(`[webhook] telegram profile photo fail: ${err.message}`);
    return null;
  }
}

async function ingestTelegram(connection, update) {
  const msg = update.message || update.channel_post;
  if (!msg) return; // edited_message, callback_query etc. are ignored for now

  const chat = msg.chat || {};
  if (!chat.id) return;

  const from = msg.from || {};
  const externalId = String(chat.id);
  const fromId = from.id != null ? String(from.id) : null;
  const username = from.username || null;
  // Telegram only reveals a phone number when the user shares a contact.
  const phone = (msg.contact && msg.contact.phone_number) || null;
  const fromName = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || '';
  // In a group, show the group title rather than the sender's name.
  const contactName =
    chat.type === 'private' ? fromName || externalId : chat.title || fromName || externalId;

  let conversation = db.findOrCreateConversation({
    channel: 'telegram',
    externalId,
    contactName,
    connectionId: connection.id,
  });

  let photo = null;
  let photoChecked = false;
  // Fetch the profile photo once per conversation. Save even a failed lookup
  // as checked so repeated messages do not keep calling Telegram.
  if (!conversation.photo && !conversation.telegram_photo_checked && fromId) {
    photo = await downloadTelegramProfilePhoto(connection.token, fromId);
    photoChecked = true;
  }
  if (fromId || username || phone || photo || photoChecked) {
    conversation = db.setTelegramIdentity(conversation.id, {
      userId: fromId,
      username,
      phone,
      photo,
      photoChecked,
    });
  }

  db.incrementUnread(conversation.id, false);
  db.reopenIfResolved(conversation.id);

  const media = telegramMediaFromMessage(msg);
  if (media) {
    const mediaUrl = await downloadTelegramMedia(connection.token, media);
    const body = msg.caption || media.placeholder;
    const record = db.addMessage({
      conversationId: conversation.id,
      direction: 'inbound',
      body,
      type: media.type,
      metaId: msg.message_id ? String(msg.message_id) : null,
      mediaType: media.mediaType,
      mediaUrl,
      sender: 'customer',
    });
    const full = db.getConversation(conversation.id);
    broadcast('message', { conversation: full, message: record });
    console.log(`[webhook] telegram <- from ${contactName}: ${body}`);
    if (msg.caption) {
      scheduleAutoReply({ conversationId: conversation.id, messageId: record.id, body });
    }
    return;
  }

  const body = msg.text || msg.caption;
  if (!body) return;

  const record = db.addMessage({
    conversationId: conversation.id,
    direction: 'inbound',
    body,
    type: 'text',
    metaId: msg.message_id ? String(msg.message_id) : null,
    sender: 'customer',
  });
  const full = db.getConversation(conversation.id);
  broadcast('message', { conversation: full, message: record });
  console.log(`[webhook] telegram <- from ${contactName}: ${body}`);
  scheduleAutoReply({ conversationId: conversation.id, messageId: record.id, body });
}

// The Telegram webhook URL contains a SHA-256 hash of the bot token. A DB
// reset can change the connection id, but the token/hash stays the same - so
// the URL stays stable. On every webhook we look up the matching connection.
function findTelegramConnectionBySecret(secret) {
  for (const row of db.listConnections()) {
    if (row.channel !== 'telegram' || !row.enabled || !row.has_token) continue;
    const conn = db.getConnection(row.id);
    if (conn && conn.token && secretForToken(conn.token) === secret) return conn;
  }
  return null;
}

// POST /webhook/telegram/:secret - Telegram bot updates. The secret token is
// verified via the header; the token hash in the URL provides multi-bot support.
router.post(
  '/telegram/:secret',
  express.raw({ type: '*/*', limit: '25mb' }),
  async (req, res) => {
    const secret = String(req.params.secret || '');
    const connection = findTelegramConnectionBySecret(secret);
    if (!connection) return res.sendStatus(404);

    const provided = req.get('x-telegram-bot-api-secret-token') || '';
    if (provided !== secret) {
      console.warn('[webhook] telegram secret mismatch');
      return res.sendStatus(403);
    }

    let payload = req.body;
    if (Buffer.isBuffer(payload)) {
      try {
        payload = JSON.parse(payload.toString('utf8'));
      } catch {
        return res.sendStatus(400);
      }
    }
    webhooklog.add(payload, { signatureOk: true });

    // Telegram needs an immediate 200, otherwise it keeps resending the same update.
    res.status(200).send('OK');

    try {
      await ingestTelegram(connection, payload || {});
    } catch (err) {
      console.error('[webhook] telegram ingest error:', err);
    }
  }
);

// POST /webhook - receives events from all connected Meta apps
router.post('/', express.raw({ type: ['application/json', 'application/*+json'] }), async (req, res) => {
  req.rawBody = Buffer.isBuffer(req.body) ? req.body : (req.rawBody || null);
  if (Buffer.isBuffer(req.body)) {
    try { req.body = JSON.parse(req.body.toString('utf8')); } catch (err) { return res.sendStatus(400); }
  } else if (typeof req.body === 'string') {
    try { req.body = JSON.parse(req.body); } catch (err) { return res.sendStatus(400); }
  }
  console.log(`[webhook] POST received | bytes: ${req.rawBody ? req.rawBody.length : 'n/a'} | object: ${(req.body || {}).object}`);
  const signatureOk = verifyHubSignature(req);
  webhooklog.add(req.body, { signatureOk });
  if (!signatureOk) {
    console.warn('[webhook] Bad signature');
    return res.sendStatus(403);
  }

  // Always ack immediately; Meta retries on non-2xx
  res.status(200).send('EVENT_RECEIVED');

  const payload = req.body || {};
  const object = payload.object;

  try {
    if (object === 'whatsapp_business_account') {
      for (const entry of payload.entry || []) ingestWhatsApp(entry);
    } else if (object === 'page' || object === 'instagram') {
      for (const entry of payload.entry || []) {
        // entry.id = page ID or IG account ID: this gives us the right connection
        const accountId = entry.id;
        entry.messaging = entry.messaging || [];
        for (const event of entry.messaging) {
          await ingestMessaging(object, event, accountId);
        }
      }
    } else {
      console.log(`[webhook] Unhandled object: ${object}`);
    }
  } catch (err) {
    console.error('[webhook] ingest error:', err);
  }
});

module.exports = router;