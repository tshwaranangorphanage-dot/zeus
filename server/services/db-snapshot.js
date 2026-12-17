// Render's filesystem is ephemeral — the SQLite DB is reset on every deploy.
// This used to lose chats and, especially, the attribution of which agent
// replied. This module keeps a consistent snapshot of the DB in Cloudflare R2
// and restores it at boot, so agent IDs and chats survive deploys.
//
// R2 is already configured for uploads (R2_ENDPOINT, R2_ACCESS_KEY_ID,
// R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME). The same bucket is used.
//
// Env knobs:
//   DB_SNAPSHOT=false            -> completely disabled
//   DB_SNAPSHOT_MS=10000         -> check interval (upload only when the DB changed)
//   DB_SNAPSHOT_KEY=db/zeus.db
//   DB_RESTORE_FROM_R2=false     -> disable restore at boot
//   DB_RESTORE_ALWAYS=true       -> overwrite even when a local DB exists

const fs = require('node:fs');
const path = require('node:path');
const { GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');
const config = require('../config');
const { isR2Configured, getR2Client } = require('../lib/r2');

const KEY = (process.env.DB_SNAPSHOT_KEY || 'db/zeus.db').trim();
// On the Render free tier, VACUUM INTO + R2 upload is expensive. Check every
// 30s instead of 10s, with at least a 30s gap between snapshots - this keeps
// the server from repeatedly blocking during live chats.
const INTERVAL_MS = Math.max(3000, parseInt(process.env.DB_SNAPSHOT_MS || '30000', 10) || 30000);
const DEBOUNCE_MS = Math.max(1000, parseInt(process.env.DB_SNAPSHOT_DEBOUNCE_MS || '10000', 10) || 10000);
const MIN_GAP_MS = Math.max(0, parseInt(process.env.DB_SNAPSHOT_MIN_GAP_MS || '30000', 10) || 30000);
const SQLITE_MAGIC = 'SQLite format 3\u0000';

const status = {
  key: KEY,
  enabled: false,
  restored_at_startup: false,
  last_ok_at: null,
  last_bytes: null,
  last_error: null,
  uploads: 0,
};

let dbModule = null;
let timer = null;
let pendingTimer = null;
let lastChanges = null;
let running = false;

function enabled() {
  return process.env.DB_SNAPSHOT !== 'false' && isR2Configured;
}

function dbPath() {
  return config.dbFile;
}

function totalChanges() {
  if (!dbModule) return null;
  try {
    const row = dbModule.db.prepare('SELECT total_changes() AS n').get();
    return Number(row.n);
  } catch {
    return null;
  }
}

function looksLikeSqlite(buf) {
  return buf.length > 100 && buf.subarray(0, 16).toString('latin1') === SQLITE_MAGIC;
}

// Runs at boot (BEFORE db.js is required): if there is no local DB, it
// downloads the latest snapshot from R2 and puts it in place.
async function restoreDbIfMissing() {
  if (process.env.DB_RESTORE_FROM_R2 === 'false') {
    return { restored: false, reason: 'DB_RESTORE_FROM_R2=false' };
  }
  if (!isR2Configured) {
    return { restored: false, reason: 'R2 not configured' };
  }

  const dest = dbPath();
  const force = process.env.DB_RESTORE_ALWAYS === 'true';
  if (!force && fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    return { restored: false, reason: 'local DB already exists' };
  }

  const s3 = getR2Client();
  const bucket = process.env.R2_BUCKET_NAME;
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: KEY }));
    const chunks = [];
    for await (const chunk of res.Body) chunks.push(Buffer.from(chunk));
    const buf = Buffer.concat(chunks);
    if (!looksLikeSqlite(buf)) {
      return { restored: false, reason: 'R2 object is not a valid SQLite DB' };
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    // Old WAL/SHM files do not match the restored DB — remove them.
    for (const suffix of ['-wal', '-shm']) {
      try {
        fs.unlinkSync(dest + suffix);
      } catch {}
    }
    status.restored_at_startup = true;
    return { restored: true, bytes: buf.length };
  } catch (e) {
    const missing = e && (e.name === 'NoSuchKey' || e.Code === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404);
    return { restored: false, reason: missing ? 'no snapshot in R2 yet' : e.message || String(e) };
  }
}

async function snapshotNow(reason = 'manual') {
  if (!enabled() || !dbModule || running) return { ok: false, reason: 'disabled or busy' };
  // Rate-limit debounced snapshots: skip if a snapshot was taken within the
  // last 30s - the interval check will upload it later.
  if (reason === 'debounced' && status.last_ok_at && Date.now() - status.last_ok_at < MIN_GAP_MS) {
    return { ok: true, skipped: true, reason: 'min gap' };
  }
  running = true;
  const tmpDir = path.join(config.backupDir, 'r2-snapshot');
  const tmp = path.join(tmpDir, `snap-${process.pid}-${Date.now()}.db`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    // VACUUM INTO gives a consistent snapshot even in WAL mode.
    const escaped = tmp.replace(/'/g, "''");
    dbModule.db.exec(`VACUUM INTO '${escaped}'`);
    const buf = fs.readFileSync(tmp);
    const s3 = getR2Client();
    await s3.send(
      new PutObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: KEY,
        Body: buf,
        ContentType: 'application/x-sqlite3',
      })
    );
    lastChanges = totalChanges();
    status.last_ok_at = Date.now();
    status.last_bytes = buf.length;
    status.last_error = null;
    status.uploads += 1;
    return { ok: true, bytes: buf.length, reason };
  } catch (e) {
    status.last_error = e.message || String(e);
    console.warn(`[snapshot] upload fail (${reason}): ${status.last_error}`);
    return { ok: false, error: status.last_error, reason };
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    running = false;
  }
}

// Debounced snapshot right after a reply/inbound message — so agent
// attribution and the new message reach R2 before a deploy.
function requestSnapshot() {
  if (!enabled() || !dbModule) return;
  if (pendingTimer) return;
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    snapshotNow('debounced').catch(() => {});
  }, DEBOUNCE_MS);
  if (pendingTimer.unref) pendingTimer.unref();
}

function startAutoSnapshot(mod) {
  dbModule = mod;
  status.enabled = enabled();
  if (!enabled()) {
    console.warn('[snapshot] R2 not configured or DB_SNAPSHOT=false - DB snapshots disabled');
    return;
  }
  lastChanges = totalChanges();
  // First snapshot immediately — so the seed (owner/admin) is saved to R2 too.
  snapshotNow('startup').catch(() => {});

  timer = setInterval(() => {
    const changes = totalChanges();
    if (changes === null) return;
    if (changes !== lastChanges) snapshotNow('interval').catch(() => {});
  }, INTERVAL_MS);
  if (timer.unref) timer.unref();

  const flush = () => {
    snapshotNow('shutdown')
      .catch(() => {})
      .finally(() => process.exit(0));
  };
  process.on('SIGTERM', flush);
  process.on('SIGINT', flush);

  console.log(`[snapshot] DB auto-snapshot ON -> r2://${process.env.R2_BUCKET_NAME}/${KEY} (check every ${INTERVAL_MS}ms)`);
}

function getStatus() {
  return {
    ...status,
    enabled: enabled(),
    interval_ms: INTERVAL_MS,
    pending_changes: lastChanges === null || totalChanges() === null ? null : totalChanges() !== lastChanges,
  };
}

module.exports = {
  restoreDbIfMissing,
  startAutoSnapshot,
  requestSnapshot,
  snapshotNow,
  getStatus,
  isEnabled: enabled,
};
