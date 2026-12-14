// WhatsApp Web (QR login) connection + bulk text sender.
//
// This is deliberately separate from the official WhatsApp Cloud API
// connections: the owner scans a QR once from WhatsApp > Linked devices, the
// session keys are stored in SQLite (so the R2 snapshot restores them after a
// deploy), and messages are sent through WhatsApp Web (Baileys).
//
// Bulk sending is risky for a personal number, so jobs are rate limited and
// capped. Only owner accounts can call the API.

const QRCode = require('qrcode');
const pino = require('pino');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const db = require('../db');
const dbSnapshot = require('./db-snapshot');
const { encrypt, decrypt } = require('./crypto');
const { broadcast } = require('../realtime');
const { saveUpload } = require('./uploads');

const logger = pino({ level: process.env.WA_QR_LOG_LEVEL || 'silent' });

// Personal-number chats live in their own channel so they never mix with the
// official WhatsApp Cloud API conversations (different transport, different
// number, different reply path).
const CHANNEL = 'whatsapp_qr';

const MAX_CONTACTS = 500;
const MIN_DELAY_MS = 3000;
const MAX_DELAY_MS = 60000;
const DEFAULT_DELAY_MS = 7000;
const MAX_MESSAGE_CHARS = 4096;
// WhatsApp limits media captions to 1024 characters.
const MAX_CAPTION_CHARS = 1024;
const BULK_IMAGE_MIMES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];

let libPromise = null;
function loadLib() {
  if (!libPromise) libPromise = import('@whiskeysockets/baileys');
  return libPromise;
}

// ------------------------------------------------------------- auth storage
// Same shape as Baileys' useMultiFileAuthState, but backed by SQLite. The
// values are AES-256-GCM encrypted (same key as the channel tokens), because
// the session keys include the WhatsApp identity/private keys and the DB
// snapshot is uploaded to R2.
async function useDbAuthState() {
  const { initAuthCreds, BufferJSON, proto } = await loadLib();
  const read = (key) => {
    const row = db.db.prepare('SELECT value FROM wa_qr_auth WHERE key = ?').get(key);
    if (!row) return null;
    try {
      // Rows written before encryption are plain JSON - fall back to them once.
      const raw = String(row.value);
      const plain = raw.startsWith('v1:') ? decrypt(raw) : raw;
      return JSON.parse(plain, BufferJSON.reviver);
    } catch {
      return null;
    }
  };
  const write = (key, value) => {
    db.db
      .prepare('INSERT OR REPLACE INTO wa_qr_auth (key, value) VALUES (?, ?)')
      .run(key, encrypt(JSON.stringify(value, BufferJSON.replacer)));
  };
  const remove = (key) => db.db.prepare('DELETE FROM wa_qr_auth WHERE key = ?').run(key);

  const creds = read('creds') || initAuthCreds();

  const authState = {
    creds,
    keys: {
      get: async (type, ids) => {
        const data = {};
        await Promise.all(
          ids.map(async (id) => {
            let value = read(`${type}-${id}`);
            if (type === 'app-state-sync-key' && value) {
              try {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              } catch {}
            }
            data[id] = value === null ? undefined : value;
          })
        );
        return data;
      },
      set: async (data) => {
        for (const type of Object.keys(data)) {
          for (const id of Object.keys(data[type])) {
            const value = data[type][id];
            if (value) write(`${type}-${id}`, value);
            else remove(`${type}-${id}`);
          }
        }
        dbSnapshot.requestSnapshot();
      },
    },
  };

  const saveCreds = () => {
    write('creds', authState.creds);
    dbSnapshot.requestSnapshot();
  };

  return { state: authState, saveCreds };
}

function clearAuth() {
  try {
    db.db.prepare('DELETE FROM wa_qr_auth').run();
    dbSnapshot.requestSnapshot();
  } catch {}
}

function hasSession() {
  try {
    return !!db.db.prepare("SELECT 1 AS ok FROM wa_qr_auth WHERE key = 'creds' LIMIT 1").get();
  } catch {
    return false;
  }
}

// ------------------------------------------------------------- connection
const state = {
  phase: 'disconnected', // disconnected | connecting | qr | open | logged_out
  qr: null,
  qr_data_url: null,
  me: null,
  last_error: null,
  connected_at: null,
  updated_at: Math.floor(Date.now() / 1000),
};

