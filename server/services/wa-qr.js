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
const db = require('../db');
const dbSnapshot = require('./db-snapshot');
const { encrypt, decrypt } = require('./crypto');
const { broadcast } = require('../realtime');

const logger = pino({ level: process.env.WA_QR_LOG_LEVEL || 'silent' });

const MAX_CONTACTS = 500;
const MIN_DELAY_MS = 3000;
const MAX_DELAY_MS = 60000;
const DEFAULT_DELAY_MS = 7000;
const MAX_MESSAGE_CHARS = 4096;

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

function startBulk({ numbers, message, defaultCountryCode, delaySeconds } = {}) {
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
  if (!text) {
    const err = new Error('Message is required');
    err.status = 400;
    throw err;
  }
  if (text.length > MAX_MESSAGE_CHARS) {
    const err = new Error(`Message is too long (max ${MAX_MESSAGE_CHARS} characters)`);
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
        const sent = await sock.sendMessage(jid, { text: personalize(text, item.name) });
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
  hasSession,
  MIN_DELAY_MS,
  MAX_DELAY_MS,
  DEFAULT_DELAY_MS,
  MAX_CONTACTS,
  MAX_MESSAGE_CHARS,
};