let sock = null;
let wanted = false;
let connecting = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let qrToken = 0;

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function emitStatus() {
  state.updated_at = nowSec();
  try {
    broadcast('wa-qr', getStatus());
  } catch {}
}

function setQr(qr) {
  state.phase = 'qr';
  state.qr = qr;
  state.qr_data_url = null;
  state.last_error = null;
  const token = ++qrToken;
  QRCode.toDataURL(qr, { margin: 1, width: 360, errorCorrectionLevel: 'M' })
    .then((url) => {
      if (token === qrToken && state.qr === qr) {
        state.qr_data_url = url;
        emitStatus();
      }
    })
    .catch(() => {});
  emitStatus();
}

function resetState(phase, error = null) {
  state.phase = phase;
  state.qr = null;
  state.qr_data_url = null;
  qrToken += 1;
  state.last_error = error;
  state.connected_at = null;
  state.updated_at = nowSec();
}

function scheduleReconnect() {
  if (reconnectTimer || !wanted) return;
  const delay = Math.min(30000, 3000 * (reconnectAttempts + 1));
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (wanted && !sock) connect().catch(() => {});
  }, delay);
  if (reconnectTimer.unref) reconnectTimer.unref();
}

async function connect() {
  if (sock && (state.phase === 'open' || state.phase === 'connecting' || state.phase === 'qr')) {
    return getStatus();
  }
  if (connecting) return connecting;

  wanted = true;
  state.phase = 'connecting';
  state.last_error = null;
  emitStatus();

  connecting = (async () => {
    const {
      default: makeWASocket,
      Browsers,
      DisconnectReason,
      fetchLatestBaileysVersion,
    } = await loadLib();

    const { state: authState, saveCreds } = await useDbAuthState();

    let version;
    try {
      ({ version } = await fetchLatestBaileysVersion());
    } catch {}

    const socket = makeWASocket({
      auth: authState,
      logger,
      version,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Boss Lucy'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
    });
    sock = socket;
    socket.ev.on('creds.update', saveCreds);
    socket.ev.on('messages.upsert', onMessagesUpsert);

    socket.ev.on('connection.update', (update) => {
      if (sock !== socket) return;
      const { connection, lastDisconnect, qr } = update || {};

      if (qr) setQr(qr);

      if (connection === 'open') {
        reconnectAttempts = 0;
        state.phase = 'open';
        state.qr = null;
        state.qr_data_url = null;
        state.last_error = null;
        state.connected_at = nowSec();
        const user = socket.user || {};
        const rawId = String(user.id || '');
        state.me = {
          id: rawId || null,
          phone: rawId ? rawId.split('@')[0].split(':')[0] : null,
          name: user.name || user.verifiedName || user.pushName || null,
        };
        dbSnapshot.requestSnapshot();
        emitStatus();
      }

      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        const loggedOut =
          code === 401 || (DisconnectReason && code === DisconnectReason.loggedOut);
        const restart =
          code === 515 || (DisconnectReason && code === DisconnectReason.restartRequired);
        sock = null;
        state.qr = null;
        state.qr_data_url = null;
        qrToken += 1;

        if (loggedOut) {
          wanted = false;
          resetState('logged_out', 'Logged out from WhatsApp. Scan the QR again.');
          clearAuth();
          emitStatus();
          return;
        }

        if (!wanted) {
          resetState('disconnected', null);
          emitStatus();
          return;
        }

        state.phase = 'connecting';
        state.last_error = lastDisconnect?.error?.message || 'WhatsApp connection closed';
        state.connected_at = null;
        emitStatus();
        if (restart) {
          // Baileys asks for a quick restart right after pairing.
          setTimeout(() => {
            if (wanted && !sock) connect().catch(() => {});
          }, 250);
        } else {
          scheduleReconnect();
        }
      }
    });

    return getStatus();
  })()
    .catch((err) => {
      wanted = false;
      resetState('disconnected', err.message || String(err));
      emitStatus();
      throw err;
    })
    .finally(() => {
      connecting = null;
    });

  return connecting;
}

async function logout() {
  wanted = false;
  reconnectAttempts = 0;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const old = sock;
  sock = null;
  resetState('disconnected', null);
  emitStatus();
  if (old) {
    try {
      await old.logout();
    } catch {}
  }
  clearAuth();
  resetState('disconnected', null);
  emitStatus();
  return getStatus();
}

function getStatus() {
  return {
    phase: state.phase,
    connected: state.phase === 'open',
    qr: state.qr,
    qr_data_url: state.qr_data_url,
    me: state.me,
    last_error: state.last_error,
    connected_at: state.connected_at,
    updated_at: state.updated_at,
    has_session: hasSession(),
    bulk_running: [...jobs.values()].filter((job) => job.status === 'running').length,
  };
}

// ------------------------------------------------------------- bulk sending
const jobs = new Map();
let jobSeq = 0;

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

async function waitWithCancel(job, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (job.cancel_requested) return;
    await sleep(Math.min(250, end - Date.now()));
  }
}

function rawNumberList(input) {
  if (Array.isArray(input)) {
    return input.flatMap((value) => String(value || '').split(/[\n,;]+/)).map((s) => s.trim()).filter(Boolean);
  }
  return String(input || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Accepts "+92 300 1234567", "0092...", "0300 1234567" (with a default country
// code) and lines like "Ali Khan 03001234567".
function normalizeNumber(value, defaultCountryCode) {
  const text = String(value || '').trim();
  if (!text) return null;
  const chunks = text.match(/\+?\d[\d\s().-]{5,}\d/g);
  const candidate = chunks && chunks.length ? chunks[chunks.length - 1] : text;

  let digits = candidate.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);

  const cc = String(defaultCountryCode || '').replace(/\D/g, '');
  if (digits.startsWith('0')) {
    if (!cc) return null; // local format without a country code is ambiguous
    digits = cc + digits.replace(/^0+/, '');
  } else if (cc && digits.length <= 10 && !digits.startsWith(cc)) {
    digits = cc + digits;
  }

  if (digits.length < 8 || digits.length > 15) return null;
  return digits;
}

// ------------------------------------------------------------- inbox (inbound)
// Messages that arrive on the linked personal number become normal inbox
// conversations in their own channel, so they can be read and replied to from
// the dashboard like every other channel.

const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.3gp': 'video/3gpp',
  '.mkv': 'video/x-matroska',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
};

// WhatsApp wraps some messages (disappearing, view-once, captions, edits).
function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < 5 && current; i += 1) {
    const next =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message ||
      current.documentWithCaptionMessage?.message ||
      current.editedMessage?.message;
    if (!next) break;
    current = next;
  }
  return current || null;
}

function inboundJid(key) {
  const remote = String(key?.remoteJid || '');
  const alt = String(key?.remoteJidAlt || '');
  // Newer accounts can address the chat by a LID; remoteJidAlt usually carries
  // the phone-number JID. Reply to whichever one is present.
  if (remote.endsWith('@s.whatsapp.net')) return remote;
  if (alt.endsWith('@s.whatsapp.net')) return alt;
  if (remote.endsWith('@lid')) return remote;
  if (alt.endsWith('@lid')) return alt;
  return null; // groups, status@broadcast, newsletters
}

function textFromContent(m) {
  return String(
    m.conversation ||
      m.extendedTextMessage?.text ||
      m.imageMessage?.caption ||
      m.videoMessage?.caption ||
      m.documentMessage?.caption ||
      m.buttonsResponseMessage?.selectedDisplayText ||
      m.listResponseMessage?.title ||
      m.templateButtonReplyMessage?.selectedDisplayText ||
      m.interactiveResponseMessage?.body?.text ||
      ''
  ).trim();
}

function mediaFromContent(m) {
  if (m.imageMessage) {
    return { type: 'image', mediaType: 'image', mime: m.imageMessage.mimetype || 'image/jpeg', fileName: 'wa-image.jpg', placeholder: '[Image]' };
  }
  if (m.stickerMessage) {
    return { type: 'sticker', mediaType: 'image', mime: m.stickerMessage.mimetype || 'image/webp', fileName: 'wa-sticker.webp', placeholder: '[Sticker]' };
  }
  if (m.videoMessage) {
    return { type: 'video', mediaType: 'video', mime: m.videoMessage.mimetype || 'video/mp4', fileName: 'wa-video.mp4', placeholder: '[Video]' };
  }
  if (m.audioMessage) {
    return {
      type: 'audio',
      mediaType: 'audio',
      mime: m.audioMessage.mimetype || 'audio/ogg',
      fileName: 'wa-audio.ogg',
      placeholder: m.audioMessage.ptt ? '[Voice message]' : '[Audio]',
    };
  }
  if (m.documentMessage) {
    const name = String(m.documentMessage.fileName || '').trim();
    return {
      type: 'document',
      mediaType: 'document',
      mime: m.documentMessage.mimetype || 'application/octet-stream',
      fileName: name || 'wa-document',
      placeholder: name ? `[Document: ${name}]` : '[Document]',
    };
  }
  return null;
}

async function downloadIncomingMedia(msg, media) {
  try {
    const { downloadMediaMessage } = await loadLib();
    const buffer = await downloadMediaMessage(msg, 'buffer', {});
    if (!buffer || !buffer.length) return null;
    const saved = await saveUpload(Buffer.from(buffer), media.fileName, media.mime);
    return { url: saved.url, media_type: saved.media_type || media.mediaType };
  } catch (e) {
    console.warn(`[wa-qr] media download fail (${media.type}): ${e.message}`);
    return null;
  }
}

async function handleIncomingMessage(msg) {
  const key = msg?.key || {};
  if (key.fromMe) return;
  const jid = inboundJid(key);
  if (!jid) return;

  const content = unwrapMessage(msg.message);
  if (!content || content.protocolMessage || content.senderKeyDistributionMessage || content.reactionMessage) {
    return;
  }

  const media = mediaFromContent(content);
  const caption = textFromContent(content);
  if (!media && !caption) return;

  const phone = jid.endsWith('@s.whatsapp.net')
    ? jid.split('@')[0].split(':')[0].replace(/\D/g, '')
    : '';
  const externalId = phone || jid;
  const pushName = String(msg.pushName || '').trim();

  const conversation = db.findOrCreateConversation({
    channel: CHANNEL,
    externalId,
    contactName: pushName || (phone ? `+${phone}` : 'WhatsApp contact'),
    connectionId: null,
  });

  // A reconnect can replay recent messages - store every id only once.
  if (key.id && db.findMessageByMetaId(key.id, conversation.id)) return;

  db.incrementUnread(conversation.id, false);
  db.reopenIfResolved(conversation.id);

  let body = caption;
  let type = 'text';
  let mediaType = null;
  let mediaUrl = null;

  if (media) {
    type = media.type;
    mediaType = media.mediaType;
    const saved = await downloadIncomingMedia(msg, media);
    if (saved) {
      mediaUrl = saved.url;
      mediaType = saved.media_type || mediaType;
    }
    if (!body) body = media.placeholder;
  }

  const record = db.addMessage({
    conversationId: conversation.id,
    direction: 'inbound',
    body,
    type,
    metaId: key.id || null,
    mediaType,
    mediaUrl,
    sender: 'customer',
  });

  const full = db.getConversation(conversation.id);
  broadcast('message', { conversation: full, message: record });
  console.log(`[wa-qr] <- ${pushName || externalId}: ${media ? `[${type}]` : body.slice(0, 80)}`);
}

function onMessagesUpsert(update) {
  const { messages, type } = update || {};
  if (type !== 'notify' || !Array.isArray(messages)) return;
  for (const message of messages) {
    handleIncomingMessage(message).catch((e) =>
      console.warn(`[wa-qr] inbound fail: ${e.message}`)
    );
  }
}

// ------------------------------------------------------------- outbound replies
// Used by the inbox reply endpoint (send.js) for whatsapp_qr conversations.

async function loadAttachmentBuffer(url) {
  const value = String(url || '');
  if (value.startsWith('/uploads/')) {
    const file = path.join(config.uploadDir, path.basename(value));
    return {
      buffer: fs.readFileSync(file),
      mime: MIME_BY_EXT[path.extname(file).toLowerCase()] || 'application/octet-stream',
      name: path.basename(file),
    };
  }
  if (/^https?:\/\//i.test(value)) {
    const res = await fetch(value, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`Attachment download failed (${res.status})`);
    return {
      buffer: Buffer.from(await res.arrayBuffer()),
      mime: (res.headers.get('content-type') || '').split(';')[0].trim() || 'application/octet-stream',
      name: path.basename(new URL(value).pathname) || 'file',
    };
  }
  return null;
}

async function attachmentContent(attachment, caption) {
  const loaded = await loadAttachmentBuffer(attachment?.url);
  if (!loaded) return null;
  const { buffer, mime, name } = loaded;

  const kind = String(attachment.type || '').toLowerCase();
  if (kind === 'image') return { image: buffer, mimetype: mime, caption: caption || undefined };
  if (kind === 'video') return { video: buffer, mimetype: mime, caption: caption || undefined };
  if (kind === 'audio') return { audio: buffer, mimetype: mime, ptt: false };
  return { document: buffer, mimetype: mime, fileName: name, caption: caption || undefined };
}

async function sendText(to, text, attachment) {
  if (state.phase !== 'open' || !sock) {
    return {
      ok: false,
      error: 'WhatsApp QR is not connected. Open "WhatsApp QR / Bulk" and scan the QR.',
    };
  }

  const raw = String(to || '').trim();
  if (!raw) return { ok: false, error: 'Missing WhatsApp contact id' };

  let jid = raw;
  if (!jid.includes('@')) {
    const digits = normalizeNumber(jid);
    if (!digits) return { ok: false, error: 'Invalid WhatsApp number' };
    jid = `${digits}@s.whatsapp.net`;
  }

  try {
    if (jid.endsWith('@s.whatsapp.net')) {
      const number = jid.split('@')[0];
      const found = await sock.onWhatsApp(number);
      const match = Array.isArray(found) ? found.find((entry) => entry && entry.exists) : null;
      if (!match) return { ok: false, error: 'This number is not on WhatsApp' };
      if (match.jid) jid = match.jid;
    }

    const content = attachment?.url
      ? await attachmentContent(attachment, text)
      : { text: text || '' };
    if (!content) return { ok: false, error: 'Could not read the attachment' };
    if (!content.text && !attachment?.url) return { ok: false, error: 'Message is empty' };

    const sent = await sock.sendMessage(jid, content);
    return { ok: true, data: { message_id: sent?.key?.id || null } };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

function autoStart() {
  if (!hasSession()) return;
  connect().catch((e) => console.warn(`[wa-qr] auto-connect failed: ${e.message}`));
}

function jitter(ms) {
  return Math.round(ms * (0.75 + Math.random() * 0.5));
}

// A contacts line can carry a display name in front of the number, which is the
// format the .vcf import writes ("Ali Khan +92 300 1234567"). Return both.
function splitNameAndNumber(value, defaultCountryCode) {
  const text = String(value || '').trim();
  const number = normalizeNumber(text, defaultCountryCode);
  if (!number) return { number: null, name: '' };

  const chunks = text.match(/\+?\d[\d\s().-]{5,}\d/g) || [];
  let name = text;
  if (chunks.length) {
    const last = chunks[chunks.length - 1];
    const at = text.lastIndexOf(last);
    if (at >= 0) name = `${text.slice(0, at)} ${text.slice(at + last.length)}`;
  }
  name = name
    .replace(/[@/\\|:=*#~+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[-–—\s]+|[-–—\s]+$/g, '')
    .trim();
  return { number, name };
}

// `{name}` / `{naam}` in the message is replaced per contact with the name from
// the contacts list. With no saved name the token disappears and the spacing
// before punctuation is cleaned up.
function personalize(text, name) {
  let out = String(text || '');
  for (const token of [/\{\{name\}\}/gi, /\{\{naam\}\}/gi, /\{name\}/gi, /\{naam\}/gi]) {
    out = out.replace(token, name || '');
  }
  return out
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.!?;:])/g, '$1')
    .trim();
}

function jobSummary(job) {
  return {
    id: job.id,
    status: job.status,
    total: job.total,
    sent: job.sent,
    failed: job.failed,
    pending: job.pending,
    message_preview: job.message_preview,
    media_type: job.media_type || null,
    media_url: job.media_url || null,
    delay_ms: job.delay_ms,
    created_at: job.created_at,
    started_at: job.started_at,
    finished_at: job.finished_at,
  };
}

function pruneJobs() {
  const done = [...jobs.values()]
    .filter((job) => job.status !== 'running')
    .sort((a, b) => b.created_at - a.created_at);
  for (const job of done.slice(20)) jobs.delete(job.id);
  for (const [id, job] of jobs) {
    if (job.status !== 'running' && nowSec() - job.finished_at > 3600) jobs.delete(id);
  }
}

// The file extension/content-type can lie (or a remote URL can return an HTML
// error page). Check the usual image signatures before queueing 500 sends.
function looksLikeImage(buffer, mime) {
  if (!buffer || buffer.length < 12) return false;
  if (mime === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mime === 'image/webp') {
    return buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  }
  return false;
}

// The bulk form uploads the image first (/api/upload), then passes its URL.
// Only uploaded files or remote http(s) URLs are accepted, and the buffer is
// validated to be a real image before the job starts.
async function loadBulkImage(url, mediaType) {
  const value = String(url || '').trim();
  if (!value) return null;
  const kind = String(mediaType || '').toLowerCase();
  if (kind && kind !== 'image') {
    const err = new Error('Only images can be attached to a bulk send');
    err.status = 400;
    throw err;
  }
  if (!value.startsWith('/uploads/') && !/^https?:\/\//i.test(value)) {
    const err = new Error('Image must be an uploaded file');
    err.status = 400;
    throw err;
  }

  let loaded;
  try {
    loaded = await loadAttachmentBuffer(value);
  } catch (e) {
    const err = new Error(`Could not read the image: ${e.message}`);
    err.status = 400;
    throw err;
  }
  if (!loaded) {
    const err = new Error('Could not read the image');
    err.status = 400;
    throw err;
  }

  const mime = String(loaded.mime || '').toLowerCase();
  if (!BULK_IMAGE_MIMES.includes(mime)) {
    const err = new Error('Use a JPG, PNG or WEBP image');
    err.status = 400;
    throw err;
  }
  if (!looksLikeImage(loaded.buffer, mime)) {
    const err = new Error('That file is not a valid JPG, PNG or WEBP image');
    err.status = 400;
    throw err;
  }
  return {
    buffer: loaded.buffer,
    mimetype: mime === 'image/jpg' ? 'image/jpeg' : mime,
    url: value,
  };
}

async function startBulk({ numbers, message, defaultCountryCode, delaySeconds, mediaUrl, mediaType } = {}) {
  if (state.phase !== 'open' || !sock) {
    const error = 'WhatsApp is not connected. Scan the QR first.';
    const err = new Error(error);
    err.status = 409;
    throw err;
  }
  const running = [...jobs.values()].find((job) => job.status === 'running');
  if (running) {
    const err = new Error('A bulk send is already running. Wait for it to finish or cancel it.');
    err.status = 409;
    throw err;
  }

  const text = String(message || '').trim();
  const hasImage = Boolean(String(mediaUrl || '').trim());
  if (!text && !hasImage) {
    const err = new Error('Message or image is required');
    err.status = 400;
    throw err;
  }
  const maxChars = hasImage ? MAX_CAPTION_CHARS : MAX_MESSAGE_CHARS;
  if (text.length > maxChars) {
    const err = new Error(
      hasImage
        ? `Caption is too long for an image (max ${MAX_CAPTION_CHARS} characters)`
        : `Message is too long (max ${MAX_MESSAGE_CHARS} characters)`
    );
    err.status = 400;
    throw err;
  }

  const raws = rawNumberList(numbers);
  if (!raws.length) {
    const err = new Error('Add at least one contact number');
    err.status = 400;
    throw err;
  }
  if (raws.length > MAX_CONTACTS) {
    const err = new Error(`Too many contacts (max ${MAX_CONTACTS} per send)`);
    err.status = 400;
    throw err;
  }

  // Read the image once; the same buffer is attached to every message (only
  // the caption is personalised per contact).
  const image = hasImage ? await loadBulkImage(mediaUrl, mediaType) : null;

  const delayMs = Math.min(
    MAX_DELAY_MS,
    Math.max(MIN_DELAY_MS, Math.round((Number(delaySeconds) || DEFAULT_DELAY_MS / 1000) * 1000))
  );

  const seen = new Set();
  const results = [];
  for (const raw of raws) {
    const { number, name } = splitNameAndNumber(raw, defaultCountryCode);
    if (!number) {
      results.push({
        number: raw.slice(0, 40),
        name: '',
        status: 'invalid',
        error: 'Invalid number. Include the country code, e.g. +92 300 1234567.',
        message_id: null,
      });
      continue;
    }
    if (seen.has(number)) continue;
    seen.add(number);
    results.push({ number, name, status: 'pending', error: null, message_id: null });
  }

  if (!results.some((item) => item.status === 'pending')) {
    const err = new Error('No valid contact numbers found');
    err.status = 400;
    throw err;
  }

  pruneJobs();
  const invalid = results.filter((item) => item.status === 'invalid').length;
  const job = {
    id: `wa-${Date.now().toString(36)}-${(jobSeq += 1)}`,
    status: 'running',
    total: results.length,
    sent: 0,
    failed: invalid,
    pending: results.length - invalid,
    results,
    message_preview: text.slice(0, 140),
    media_type: image ? 'image' : null,
    media_url: image ? image.url : null,
    delay_ms: delayMs,
    created_at: nowSec(),
    started_at: nowSec(),
    finished_at: null,
    cancel_requested: false,
  };
  jobs.set(job.id, job);
  emitStatus();

  (async () => {
    for (const item of job.results) {
      if (job.cancel_requested) break;
      if (item.status !== 'pending') continue;

      if (state.phase !== 'open' || !sock) {
        item.status = 'failed';
        item.error = 'WhatsApp disconnected during the send';
        job.failed += 1;
        job.pending -= 1;
        continue;
      }

      try {
        const found = await sock.onWhatsApp(item.number);
        const match = Array.isArray(found) ? found.find((entry) => entry && entry.exists) : null;
        if (!match) throw new Error('This number is not on WhatsApp');
        const jid = match.jid || `${item.number}@s.whatsapp.net`;
        let caption = personalize(text, item.name);
        if (image && caption.length > MAX_CAPTION_CHARS) {
          caption = caption.slice(0, MAX_CAPTION_CHARS).trimEnd();
        }
        const content = image
          ? {
              image: image.buffer,
              mimetype: image.mimetype,
              ...(caption ? { caption } : {}),
            }
          : { text: caption };
        const sent = await sock.sendMessage(jid, content);
        item.status = 'sent';
        item.message_id = sent?.key?.id || null;
        job.sent += 1;
      } catch (e) {
        item.status = 'failed';
        item.error = String(e?.message || e).slice(0, 300);
        job.failed += 1;
      }
      job.pending -= 1;

      if (!job.cancel_requested) {
        await waitWithCancel(job, jitter(job.delay_ms));
      }
    }

    job.status = job.cancel_requested ? 'cancelled' : 'done';
    job.finished_at = nowSec();
    emitStatus();
  })().catch((e) => {
    job.status = 'failed';
    job.last_error = String(e?.message || e);
    job.finished_at = nowSec();
    emitStatus();
  });

  return jobSummary(job);
}

function getJob(id) {
  const job = jobs.get(String(id));
  if (!job) return null;
  return { ...jobSummary(job), results: job.results };
}

function listJobs() {
  return [...jobs.values()]
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, 10)
    .map(jobSummary);
}

function cancelJob(id) {
  const job = jobs.get(String(id));
  if (!job) return null;
  if (job.status === 'running') {
    job.cancel_requested = true;
    job.status = 'cancelling';
  }
  return jobSummary(job);
}

module.exports = {
  connect,
  logout,
  getStatus,
  startBulk,
  getJob,
  listJobs,
  cancelJob,
  normalizeNumber,
  splitNameAndNumber,
  personalize,
  sendText,
  loadBulkImage,
  CHANNEL,
  hasSession,
  MIN_DELAY_MS,
  MAX_DELAY_MS,
  DEFAULT_DELAY_MS,
  MAX_CONTACTS,
  MAX_MESSAGE_CHARS,
  MAX_CAPTION_CHARS,
};
