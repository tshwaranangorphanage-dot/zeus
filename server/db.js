const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const config = require('./config');
const { encrypt, decrypt, mask } = require('./services/crypto');
const dbSnapshot = require('./services/db-snapshot');

// Schedule an R2 snapshot (debounced) right after every message write, so
// agent attribution and the new message are persisted before a deploy.
function touchSnapshot() {
  try {
    dbSnapshot.requestSnapshot();
  } catch {}
}

fs.mkdirSync(path.dirname(config.dbFile), { recursive: true });
const db = new DatabaseSync(config.dbFile);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  external_id TEXT NOT NULL,
  contact_name TEXT NOT NULL DEFAULT 'Unknown',
  status TEXT NOT NULL DEFAULT 'open',
  assigned_agent_id INTEGER REFERENCES agents(id),
  unread INTEGER NOT NULL DEFAULT 0,
  last_message_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_conv_channel ON conversations(channel);
CREATE INDEX IF NOT EXISTS idx_conv_status ON conversations(status);
CREATE INDEX IF NOT EXISTS idx_conv_last_msg ON conversations(last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_conv_agent ON conversations(assigned_agent_id);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'text',
  meta_id TEXT,
  agent_id INTEGER REFERENCES agents(id),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_msg_latest ON messages(conversation_id, id DESC);

CREATE TABLE IF NOT EXISTS connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  name TEXT NOT NULL,
  app_id TEXT,
  app_secret_enc TEXT,
  account_id TEXT,
  token_enc TEXT,
  verify_token_enc TEXT,
  api_host TEXT NOT NULL DEFAULT 'facebook',
  extra TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_conn_channel ON connections(channel, enabled);

CREATE TABLE IF NOT EXISTS scripts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_by INTEGER REFERENCES agents(id),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_scripts_created ON scripts(created_at DESC);

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- WhatsApp Web (QR login) session keys for the owner's bulk sender. Keeping
-- them in SQLite means the existing R2 snapshot restores the linked session
-- after a deploy, so the QR does not have to be scanned again.
CREATE TABLE IF NOT EXISTS wa_qr_auth (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- AI Knowledge Base. FAQs are the ONLY source of approved business answers
-- for the AI receptionist. Everything is stored in SQLite so admin edits are
-- live immediately - no redeploy or code change is needed.
CREATE TABLE IF NOT EXISTS faq_categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS faqs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id INTEGER REFERENCES faq_categories(id) ON DELETE SET NULL,
  question TEXT NOT NULL,
  question_norm TEXT NOT NULL DEFAULT '',
  answer TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES agents(id) ON DELETE SET NULL,
  updated_by INTEGER REFERENCES agents(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_faqs_category ON faqs(category_id);
CREATE INDEX IF NOT EXISTS idx_faqs_enabled ON faqs(enabled);
CREATE INDEX IF NOT EXISTS idx_faqs_updated ON faqs(updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_faqs_question_norm ON faqs(question_norm);

-- Questions the AI could not match to an approved FAQ. These are also moved
-- to the human support queue (conversation status = pending).
CREATE TABLE IF NOT EXISTS faq_misses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
  channel TEXT,
  question TEXT NOT NULL,
  customer_name TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  faq_id INTEGER REFERENCES faqs(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  resolved_at INTEGER,
  resolved_by INTEGER REFERENCES agents(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_faq_misses_status ON faq_misses(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_faq_misses_conv ON faq_misses(conversation_id);

-- Q&A suggestions mined from old human chats. Nothing here is used by the AI
-- until the owner reviews and approves it. This keeps an outdated price or a
-- customer's personal detail from silently becoming an approved answer.
CREATE TABLE IF NOT EXISTS faq_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question TEXT NOT NULL,
  question_norm TEXT NOT NULL,
  answer TEXT NOT NULL,
  answer_norm TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '',
  sample_count INTEGER NOT NULL DEFAULT 1,
  channel TEXT,
  has_pii INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  faq_id INTEGER REFERENCES faqs(id) ON DELETE SET NULL,
  reviewed_by INTEGER REFERENCES agents(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  reviewed_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_faq_candidates_key ON faq_candidates(question_norm, answer_norm);
CREATE INDEX IF NOT EXISTS idx_faq_candidates_status ON faq_candidates(status, created_at DESC);
`);

// -------------------------------------------------- additive migrations
const agentCols = db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name);
if (!agentCols.includes('role')) {
  db.exec(`ALTER TABLE agents ADD COLUMN role TEXT NOT NULL DEFAULT 'agent'`);
}
if (!agentCols.includes('photo')) {
  db.exec(`ALTER TABLE agents ADD COLUMN photo TEXT`);
}
const convCols = db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
if (!convCols.includes('note')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN note TEXT`);
}
if (!convCols.includes('photo')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN photo TEXT`);
}
const msgCols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
if (!msgCols.includes('media_type')) {
  db.exec(`ALTER TABLE messages ADD COLUMN media_type TEXT`);
}
if (!msgCols.includes('media_url')) {
  db.exec(`ALTER TABLE messages ADD COLUMN media_url TEXT`);
}
if (!msgCols.includes('sender')) {
  db.exec(`ALTER TABLE messages ADD COLUMN sender TEXT DEFAULT 'customer'`);
}
if (!msgCols.includes('reply_to_id')) {
  db.exec(`ALTER TABLE messages ADD COLUMN reply_to_id INTEGER`);
}
// "Edit" feature: Meta cannot change an already-sent message, so the
// corrected text becomes a new message and the old one is marked here
// (shown as "(edited)" in the UI).
if (!msgCols.includes('edited_at')) {
  db.exec(`ALTER TABLE messages ADD COLUMN edited_at INTEGER`);
}
if (!msgCols.includes('superseded_by')) {
  db.exec(`ALTER TABLE messages ADD COLUMN superseded_by INTEGER`);
}
if (!convCols.includes('connection_id')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN connection_id INTEGER REFERENCES connections(id)`);
}
// Assignment highlight: when an admin assigns a chat to an agent, the flag
// becomes 1; when the assigned agent opens that chat themselves, it becomes 0
// (until then it stays red in the list).
if (!convCols.includes('assign_pending')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN assign_pending INTEGER NOT NULL DEFAULT 0`);
}
if (!convCols.includes('blocked')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0`);
}
if (!msgCols.includes('deleted_at')) {
  db.exec(`ALTER TABLE messages ADD COLUMN deleted_at INTEGER`);
}
if (!msgCols.includes('deleted_by')) {
  db.exec(`ALTER TABLE messages ADD COLUMN deleted_by INTEGER`);
}
if (!msgCols.includes('deleted_by_name')) {
  db.exec(`ALTER TABLE messages ADD COLUMN deleted_by_name TEXT`);
}
if (!msgCols.includes('deleted_body')) {
  db.exec(`ALTER TABLE messages ADD COLUMN deleted_body TEXT`);
}
if (!msgCols.includes('deleted_media_type')) {
  db.exec(`ALTER TABLE messages ADD COLUMN deleted_media_type TEXT`);
}
if (!msgCols.includes('deleted_media_url')) {
  db.exec(`ALTER TABLE messages ADD COLUMN deleted_media_url TEXT`);
}
if (!convCols.includes('pinned_message_id')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN pinned_message_id INTEGER REFERENCES messages(id)`);
}
if (!convCols.includes('archived')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`);
}
if (!convCols.includes('pinned_at')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN pinned_at INTEGER`);
}
if (!convCols.includes('deleted_at')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN deleted_at INTEGER`);
}
if (!convCols.includes('deleted_by')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN deleted_by INTEGER`);
}
if (!convCols.includes('deleted_by_name')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN deleted_by_name TEXT`);
}
// Telegram customer identity. Telegram does not expose a phone number unless
// the user explicitly shares a contact, so these fields are best-effort.
if (!convCols.includes('telegram_user_id')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN telegram_user_id TEXT`);
}
if (!convCols.includes('telegram_username')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN telegram_username TEXT`);
}
if (!convCols.includes('telegram_phone')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN telegram_phone TEXT`);
}
if (!convCols.includes('telegram_photo_checked')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN telegram_photo_checked INTEGER NOT NULL DEFAULT 0`);
}
// Click-to-message ad attribution. Meta sends referral data on the first
// message (Messenger/Instagram) or on the CTWA message (WhatsApp). We keep
// the first useful value so later messages in the same thread do not
// overwrite the source of the conversation.
const adColumns = {
  ad_id: 'TEXT',
  ad_ref: 'TEXT',
  ad_source: 'TEXT',
  ad_campaign: 'TEXT',
  ad_title: 'TEXT',
  ad_content: 'TEXT',
  ad_raw: 'TEXT',
};
for (const [column, type] of Object.entries(adColumns)) {
  if (!convCols.includes(column)) {
    db.exec(`ALTER TABLE conversations ADD COLUMN ${column} ${type}`);
  }
}

// Existing FAQ rows (if the table was created before question_norm) get the
// normalized key filled in once so duplicate detection keeps working.
const faqCols = db.prepare('PRAGMA table_info(faqs)').all().map((c) => c.name);
if (faqCols.length && !faqCols.includes('question_norm')) {
  db.exec(`ALTER TABLE faqs ADD COLUMN question_norm TEXT NOT NULL DEFAULT ''`);
}
if (faqCols.length) {
  const missing = db.prepare("SELECT id, question FROM faqs WHERE question_norm IS NULL OR question_norm = ''").all();
  const fill = db.prepare('UPDATE faqs SET question_norm = ? WHERE id = ?');
  for (const row of missing) fill.run(normalizeFaqQuestion(row.question), row.id);
}

// The original schema had UNIQUE(channel, external_id), which meant one person
// could not have a chat with two accounts on the same channel (for example the
// same Telegram user talking to two different bots - the second webhook insert
// hit the old constraint and the chat was silently dropped). Rebuild the table
// once without that constraint; uniqueness is now per connection.
const convTableSql = db
  .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'conversations'")
  .get();
if (convTableSql && /UNIQUE\s*\(\s*channel\s*,\s*external_id\s*\)/i.test(convTableSql.sql)) {
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    db.exec(`
      CREATE TABLE conversations_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        external_id TEXT NOT NULL,
        contact_name TEXT NOT NULL DEFAULT 'Unknown',
        status TEXT NOT NULL DEFAULT 'open',
        assigned_agent_id INTEGER REFERENCES agents(id),
        unread INTEGER NOT NULL DEFAULT 0,
        last_message_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        photo TEXT,
        connection_id INTEGER REFERENCES connections(id),
        assign_pending INTEGER NOT NULL DEFAULT 0,
        blocked INTEGER NOT NULL DEFAULT 0,
        pinned_message_id INTEGER REFERENCES messages(id),
        archived INTEGER NOT NULL DEFAULT 0,
        pinned_at INTEGER,
        deleted_at INTEGER,
        deleted_by INTEGER,
        deleted_by_name TEXT,
        telegram_user_id TEXT,
        telegram_username TEXT,
        telegram_phone TEXT,
        telegram_photo_checked INTEGER NOT NULL DEFAULT 0,
        ad_id TEXT,
        ad_ref TEXT,
        ad_source TEXT,
        ad_campaign TEXT,
        ad_title TEXT,
        ad_content TEXT,
        ad_raw TEXT
      )
    `);
    db.exec(`
      INSERT INTO conversations_new (
        id, channel, external_id, contact_name, status, assigned_agent_id, unread,
        last_message_at, created_at, note, photo, connection_id, assign_pending, blocked,
        pinned_message_id, archived, pinned_at, deleted_at, deleted_by, deleted_by_name,
        telegram_user_id, telegram_username, telegram_phone, telegram_photo_checked,
        ad_id, ad_ref, ad_source, ad_campaign, ad_title, ad_content, ad_raw
      )
      SELECT
        id, channel, external_id, contact_name, status, assigned_agent_id, unread,
        last_message_at, created_at, note, photo, connection_id, assign_pending, blocked,
        pinned_message_id, archived, pinned_at, deleted_at, deleted_by, deleted_by_name,
        telegram_user_id, telegram_username, telegram_phone, telegram_photo_checked,
        ad_id, ad_ref, ad_source, ad_campaign, ad_title, ad_content, ad_raw
      FROM conversations
    `);
    db.exec('DROP TABLE conversations');
    db.exec('ALTER TABLE conversations_new RENAME TO conversations');
    db.exec('COMMIT');
    console.log('[db] conversations table rebuilt: uniqueness is now per connection');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    console.error('[db] conversations table rebuild failed:', e.message);
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
// The 4 listing indexes are dropped with the old table during the rebuild, so
// they are (re)created here; the two identity indexes replace the old UNIQUE.
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_conv_channel ON conversations(channel);
  CREATE INDEX IF NOT EXISTS idx_conv_status ON conversations(status);
  CREATE INDEX IF NOT EXISTS idx_conv_last_msg ON conversations(last_message_at DESC);
  CREATE INDEX IF NOT EXISTS idx_conv_agent ON conversations(assigned_agent_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_conv_identity
    ON conversations(channel, external_id, connection_id)
    WHERE connection_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_conv_identity_legacy
    ON conversations(channel, external_id)
    WHERE connection_id IS NULL;
`);

db.prepare(`UPDATE agents SET role = 'admin' WHERE email = ? AND role != 'owner'`).run(config.adminEmail);

// With emoji/sticker messages, Meta sometimes sends a profile picture CDN URL
// in attachments. It used to be mistakenly saved into media_url, producing a
// long "📄 https://scontent...stp=cp0_dst-jpg..." in chat. Clean up such old
// rows (it was not a media URL, so the message text remains).
try {
  const cleaned = db
    .prepare(
      `UPDATE messages
          SET media_url = NULL, media_type = NULL
        WHERE media_url LIKE '%stp=cp0_dst-jpg%'
           OR media_url LIKE '%platform-lookaside.fbsbx.com%'
           OR media_type IN ('fallback', 'share', 'template', 'story_mention')`
    )
    .run();
  if (cleaned.changes) {
    console.log(`[db] cleaned ${cleaned.changes} old emoji/profile-pic media rows`);
  }
} catch (e) {
  console.warn('[db] media cleanup skip:', e.message);
}

// Old Instagram connections that have a Facebook Login token (EAA...) but
// api_host set to 'instagram' - move them to graph.facebook.com.
try {
  const igRows = db
    .prepare("SELECT id, token_enc FROM connections WHERE channel = 'instagram' AND api_host = 'instagram'")
    .all();
  for (const row of igRows) {
    const token = decrypt(row.token_enc);
    if (token && !token.startsWith('IGAA')) {
      db.prepare("UPDATE connections SET api_host = 'facebook' WHERE id = ?").run(row.id);
      console.log(`[db] moved Instagram connection ${row.id} to the facebook host`);
    }
  }
} catch (e) {
  console.warn(`[db] instagram api_host migration fail: ${e.message}`);
}

const now = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------- agents
// Admin account (below the owner). Email/password stay in sync with config
// (env), so changing ADMIN_EMAIL / ADMIN_PASSWORD also affects an existing DB.
// We only touch the seeded admin — other admins created by the owner are left
// as they are.
const LEGACY_ADMIN_EMAIL = 'admin@omnichannel.local';

function seedAdmin() {
  const target = findAgentByEmail(config.adminEmail) || findAgentByEmail(LEGACY_ADMIN_EMAIL);

  if (!target) {
    // No agents at all? Create a new admin. If the owner deleted the seeded
    // admin, do not bring it back to life.
    const any = db.prepare('SELECT id FROM agents LIMIT 1').get();
    if (any) return;
    db.prepare("INSERT INTO agents (email, name, role, password_hash) VALUES (?, ?, 'admin', ?)")
      .run(config.adminEmail, config.adminName, bcrypt.hashSync(config.adminPassword, 10));
    console.log(`[db] Seeded admin agent: ${config.adminEmail}`);
    return;
  }

  if (target.role === 'owner') return; // do not touch the owner account

  if (target.email !== config.adminEmail) {
    db.prepare('UPDATE agents SET email = ? WHERE id = ?').run(config.adminEmail, target.id);
    console.log(`[db] Admin email updated: ${config.adminEmail}`);
  }
  if (target.role !== 'admin') {
    db.prepare("UPDATE agents SET role = 'admin' WHERE id = ?").run(target.id);
  }
  const current = db.prepare('SELECT password_hash FROM agents WHERE id = ?').get(target.id);
  if (!current || !bcrypt.compareSync(config.adminPassword, current.password_hash)) {
    db.prepare('UPDATE agents SET password_hash = ? WHERE id = ?')
      .run(bcrypt.hashSync(config.adminPassword, 10), target.id);
    console.log('[db] Admin password synced from config');
  }
}

// The owner is a separate account. If an agent with OWNER_EMAIL already
// exists, promote them to owner; otherwise create a new one. We do not create
// a second owner if one already exists (to avoid duplicates when roles
// change) — but we keep its email/password in sync with config (env), so
// changing OWNER_EMAIL / OWNER_PASSWORD also affects an existing DB.
function seedOwner() {
  const existingOwner = db.prepare("SELECT id, email FROM agents WHERE role = 'owner' LIMIT 1").get();
  if (existingOwner) {
    const current = db.prepare('SELECT password_hash FROM agents WHERE id = ?').get(existingOwner.id);
    const emailTaken = findAgentByEmail(config.ownerEmail);
    const emailFree = !emailTaken || emailTaken.id === existingOwner.id;
    const passwordSame = current && bcrypt.compareSync(config.ownerPassword, current.password_hash);

    if (emailFree && existingOwner.email !== config.ownerEmail) {
      db.prepare('UPDATE agents SET email = ? WHERE id = ?').run(config.ownerEmail, existingOwner.id);
      console.log(`[db] Owner email updated: ${config.ownerEmail}`);
    }
    if (!passwordSame) {
      db.prepare('UPDATE agents SET password_hash = ? WHERE id = ?')
        .run(bcrypt.hashSync(config.ownerPassword, 10), existingOwner.id);
      console.log('[db] Owner password synced from config');
    }
    return;
  }

  const byEmail = findAgentByEmail(config.ownerEmail);
  if (byEmail) {
    db.prepare("UPDATE agents SET role = 'owner', password_hash = ? WHERE id = ?")
      .run(bcrypt.hashSync(config.ownerPassword, 10), byEmail.id);
    console.log(`[db] Promoted ${config.ownerEmail} to owner`);
    return;
  }

  const hash = bcrypt.hashSync(config.ownerPassword, 10);
  db.prepare("INSERT INTO agents (email, name, role, password_hash) VALUES (?, ?, 'owner', ?)")
    .run(config.ownerEmail, config.ownerName, hash);
  console.log(`[db] Seeded owner agent: ${config.ownerEmail}`);
}

function findAgentByEmail(email) {
  const normalized = String(email || '').toLowerCase().trim();
  return db.prepare('SELECT * FROM agents WHERE LOWER(email) = ?').get(normalized);
}

function findAgentById(id) {
  return db.prepare('SELECT id, email, name, role, photo, created_at FROM agents WHERE id = ?').get(id);
}

function listAgents() {
  return db.prepare('SELECT id, email, name, role, photo, created_at FROM agents ORDER BY name').all();
}

function setAgentPhoto(id, photo) {
  db.prepare('UPDATE agents SET photo = ? WHERE id = ?').run(photo && photo.trim() ? photo.trim() : null, id);
  return findAgentById(id);
}

function createAgent(name, email, password, role = 'agent') {
  const safeRole = role === 'admin' ? 'admin' : 'agent';
  const hash = bcrypt.hashSync(password, 10);
  const r = db.prepare('INSERT INTO agents (email, name, role, password_hash) VALUES (?, ?, ?, ?)')
    .run(email, name, safeRole, hash);
  return findAgentById(Number(r.lastInsertRowid));
}

// Only the owner can change roles (enforced in api.js).
function setAgentRole(id, role) {
  const safeRole = role === 'admin' ? 'admin' : 'agent';
  db.prepare('UPDATE agents SET role = ? WHERE id = ?').run(safeRole, id);
  return findAgentById(id);
}

function countOwners() {
  return db.prepare("SELECT count(*) AS n FROM agents WHERE role = 'owner'").get().n;
}

function deleteAgent(id) {
  db.prepare('UPDATE conversations SET assigned_agent_id = NULL WHERE assigned_agent_id = ?').run(id);
  db.prepare('UPDATE messages SET agent_id = NULL WHERE agent_id = ?').run(id);
  return db.prepare('DELETE FROM agents WHERE id = ?').run(id);
}

// ------------------------------------------------------- connections
// Connection = one live account for a channel (page / IG account / WA number).
// Tokens are stored encrypted; the UI only receives a masked copy.

const CONNECTION_FIELDS =
  'id, channel, name, app_id, account_id, api_host, extra, enabled, created_at, updated_at';

// For the UI: decrypt secrets and send masked versions (no token leaks).
function publicConnection(row) {
  if (!row) return null;
  const token = decrypt(row.token_enc);
  const appSecret = decrypt(row.app_secret_enc);
  const verifyToken = decrypt(row.verify_token_enc);
  let extra = {};
  try {
    extra = JSON.parse(row.extra || '{}');
  } catch {
    extra = {};
  }
  return {
    id: row.id,
    channel: row.channel,
    name: row.name,
    app_id: row.app_id || null,
    account_id: row.account_id || null,
    api_host: row.api_host,
    enabled: !!row.enabled,
    extra,
    created_at: row.created_at,
    updated_at: row.updated_at,
    has_token: !!token,
    token_masked: mask(token),
    has_app_secret: !!appSecret,
    app_secret_masked: mask(appSecret, { head: 4, tail: 2 }),
    has_verify_token: !!verifyToken,
    verify_token_masked: verifyToken || null, // the user creates this themselves; it is not a secret
    missing: ['token'].filter((k) => !token),
  };
}

// For use inside the server: the real (decrypted) values.
function resolvedConnection(row) {
  if (!row) return null;
  let extra = {};
  try {
    extra = JSON.parse(row.extra || '{}');
  } catch {
    extra = {};
  }
  return {
    id: row.id,
    channel: row.channel,
    name: row.name,
    appId: row.app_id || '',
    appSecret: decrypt(row.app_secret_enc) || '',
    accountId: row.account_id || '',
    token: decrypt(row.token_enc) || '',
    verifyToken: decrypt(row.verify_token_enc) || '',
    apiHost: row.api_host || 'facebook',
    enabled: !!row.enabled,
    extra,
  };
}

function countConversations() {
  return db.prepare('SELECT count(*) AS n FROM conversations').get().n;
}

function listConnections() {
  return db
    .prepare(`SELECT * FROM connections ORDER BY channel, created_at`)
    .all()
    .map(publicConnection);
}

function getConnection(id) {
  return resolvedConnection(db.prepare('SELECT * FROM connections WHERE id = ?').get(id));
}

function getConnectionRow(id) {
  return db.prepare('SELECT * FROM connections WHERE id = ?').get(id);
}

function createConnection(input) {
  const t = now();
  const r = db
    .prepare(
      `INSERT INTO connections
        (channel, name, app_id, app_secret_enc, account_id, token_enc, verify_token_enc, api_host, extra, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.channel,
      input.name,
      input.appId || null,
      encrypt(input.appSecret),
      input.accountId || null,
      encrypt(input.token),
      encrypt(input.verifyToken),
      input.apiHost || 'facebook',
      JSON.stringify(input.extra || {}),
      input.enabled === false ? 0 : 1,
      t,
      t
    );
  return getConnection(Number(r.lastInsertRowid));
}

// PATCH: only the submitted fields are updated. If a token is submitted it is
// replaced; otherwise the old encrypted value stays as is (the UI sends back
// a masked value).
function updateConnection(id, patch) {
  const current = getConnectionRow(id);
  if (!current) return null;

  const fields = [];
  const params = [];
  const put = (col, value) => {
    fields.push(`${col} = ?`);
    params.push(value);
  };

  if (patch.name !== undefined) put('name', patch.name);
  if (patch.appId !== undefined) put('app_id', patch.appId || null);
  if (patch.appSecret) put('app_secret_enc', encrypt(patch.appSecret));
  if (patch.accountId !== undefined) put('account_id', patch.accountId || null);
  if (patch.token) put('token_enc', encrypt(patch.token));
  if (patch.verifyToken !== undefined) {
    put('verify_token_enc', patch.verifyToken ? encrypt(patch.verifyToken) : null);
  }
  if (patch.apiHost !== undefined) put('api_host', patch.apiHost || 'facebook');
  if (patch.extra !== undefined) put('extra', JSON.stringify(patch.extra || {}));
  if (patch.enabled !== undefined) put('enabled', patch.enabled ? 1 : 0);

  fields.push('updated_at = ?');
  params.push(now());
  params.push(id);

  db.prepare(`UPDATE connections SET ${fields.join(', ')} WHERE id = ?`).run(...params);
  return getConnection(id);
}

function deleteConnection(id) {
  db.prepare('UPDATE conversations SET connection_id = NULL WHERE connection_id = ?').run(id);
  return db.prepare('DELETE FROM connections WHERE id = ?').run(id);
}

// The account for this channel whose webhook payload came from this
// conversation. First an exact account_id match, otherwise the first enabled
// connection for the channel.
function pickConnection(rows, channel) {
  if (!rows.length) return null;
  // When the same Instagram account is linked to both apps, prefer the
  // Instagram Login connection (IGAA / graph.instagram.com) because it does not
  // depend on a Facebook page/app. Newest wins if both are Instagram Login.
  if (channel === 'instagram') {
    rows.sort((a, b) => {
      const aLogin = a.api_host === 'instagram' ? 1 : 0;
      const bLogin = b.api_host === 'instagram' ? 1 : 0;
      return bLogin - aLogin || b.id - a.id;
    });
  } else {
    rows.sort((a, b) => a.id - b.id);
  }
  return resolvedConnection(rows[0]);
}

function findConnectionForChannel(channel, accountId) {
  if (accountId) {
    const byAccount = db
      .prepare('SELECT * FROM connections WHERE channel = ? AND account_id = ? AND enabled = 1')
      .all(String(accountId));
    const match = pickConnection(byAccount, channel);
    if (match) return match;
  }
  const first = db
    .prepare('SELECT * FROM connections WHERE channel = ? AND enabled = 1')
    .all(channel);
  return pickConnection(first, channel);
}

// webhook.js needs this list: every app secret to verify signatures, and
// every verify token to accept the GET handshake.
function listAllVerifyTokens() {
  const tokens = db
    .prepare('SELECT verify_token_enc FROM connections WHERE enabled = 1 AND verify_token_enc IS NOT NULL')
    .all()
    .map((r) => decrypt(r.verify_token_enc))
    .filter(Boolean);
  return [...new Set(tokens)];
}

function listAllAppSecrets() {
  const secrets = db
    .prepare('SELECT app_secret_enc FROM connections WHERE enabled = 1 AND app_secret_enc IS NOT NULL')
    .all()
    .map((r) => decrypt(r.app_secret_enc))
    .filter(Boolean);
  return [...new Set(secrets)];
}

// ------------------------------------------------------- conversations
// Normalizes the different referral shapes Meta sends for click-to-message ads:
// Messenger/IG `message.referral` / `postback.referral` and WhatsApp CTWA
// `messages[].referral` (with UTM fields).
function normalizeAd(ad) {
  if (!ad || typeof ad !== 'object' || Array.isArray(ad)) return null;
  const str = (value) => {
    if (value == null || typeof value === 'object') return null;
    const text = String(value).trim();
    return text ? text.slice(0, 500) : null;
  };
  // Messenger/Instagram ad referrals may include an `ads_context_data` object
  // with the ad title; WhatsApp CTWA referrals carry the same data as UTM
  // fields on the referral itself.
  const ctx = ad.ads_context_data && typeof ad.ads_context_data === 'object' ? ad.ads_context_data : {};
  const normalized = {
    ad_id: str(ad.ad_id || ad.source_id || ad.adId || ctx.ad_id),
    ad_ref: str(ad.ref),
    ad_source: str(ad.source || ad.source_type || ad.utm_source || ad.origin_type),
    ad_campaign: str(ad.utm_campaign || ad.campaign_id || ctx.campaign_id),
    ad_title: str(ad.ad_title || ad.title || ctx.ad_title),
    ad_content: str(ad.utm_content || ad.utm_term || ad.ad_name || ctx.ad_name),
    ad_raw: null,
  };
  if (!Object.values(normalized).some(Boolean)) return null;
  try {
    normalized.ad_raw = JSON.stringify(ad).slice(0, 4000);
  } catch {}
  return normalized;
}

// Keep the first known source of a chat. Later messages in the same thread
// often carry no referral at all, and a repeat ad click should not erase how
// the customer originally reached us.
function setConversationAd(id, ad) {
  const values = normalizeAd(ad);
  if (!values) return getConversation(id);
  const current = db.prepare(
    'SELECT ad_id, ad_ref, ad_source, ad_campaign, ad_title, ad_content, ad_raw FROM conversations WHERE id = ?'
  ).get(id);
  if (!current) return null;
  const sets = [];
  const params = [];
  for (const [column, value] of Object.entries(values)) {
    if (value && !current[column]) {
      sets.push(`${column} = ?`);
      params.push(value);
    }
  }
  if (sets.length) {
    db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
    touchSnapshot();
  }
  return getConversation(id);
}

function findOrCreateConversation({ channel, externalId, contactName, photo, connectionId, ad }) {
  const existing = db.prepare(
    'SELECT * FROM conversations WHERE channel = ? AND external_id = ? AND connection_id IS ?'
  ).get(channel, externalId, connectionId || null);

  if (existing) {
    if (contactName && contactName !== existing.contact_name) {
      db.prepare('UPDATE conversations SET contact_name = ? WHERE id = ?').run(contactName, existing.id);
    }
    if (photo && photo !== existing.photo) {
      db.prepare('UPDATE conversations SET photo = ? WHERE id = ?').run(photo, existing.id);
    }
    if (ad) setConversationAd(existing.id, ad);
    return db.prepare('SELECT * FROM conversations WHERE id = ?').get(existing.id);
  }

  // Legacy fallback: same channel+external_id without connection_id.
  if (connectionId) {
    const legacy = db.prepare(
      'SELECT * FROM conversations WHERE channel = ? AND external_id = ? AND connection_id IS NULL'
    ).get(channel, externalId);
    if (legacy) {
      db.prepare('UPDATE conversations SET connection_id = ? WHERE id = ?').run(connectionId, legacy.id);
      if (contactName && contactName !== legacy.contact_name) db.prepare('UPDATE conversations SET contact_name = ? WHERE id = ?').run(contactName, legacy.id);
      if (photo && photo !== legacy.photo) db.prepare('UPDATE conversations SET photo = ? WHERE id = ?').run(photo, legacy.id);
      if (ad) setConversationAd(legacy.id, ad);
      return db.prepare('SELECT * FROM conversations WHERE id = ?').get(legacy.id);
    }
  }

  const t = now();
  const adValues = normalizeAd(ad);
  db.prepare(
    `INSERT INTO conversations (channel, external_id, contact_name, photo, connection_id, created_at, last_message_at,
       ad_id, ad_ref, ad_source, ad_campaign, ad_title, ad_content, ad_raw)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    channel, externalId, contactName || 'Unknown', photo || null, connectionId || null, t, t,
    adValues ? adValues.ad_id : null,
    adValues ? adValues.ad_ref : null,
    adValues ? adValues.ad_source : null,
    adValues ? adValues.ad_campaign : null,
    adValues ? adValues.ad_title : null,
    adValues ? adValues.ad_content : null,
    adValues ? adValues.ad_raw : null
  );

  return db.prepare('SELECT * FROM conversations WHERE channel = ? AND external_id = ? AND connection_id IS ?')
    .get(channel, externalId, connectionId || null);
}

// Telegram identity/profile data is optional and arrives over time. Only
// overwrite fields that are actually supplied; keep the last known value.
function setTelegramIdentity(id, { userId, username, phone, photo, photoChecked } = {}) {
  const sets = [];
  const values = [];
  if (userId != null && String(userId)) { sets.push('telegram_user_id = ?'); values.push(String(userId)); }
  if (username) { sets.push('telegram_username = ?'); values.push(username); }
  if (phone) { sets.push('telegram_phone = ?'); values.push(phone); }
  if (photo) { sets.push('photo = ?'); values.push(photo); }
  if (photoChecked) { sets.push('telegram_photo_checked = 1'); }
  if (!sets.length) return getConversation(id);
  values.push(id);
  db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  touchSnapshot();
  return getConversation(id);
}

const CONVERSATION_FIELDS = `c.id, c.channel, c.external_id, c.contact_name, c.status, c.note, c.photo,
  c.telegram_user_id, c.telegram_username, c.telegram_phone, c.telegram_photo_checked,
  c.ad_id, c.ad_ref, c.ad_source, c.ad_campaign, c.ad_title, c.ad_content,
  c.unread, c.last_message_at, c.created_at, c.connection_id, c.assign_pending, c.blocked, c.pinned_message_id,
  c.archived, c.pinned_at, c.deleted_at, c.deleted_by, c.deleted_by_name,
  pm.body AS pinned_message_body, pm.sender AS pinned_message_sender, pm.media_type AS pinned_message_media_type, pm.deleted_at AS pinned_message_deleted_at,
  cn.name AS connection_name,
  a.id AS assigned_agent_id, a.name AS assigned_agent_name,
  (SELECT CASE WHEN m.deleted_at IS NOT NULL THEN '[Message deleted]' ELSE substr(COALESCE(m.body,''), 1, 200) END
    FROM messages m WHERE m.conversation_id = c.id AND m.sender != 'note' ORDER BY m.id DESC LIMIT 1) AS last_message`;

function mapConversation(row) {
  if (!row) return null;
  const c = { ...row };
  if (c.pinned_message_id) {
    c.pinned_message = {
      id: c.pinned_message_id,
      body: c.pinned_message_deleted_at ? 'This message was deleted' : (c.pinned_message_body || ''),
      sender: c.pinned_message_sender || 'customer',
      media_type: c.pinned_message_deleted_at ? null : (c.pinned_message_media_type || null),
      deleted_at: c.pinned_message_deleted_at || null,
    };
  } else {
    c.pinned_message = null;
  }
  delete c.pinned_message_body;
  delete c.pinned_message_sender;
  delete c.pinned_message_media_type;
  delete c.pinned_message_deleted_at;
  return c;
}

function listConversations({ status, channel, unread, agent, q, limit = 200, includeDeleted = false } = {}) {
  const conditions = [];
  const params = [];
  const term = String(q || '').trim();
  // Search is a substring match on contact identity and message text. Escape
  // LIKE wildcards so a literal % or _ in the query does not match everything.
  const pattern = term ? `%${term.replace(/[\\%_]/g, '\\$&')}%` : null;
  if (!includeDeleted) conditions.push('c.deleted_at IS NULL');
  if (status && status !== 'all') {
    conditions.push('c.status = ?');
    params.push(status);
  }
  if (channel && channel !== 'all') {
    // The UI can tick several channels at once, so accept a comma-separated
    // list (e.g. "facebook,whatsapp") as well as a single channel key.
    const channels = String(channel)
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    if (channels.length === 1) {
      conditions.push('c.channel = ?');
      params.push(channels[0]);
    } else if (channels.length) {
      conditions.push(`c.channel IN (${channels.map(() => '?').join(', ')})`);
      params.push(...channels);
    }
  }
  if (unread) {
    conditions.push('c.unread > 0');
  }
  // Agent filter: 'none' = only unassigned chats, otherwise an agent id.
  if (agent && agent !== 'all') {
    if (agent === 'none') {
      conditions.push('c.assigned_agent_id IS NULL');
    } else {
      const agentId = Number(agent);
      if (Number.isFinite(agentId)) {
        conditions.push('c.assigned_agent_id = ?');
        params.push(agentId);
      }
    }
  }
  if (term) {
    conditions.push(`(
      c.contact_name LIKE ? ESCAPE '\\'
      OR c.external_id LIKE ? ESCAPE '\\'
      OR c.telegram_username LIKE ? ESCAPE '\\'
      OR EXISTS (
        SELECT 1 FROM messages sm
        WHERE sm.conversation_id = c.id
          AND sm.deleted_at IS NULL
          AND sm.body LIKE ? ESCAPE '\\'
      )
    )`);
    params.push(pattern, pattern, pattern, pattern);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(Math.min(Number(limit) || 200, 500));

  // The newest matching message is returned as a snippet, so the inbox can
  // show *why* a chat matched the search (not just the contact name).
  const matchSelect = term
    ? `, (SELECT replace(replace(substr(sm.body, 1, 220), char(10), ' '), char(13), ' ')
          FROM messages sm
          WHERE sm.conversation_id = c.id
            AND sm.deleted_at IS NULL
            AND sm.body LIKE ? ESCAPE '\\'
          ORDER BY sm.id DESC LIMIT 1) AS match_snippet`
    : '';
  const selectParams = term ? [pattern] : [];

  return db.prepare(
    `SELECT ${CONVERSATION_FIELDS}${matchSelect}
     FROM conversations c
     LEFT JOIN agents a ON a.id = c.assigned_agent_id
     LEFT JOIN connections cn ON cn.id = c.connection_id
     LEFT JOIN messages pm ON pm.id = c.pinned_message_id
     ${where}
     ORDER BY (CASE WHEN c.pinned_at IS NOT NULL THEN 0 ELSE 1 END), COALESCE(c.pinned_at, 0) DESC, c.last_message_at DESC
     LIMIT ?`
  ).all(...selectParams, ...params).map(mapConversation);
}

// Agent-wise filter for admin/owner: how many chats each agent has.
function assignmentCounts() {
  const agents = db
    .prepare(
      `SELECT a.id, a.name, a.role, COUNT(c.id) AS count
       FROM agents a
       LEFT JOIN conversations c ON c.assigned_agent_id = a.id
       GROUP BY a.id
       ORDER BY COUNT(c.id) DESC, a.name COLLATE NOCASE`
    )
    .all();
  const unassigned = db
    .prepare('SELECT COUNT(*) AS n FROM conversations WHERE assigned_agent_id IS NULL')
    .get().n;
  const total = db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
  return { agents, unassigned, total };
}

// A lightweight total for the header badge (no need to fetch the whole
// 200-row list). Every 15s this small query runs instead of the 75KB list.
function unreadTotal() {
  const row = db.prepare('SELECT COALESCE(SUM(unread), 0) AS n FROM conversations').get();
  return Number(row.n) || 0;
}

// Owner report: how many new clients arrived on each channel, per day.
// A client counts on the day of their FIRST inbound (customer) message. That is
// more accurate than conversations.created_at for chats imported by "Old chats
// sync" (those rows are inserted on the sync day but contain old messages).
// Threads that do not have an inbound message yet fall back to created_at.
function dailyClientReport({ days = 14, tzOffsetMinutes = 0 } = {}) {
  const span = Math.min(Math.max(Math.trunc(Number(days)) || 14, 1), 90);
  const offset = Math.min(Math.max(Math.trunc(Number(tzOffsetMinutes)) || 0, -840), 840);
  const offsetSeconds = offset * 60;
  // SQLite date() modifier for the viewer's timezone, e.g. '+300 minutes'.
  const modifier = `${offset >= 0 ? '+' : '-'}${Math.abs(offset)} minutes`;
  const nowSec = now();

  // Calendar dates are built in the viewer's timezone. Shifting the epoch and
  // formatting it with UTC getters avoids depending on the server's timezone.
  const localNow = nowSec + offsetSeconds;
  const todayStart = Math.floor(localNow / 86400) * 86400;
  const firstDay = todayStart - (span - 1) * 86400;
  const since = firstDay - offsetSeconds;

  const firstInbound = `(SELECT MIN(m.created_at) FROM messages m
      WHERE m.conversation_id = c.id AND m.direction = 'inbound' AND m.sender != 'note')`;
  const arrivedAt = `COALESCE(${firstInbound}, c.created_at)`;

  const rows = db.prepare(
    `SELECT c.channel AS channel,
            date(${arrivedAt}, 'unixepoch', ?) AS day,
            COUNT(*) AS clients
       FROM conversations c
      WHERE c.deleted_at IS NULL
        AND ${arrivedAt} >= ?
      GROUP BY c.channel, day`
  ).all(modifier, since);

  const dates = [];
  for (let i = 0; i < span; i += 1) {
    dates.push(new Date((firstDay + i * 86400) * 1000).toISOString().slice(0, 10));
  }

  // Keep the four known channels first (even with zero clients) so the table
  // stays stable; append any unexpected channel keys afterwards.
  const keys = ['facebook', 'instagram', 'whatsapp', 'telegram'];
  for (const row of rows) {
    if (row.channel && !keys.includes(row.channel)) keys.push(row.channel);
  }

  const counts = new Map();
  for (const row of rows) {
    if (!row.channel || !row.day) continue;
    if (!counts.has(row.channel)) counts.set(row.channel, new Map());
    counts.get(row.channel).set(row.day, Number(row.clients) || 0);
  }

  const daily = dates.map((day) => {
    const byChannel = {};
    let total = 0;
    for (const key of keys) {
      const value = counts.get(key)?.get(day) || 0;
      byChannel[key] = value;
      total += value;
    }
    return { day, by_channel: byChannel, total };
  });

  const todayKey = dates[dates.length - 1];
  const channels = keys.map((key) => {
    let total = 0;
    for (const day of dates) total += counts.get(key)?.get(day) || 0;
    return {
      channel: key,
      total,
      today: counts.get(key)?.get(todayKey) || 0,
    };
  });

  const total = channels.reduce((sum, channel) => sum + channel.total, 0);
  const today = channels.reduce((sum, channel) => sum + channel.today, 0);
  const top = channels.reduce(
    (best, channel) => (channel.total > (best ? best.total : 0) ? channel : best),
    null
  );

  return {
    generated_at: nowSec,
    days: span,
    from: dates[0],
    to: todayKey,
    timezone_offset_minutes: offset,
    channels,
    daily,
    total,
    today,
    top_channel: top && top.total ? top.channel : null,
  };
}

function getConversation(id) {
  return mapConversation(db.prepare(
    `SELECT ${CONVERSATION_FIELDS}
     FROM conversations c
     LEFT JOIN agents a ON a.id = c.assigned_agent_id
     LEFT JOIN connections cn ON cn.id = c.connection_id
     LEFT JOIN messages pm ON pm.id = c.pinned_message_id
     WHERE c.id = ?`
  ).get(id));
}

function setConversationStatus(id, status) {
  db.prepare('UPDATE conversations SET status = ? WHERE id = ?').run(status, id);
  return getConversation(id);
}

function setConversationAgent(id, agentId) {
  db.prepare('UPDATE conversations SET assigned_agent_id = ?, assign_pending = ? WHERE id = ?')
    .run(agentId, agentId ? 1 : 0, id);
  return getConversation(id);
}

function setConversationNote(id, note) {
  db.prepare('UPDATE conversations SET note = ? WHERE id = ?').run(note && note.trim() ? note.trim() : null, id);
  return getConversation(id);
}

// Unread is always cleared; the assignment highlight is cleared only when the
// reader is the assigned agent (if an admin opens the chat, it stays red/pending
// for the agent).
function markConversationRead(id, readerId) {
  db.prepare(
    `UPDATE conversations
     SET unread = 0,
         assign_pending = CASE WHEN assigned_agent_id = ? THEN 0 ELSE assign_pending END
     WHERE id = ?`
  ).run(readerId ?? null, id);
  return getConversation(id);
}

function reopenIfResolved(id) {
  db.prepare(
    "UPDATE conversations SET status = 'open' WHERE id = ? AND status IN ('resolved','pending')"
  ).run(id);
}

function incrementUnread(id, skip) {
  if (skip) return;
  db.prepare('UPDATE conversations SET unread = unread + 1 WHERE id = ?').run(id);
}

// ------------------------------------------------------------ messages
function addMessage({ conversationId, direction, body, type = 'text', metaId = null, agentId = null, mediaType = null, mediaUrl = null, sender = null, replyToId = null, touchConversation = true, createdAt = null }) {
  const t = createdAt || now();
  const r = db.prepare(
    `INSERT INTO messages (conversation_id, direction, body, type, meta_id, agent_id, media_type, media_url, sender, reply_to_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(conversationId, direction, body, type, metaId, agentId, mediaType, mediaUrl, sender || (direction === 'outbound' ? 'agent' : 'customer'), replyToId, t);
  if (touchConversation) {
    db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').run(t, conversationId);
  }
  touchSnapshot();
  return getMessage(Number(r.lastInsertRowid));
}

// Private note: lives inside the conversation's message thread but is never
// rendered to the customer (sender = 'note'). Notes must NOT bump last_message_at.
function addNoteMessage({ conversationId, body = '', type = 'text', mediaType = null, mediaUrl = null, agentId = null }) {
  const t = now();
  const r = db.prepare(
    `INSERT INTO messages (conversation_id, direction, body, type, media_type, media_url, sender, agent_id, created_at)
     VALUES (?, 'note', ?, ?, ?, ?, 'note', ?, ?)`
  ).run(conversationId, body, type, mediaType, mediaUrl, agentId, t);
  touchSnapshot();
  return db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(r.lastInsertRowid));
}

function getNoteMessage(messageId) {
  return db.prepare(`SELECT * FROM messages WHERE id = ? AND sender = 'note'`).get(messageId);
}

function deleteNoteMessage(messageId) {
  return db.prepare(`DELETE FROM messages WHERE id = ? AND sender = 'note'`).run(messageId);
}

function deleteMessage(messageId, { actorId = null, actorName = null } = {}) {
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
  if (!msg) return null;
  const t = now();
  db.prepare(
    `UPDATE messages SET deleted_at = ?, deleted_by = ?, deleted_by_name = ?, deleted_body = body, deleted_media_type = media_type, deleted_media_url = media_url,
      body = '', media_type = NULL, media_url = NULL, type = 'deleted'
     WHERE id = ?`
  ).run(t, actorId, actorName, messageId);
  // Update conversation last_message_at to latest non-deleted non-note if needed
  const latest = db.prepare(
    `SELECT created_at FROM messages WHERE conversation_id = ? AND sender != 'note' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`
  ).get(msg.conversation_id);
  db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').run(latest?.created_at || 0, msg.conversation_id);
  touchSnapshot();
  return getMessage(messageId);
}

function deleteConversation(id) {
  // Messages have ON DELETE CASCADE, so they are removed with the chat.
  const result = db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
  if (result.changes) touchSnapshot();
  return result;
}

function softDeleteConversation(id, { actorId = null, actorName = null } = {}) {
  const t = now();
  db.prepare('UPDATE conversations SET deleted_at = ?, deleted_by = ?, deleted_by_name = ? WHERE id = ?')
    .run(t, actorId, actorName, id);
  touchSnapshot();
  return getConversation(id);
}

function setConversationArchived(id, archived) {
  db.prepare('UPDATE conversations SET archived = ? WHERE id = ?').run(archived ? 1 : 0, id);
  touchSnapshot();
  return getConversation(id);
}

function setConversationPinned(id, pinned) {
  db.prepare('UPDATE conversations SET pinned_at = ? WHERE id = ?').run(pinned ? now() : null, id);
  touchSnapshot();
  return getConversation(id);
}

function setConversationUnread(id, unread) {
  db.prepare('UPDATE conversations SET unread = ? WHERE id = ?').run(unread > 0 ? Number(unread) : 1, id);
  touchSnapshot();
  return getConversation(id);
}

function mapMessage(row) {
  if (!row) return null;
  const message = { ...row };
  if (!message.deleted_by_name && message.deleted_by_name_joined) message.deleted_by_name = message.deleted_by_name_joined;
  delete message.deleted_by_name_joined;
  delete message.r_id;
  delete message.r_body;
  delete message.r_sender;
  delete message.r_media_type;
  delete message.r_media_url;
  delete message.r_deleted_at;
  if (row.reply_to_id) {
    if (row.r_id) {
      message.reply_to = {
        id: row.r_id,
        sender: row.r_sender,
        body: row.r_deleted_at ? 'This message was deleted' : (row.r_body || ''),
        media_type: row.r_deleted_at ? null : (row.r_media_type || null),
        media_url: row.r_deleted_at ? null : (row.r_media_url || null),
      };
    } else {
      message.reply_to = { id: row.reply_to_id, sender: null, body: '', media_type: null, media_url: null };
    }
  }
  if (message.deleted_at) {
    message.body = 'This message was deleted';
    message.media_type = null;
    message.media_url = null;
    message.type = 'deleted';
  }
  return message;
}

function listMessages(conversationId) {
  const rows = db.prepare(
    `SELECT m.*, a.name AS agent_name, da.name AS deleted_by_name_joined,
            r.id AS r_id, r.body AS r_body, r.sender AS r_sender,
            r.media_type AS r_media_type, r.media_url AS r_media_url, r.deleted_at AS r_deleted_at
     FROM messages m
     LEFT JOIN agents a ON a.id = m.agent_id
     LEFT JOIN agents da ON da.id = m.deleted_by
     LEFT JOIN messages r ON r.id = m.reply_to_id
     WHERE m.conversation_id = ?
     ORDER BY m.id ASC`
  ).all(conversationId);
  return rows.map(mapMessage);
}

function getMessage(id) {
  const row = db.prepare(
    `SELECT m.*, a.name AS agent_name, da.name AS deleted_by_name_joined,
            r.id AS r_id, r.body AS r_body, r.sender AS r_sender,
            r.media_type AS r_media_type, r.media_url AS r_media_url, r.deleted_at AS r_deleted_at
     FROM messages m
     LEFT JOIN agents a ON a.id = m.agent_id
     LEFT JOIN agents da ON da.id = m.deleted_by
     LEFT JOIN messages r ON r.id = m.reply_to_id
     WHERE m.id = ?`
  ).get(id);
  return mapMessage(row);
}

// Mark the old message as "edited". The new (corrected) message is a separate
// row; superseded_by holds the id of that new message.
function markMessageEdited(id, supersededBy = null) {
  db.prepare('UPDATE messages SET edited_at = ?, superseded_by = ? WHERE id = ?')
    .run(now(), supersededBy, id);
  touchSnapshot();
  return db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
}

function findMessageByMetaId(metaId, conversationId) {
  if (!metaId) return null;
  return db
    .prepare('SELECT * FROM messages WHERE meta_id = ? AND conversation_id = ? LIMIT 1')
    .get(metaId, conversationId);
}

function hasMessages(conversationId) {
  return db
    .prepare("SELECT count(*) AS n FROM messages WHERE conversation_id = ? AND sender != 'note'")
    .get(conversationId).n > 0;
}

function setConversationTimestamps(id, { lastMessageAt, createdAt } = {}) {
  if (lastMessageAt) {
    db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ? AND ? > last_message_at')
      .run(lastMessageAt, id, lastMessageAt);
  }
  if (createdAt) {
    db.prepare('UPDATE conversations SET created_at = ? WHERE id = ? AND created_at = 0')
      .run(createdAt, id);
  }
}

function setConversationBlocked(id, blocked) {
  db.prepare('UPDATE conversations SET blocked = ? WHERE id = ?').run(blocked ? 1 : 0, id);
  touchSnapshot();
  return getConversation(id);
}

function setPinnedMessage(conversationId, messageId) {
  db.prepare('UPDATE conversations SET pinned_message_id = ? WHERE id = ?').run(messageId || null, conversationId);
  touchSnapshot();
  return getConversation(conversationId);
}

// ------------------------------------------------------- AI knowledge base
// Every read/write below hits the real SQLite table. FAQ updates call
// touchSnapshot() as well, so the R2 snapshot used on Render also carries the
// latest knowledge base after a deploy.
function normalizeFaqQuestion(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’']/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const FAQ_SELECT = `
  SELECT f.id, f.category_id, f.question, f.question_norm, f.answer, f.aliases,
         f.enabled, f.created_by, f.updated_by, f.created_at, f.updated_at,
         c.name AS category_name
  FROM faqs f
  LEFT JOIN faq_categories c ON c.id = f.category_id`;

function mapFaq(row) {
  if (!row) return null;
  return { ...row, enabled: !!row.enabled };
}

function listFaqs({ q = '', category = 'all', enabled = 'all', limit = 500 } = {}) {
  const conditions = [];
  const params = [];
  const term = String(q || '').trim();
  if (term) {
    const pattern = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
    conditions.push(`(
      f.question LIKE ? ESCAPE '\\'
      OR f.answer LIKE ? ESCAPE '\\'
      OR f.aliases LIKE ? ESCAPE '\\'
      OR c.name LIKE ? ESCAPE '\\'
    )`);
    params.push(pattern, pattern, pattern, pattern);
  }
  if (category && category !== 'all') {
    if (category === 'none' || category === 'uncategorized') {
      conditions.push('f.category_id IS NULL');
    } else {
      const categoryId = Number(category);
      if (Number.isFinite(categoryId)) {
        conditions.push('f.category_id = ?');
        params.push(categoryId);
      }
    }
  }
  if (enabled === true || enabled === 'true' || enabled === '1') {
    conditions.push('f.enabled = 1');
  } else if (enabled === false || enabled === 'false' || enabled === '0') {
    conditions.push('f.enabled = 0');
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(Math.min(Math.max(Number(limit) || 500, 1), 2000));
  return db
    .prepare(`${FAQ_SELECT} ${where} ORDER BY f.enabled DESC, f.updated_at DESC, f.id DESC LIMIT ?`)
    .all(...params)
    .map(mapFaq);
}

function getFaq(id) {
  return mapFaq(db.prepare(`${FAQ_SELECT} WHERE f.id = ?`).get(id));
}

function findFaqByQuestion(question) {
  return mapFaq(
    db.prepare(`${FAQ_SELECT} WHERE f.question_norm = ?`).get(normalizeFaqQuestion(question))
  );
}

function createFaq({
  categoryId = null,
  question,
  answer,
  aliases = '',
  enabled = true,
  createdBy = null,
} = {}) {
  const t = now();
  const cleanQuestion = String(question || '').trim();
  const cleanAnswer = String(answer || '').trim();
  const r = db
    .prepare(
      `INSERT INTO faqs (category_id, question, question_norm, answer, aliases, enabled, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      categoryId || null,
      cleanQuestion,
      normalizeFaqQuestion(cleanQuestion),
      cleanAnswer,
      String(aliases || '').trim(),
      enabled ? 1 : 0,
      createdBy || null,
      createdBy || null,
      t,
      t
    );
  touchSnapshot();
  return getFaq(Number(r.lastInsertRowid));
}

function updateFaq(id, patch = {}) {
  const existing = getFaq(id);
  if (!existing) return null;
  const t = now();
  const fields = [];
  const params = [];
  const put = (column, value) => {
    fields.push(`${column} = ?`);
    params.push(value);
  };

  if (patch.question !== undefined) {
    const question = String(patch.question || '').trim();
    put('question', question);
    put('question_norm', normalizeFaqQuestion(question));
  }
  if (patch.answer !== undefined) put('answer', String(patch.answer || '').trim());
  if (patch.aliases !== undefined) put('aliases', String(patch.aliases || '').trim());
  if (patch.categoryId !== undefined) put('category_id', patch.categoryId || null);
  if (patch.enabled !== undefined) put('enabled', patch.enabled ? 1 : 0);
  if (patch.updatedBy !== undefined) put('updated_by', patch.updatedBy || null);

  if (!fields.length) return existing;
  fields.push('updated_at = ?');
  params.push(t, id);
  db.prepare(`UPDATE faqs SET ${fields.join(', ')} WHERE id = ?`).run(...params);
  touchSnapshot();
  return getFaq(id);
}

function deleteFaq(id) {
  const r = db.prepare('DELETE FROM faqs WHERE id = ?').run(id);
  if (r.changes) touchSnapshot();
  return r.changes > 0;
}

function listFaqCategories() {
  return db
    .prepare(
      `SELECT c.id, c.name, c.description, c.created_at,
              (SELECT COUNT(*) FROM faqs f WHERE f.category_id = c.id) AS faq_count
       FROM faq_categories c
       ORDER BY c.name COLLATE NOCASE`
    )
    .all();
}

function getFaqCategory(id) {
  return db.prepare('SELECT id, name, description, created_at FROM faq_categories WHERE id = ?').get(id) || null;
}

function findFaqCategoryByName(name) {
  const normalized = normalizeFaqQuestion(name);
  return (
    db.prepare('SELECT id, name, description, created_at FROM faq_categories').all()
      .find((category) => normalizeFaqQuestion(category.name) === normalized) || null
  );
}

function createFaqCategory({ name, description = '' } = {}) {
  const cleanName = String(name || '').trim();
  const r = db
    .prepare('INSERT INTO faq_categories (name, description, created_at) VALUES (?, ?, ?)')
    .run(cleanName, String(description || '').trim() || null, now());
  touchSnapshot();
  return getFaqCategory(Number(r.lastInsertRowid));
}

function updateFaqCategory(id, patch = {}) {
  const existing = getFaqCategory(id);
  if (!existing) return null;
  const fields = [];
  const params = [];
  if (patch.name !== undefined) {
    fields.push('name = ?');
    params.push(String(patch.name || '').trim());
  }
  if (patch.description !== undefined) {
    fields.push('description = ?');
    params.push(String(patch.description || '').trim() || null);
  }
  if (!fields.length) return existing;
  params.push(id);
  db.prepare(`UPDATE faq_categories SET ${fields.join(', ')} WHERE id = ?`).run(...params);
  touchSnapshot();
  return getFaqCategory(id);
}

function deleteFaqCategory(id) {
  db.prepare('UPDATE faqs SET category_id = NULL WHERE category_id = ?').run(id);
  const r = db.prepare('DELETE FROM faq_categories WHERE id = ?').run(id);
  if (r.changes) touchSnapshot();
  return r.changes > 0;
}

function faqStats() {
  const total = db.prepare('SELECT COUNT(*) AS n FROM faqs').get().n;
  const enabled = db.prepare('SELECT COUNT(*) AS n FROM faqs WHERE enabled = 1').get().n;
  const categories = db.prepare('SELECT COUNT(*) AS n FROM faq_categories').get().n;
  const openMisses = db.prepare("SELECT COUNT(*) AS n FROM faq_misses WHERE status = 'open'").get().n;
  const pendingCandidates = db.prepare("SELECT COUNT(*) AS n FROM faq_candidates WHERE status = 'pending'").get().n;
  return {
    total: Number(total) || 0,
    enabled: Number(enabled) || 0,
    disabled: Math.max(0, (Number(total) || 0) - (Number(enabled) || 0)),
    categories: Number(categories) || 0,
    unanswered: Number(openMisses) || 0,
    suggestions: Number(pendingCandidates) || 0,
  };
}

// A frequent spelling variation of the same unanswered question should not
// create dozens of queue rows for one conversation.
function addFaqMiss({ conversationId = null, channel = null, question, customerName = null } = {}) {
  const clean = String(question || '').trim().slice(0, 4000);
  if (!clean) return null;
  const recent = db
    .prepare(
      `SELECT id FROM faq_misses
       WHERE conversation_id IS ? AND status = 'open' AND LOWER(question) = LOWER(?) AND created_at > ?
       ORDER BY id DESC LIMIT 1`
    )
    .get(conversationId || null, clean, now() - 900);
  if (recent) return db.prepare('SELECT * FROM faq_misses WHERE id = ?').get(recent.id);

  const r = db
    .prepare(
      `INSERT INTO faq_misses (conversation_id, channel, question, customer_name, status, created_at)
       VALUES (?, ?, ?, ?, 'open', ?)`
    )
    .run(conversationId || null, channel || null, clean, customerName || null, now());
  touchSnapshot();
  return db.prepare('SELECT * FROM faq_misses WHERE id = ?').get(Number(r.lastInsertRowid));
}

function listFaqMisses({ status = 'open', limit = 200 } = {}) {
  const conditions = [];
  const params = [];
  if (status && status !== 'all') {
    conditions.push('m.status = ?');
    params.push(status);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(Math.min(Math.max(Number(limit) || 200, 1), 1000));
  return db
    .prepare(
      `SELECT m.id, m.conversation_id, m.channel, m.question, m.customer_name, m.status,
              m.faq_id, m.created_at, m.resolved_at, m.resolved_by,
              c.contact_name AS conversation_contact_name, c.channel AS conversation_channel,
              c.status AS conversation_status, c.last_message_at,
              f.question AS faq_question
       FROM faq_misses m
       LEFT JOIN conversations c ON c.id = m.conversation_id
       LEFT JOIN faqs f ON f.id = m.faq_id
       ${where}
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT ?`
    )
    .all(...params);
}

function updateFaqMiss(id, { status, faqId = undefined, resolvedBy = null } = {}) {
  const existing = db.prepare('SELECT * FROM faq_misses WHERE id = ?').get(id);
  if (!existing) return null;
  const nextStatus = ['open', 'resolved', 'ignored'].includes(status) ? status : existing.status;
  const finished = nextStatus === 'resolved' || nextStatus === 'ignored';
  db.prepare(
    `UPDATE faq_misses
     SET status = ?, faq_id = ?, resolved_at = ?, resolved_by = ?
     WHERE id = ?`
  ).run(
    nextStatus,
    faqId !== undefined ? faqId || null : existing.faq_id,
    finished ? existing.resolved_at || now() : null,
    finished ? resolvedBy || existing.resolved_by || null : null,
    id
  );
  touchSnapshot();
  return db.prepare('SELECT * FROM faq_misses WHERE id = ?').get(id);
}

function resolveFaqMissesForConversation(conversationId, resolvedBy = null) {
  const r = db
    .prepare(
      `UPDATE faq_misses SET status = 'resolved', resolved_at = ?, resolved_by = ?
       WHERE conversation_id = ? AND status = 'open'`
    )
    .run(now(), resolvedBy, conversationId);
  if (r.changes) touchSnapshot();
  return r.changes;
}

// ------------------------------------------------ learning from old chats
// Suggestions mined from historical human replies live in faq_candidates until
// the owner approves them. They are never sent to customers directly.
function normalizeCandidateText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function mergeAliasList(existing, incoming) {
  const seen = new Set();
  const out = [];
  for (const raw of `${existing || ''},${incoming || ''}`.split(/[,;\n|]+/)) {
    const text = raw.trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out.join(', ');
}

function mapFaqCandidate(row) {
  if (!row) return null;
  return { ...row, has_pii: !!row.has_pii };
}

function upsertFaqCandidate({ question, answer, aliases = '', channel = null, hasPii = false, sampleCount = 1 } = {}) {
  const cleanQuestion = String(question || '').trim().slice(0, 4000);
  const cleanAnswer = String(answer || '').trim().slice(0, 8000);
  if (!cleanQuestion || !cleanAnswer) return null;
  const questionNorm = normalizeCandidateText(cleanQuestion);
  const answerNorm = normalizeCandidateText(cleanAnswer);
  const increment = Math.max(1, Number(sampleCount) || 1);

  const existing = db
    .prepare('SELECT * FROM faq_candidates WHERE question_norm = ? AND answer_norm = ?')
    .get(questionNorm, answerNorm);
  if (existing) {
    db.prepare(
      `UPDATE faq_candidates
       SET sample_count = sample_count + ?,
           aliases = ?,
           has_pii = MAX(has_pii, ?),
           channel = COALESCE(channel, ?)
       WHERE id = ?`
    ).run(
      increment,
      mergeAliasList(existing.aliases, aliases),
      hasPii ? 1 : 0,
      channel || null,
      existing.id
    );
    touchSnapshot();
    return { candidate: mapFaqCandidate(db.prepare('SELECT * FROM faq_candidates WHERE id = ?').get(existing.id)), created: false };
  }

  const r = db
    .prepare(
      `INSERT INTO faq_candidates
         (question, question_norm, answer, answer_norm, aliases, sample_count, channel, has_pii, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    )
    .run(
      cleanQuestion,
      questionNorm,
      cleanAnswer,
      answerNorm,
      String(aliases || '').trim(),
      increment,
      channel || null,
      hasPii ? 1 : 0,
      now()
    );
  touchSnapshot();
  return {
    candidate: mapFaqCandidate(db.prepare('SELECT * FROM faq_candidates WHERE id = ?').get(Number(r.lastInsertRowid))),
    created: true,
  };
}

function listFaqCandidates({ status = 'pending', limit = 200 } = {}) {
  const conditions = [];
  const params = [];
  if (status && status !== 'all') {
    conditions.push('q.status = ?');
    params.push(status);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(Math.min(Math.max(Number(limit) || 200, 1), 1000));
  return db
    .prepare(
      `SELECT q.id, q.question, q.answer, q.aliases, q.sample_count, q.channel,
              q.has_pii, q.status, q.faq_id, q.created_at, q.reviewed_at, q.reviewed_by,
              f.question AS faq_question
       FROM faq_candidates q
       LEFT JOIN faqs f ON f.id = q.faq_id
       ${where}
       ORDER BY q.sample_count DESC, q.created_at DESC, q.id DESC
       LIMIT ?`
    )
    .all(...params)
    .map(mapFaqCandidate);
}

function getFaqCandidate(id) {
  return mapFaqCandidate(
    db
      .prepare(
        `SELECT q.*, f.question AS faq_question
         FROM faq_candidates q
         LEFT JOIN faqs f ON f.id = q.faq_id
         WHERE q.id = ?`
      )
      .get(id)
  );
}

function updateFaqCandidate(id, { question, answer, aliases, status, faqId, reviewedBy } = {}) {
  const existing = db.prepare('SELECT * FROM faq_candidates WHERE id = ?').get(id);
  if (!existing) return null;
  const nextQuestion = question !== undefined ? String(question).trim().slice(0, 4000) : existing.question;
  const nextAnswer = answer !== undefined ? String(answer).trim().slice(0, 8000) : existing.answer;
  const nextAliases = aliases !== undefined ? String(aliases).trim().slice(0, 5000) : existing.aliases;
  const nextStatus = ['pending', 'approved', 'rejected'].includes(status) ? status : existing.status;
  const reviewed = nextStatus !== 'pending';
  db.prepare(
    `UPDATE faq_candidates
     SET question = ?, question_norm = ?, answer = ?, answer_norm = ?, aliases = ?,
         status = ?, faq_id = ?, reviewed_by = ?, reviewed_at = ?
     WHERE id = ?`
  ).run(
    nextQuestion,
    normalizeCandidateText(nextQuestion),
    nextAnswer,
    normalizeCandidateText(nextAnswer),
    nextAliases,
    nextStatus,
    faqId !== undefined ? faqId || null : existing.faq_id,
    reviewed ? reviewedBy || existing.reviewed_by || null : null,
    reviewed ? existing.reviewed_at || now() : null,
    id
  );
  touchSnapshot();
  return getFaqCandidate(id);
}

function deleteFaqCandidate(id) {
  const r = db.prepare('DELETE FROM faq_candidates WHERE id = ?').run(id);
  if (r.changes) touchSnapshot();
  return r.changes > 0;
}

function faqCandidateStats() {
  const row = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
         SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected
       FROM faq_candidates`
    )
    .get();
  return {
    total: Number(row.total) || 0,
    pending: Number(row.pending) || 0,
    approved: Number(row.approved) || 0,
    rejected: Number(row.rejected) || 0,
  };
}

// One query for the whole history. The caller pairs inbound questions with the
// human agent reply that follows them.
function listMessagesForLearning() {
  return db
    .prepare(
      `SELECT m.id, m.conversation_id, m.direction, m.sender, m.body, m.created_at, c.channel
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.deleted_at IS NULL
         AND c.deleted_at IS NULL
         AND m.sender != 'note'
         AND m.body IS NOT NULL
         AND m.body <> ''
       ORDER BY m.conversation_id, m.id`
    )
    .all();
}

// ------------------------------------------------------------ scripts
function listScripts() {
  return db.prepare('SELECT id, title, body, created_by, created_at, updated_at FROM scripts ORDER BY updated_at DESC, id DESC').all();
}

function getScript(id) {
  return db.prepare('SELECT id, title, body, created_by, created_at, updated_at FROM scripts WHERE id = ?').get(id) || null;
}

function createScript({ title, body, createdBy = null }) {
  const t = now();
  const r = db
    .prepare('INSERT INTO scripts (title, body, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(String(title || '').trim(), String(body || ''), createdBy || null, t, t);
  touchSnapshot();
  return getScript(Number(r.lastInsertRowid));
}

function updateScript(id, { title, body }) {
  const existing = getScript(id);
  if (!existing) return null;
  const t = now();
  db.prepare('UPDATE scripts SET title = ?, body = ?, updated_at = ? WHERE id = ?').run(
    title !== undefined ? String(title).trim() : existing.title,
    body !== undefined ? String(body) : existing.body,
    t,
    id
  );
  touchSnapshot();
  return getScript(id);
}

function deleteScript(id) {
  const r = db.prepare('DELETE FROM scripts WHERE id = ?').run(id);
  if (r.changes) touchSnapshot();
  return r.changes > 0;
}

function seedDefaultScripts() {
  // Seed once per database. A marker prevents deleted defaults from coming
  // back on every restart, while still giving existing installs their first
  // set of sample scripts.
  const seeded = db.prepare("SELECT value FROM app_meta WHERE key = 'scripts_seeded'").get();
  if (seeded) return [];
  const markSeeded = () =>
    db.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('scripts_seeded', '1')").run();
  const count = db.prepare('SELECT COUNT(*) AS c FROM scripts').get();
  if ((count && count.c) > 0) {
    markSeeded();
    return [];
  }
  const defaults = [
    { title: 'Greeting', body: 'Assalam o Alaikum! Main aap ki kaise madad kar sakta/sakti hoon?' },
    { title: 'Details', body: 'Aap apna naam aur required details share kar dein, main guide karta/karti hoon.' },
    { title: 'Payment', body: 'Payment details share kar dein ya screenshot bhej dein, main confirm kar deta/deti hoon.' },
    { title: 'Follow up', body: 'Aap ka response pending hai. Jab free hon to reply kar dein, main yahin available hoon.' },
  ];
  const created = defaults.map((s) => createScript({ title: s.title, body: s.body, createdBy: null }));
  markSeeded();
  return created;
}

module.exports = {
  db,
  seedAdmin,
  seedOwner,
  findAgentByEmail,
  findAgentById,
  listAgents,
  createAgent,
  setAgentRole,
  countOwners,
  deleteAgent,
  setAgentPhoto,
  listConnections,
  countConversations,
  getConnection,
  createConnection,
  updateConnection,
  deleteConnection,
  findConnectionForChannel,
  listAllVerifyTokens,
  listAllAppSecrets,
  findOrCreateConversation,
  setConversationAd,
  setTelegramIdentity,
  listConversations,
  assignmentCounts,
  unreadTotal,
  dailyClientReport,
  getConversation,
  setConversationStatus,
  setConversationAgent,
  setConversationNote,
  markConversationRead,
  reopenIfResolved,
  incrementUnread,
  addMessage,
  addNoteMessage,
  getNoteMessage,
  deleteNoteMessage,
  deleteMessage,
  deleteConversation,
  softDeleteConversation,
  setConversationArchived,
  setConversationPinned,
  setConversationUnread,
  listMessages,
  getMessage,
  markMessageEdited,
  findMessageByMetaId,
  hasMessages,
  setConversationTimestamps,
  setConversationBlocked,
  setPinnedMessage,
  normalizeFaqQuestion,
  listFaqs,
  getFaq,
  findFaqByQuestion,
  createFaq,
  updateFaq,
  deleteFaq,
  listFaqCategories,
  getFaqCategory,
  findFaqCategoryByName,
  createFaqCategory,
  updateFaqCategory,
  deleteFaqCategory,
  faqStats,
  addFaqMiss,
  listFaqMisses,
  updateFaqMiss,
  resolveFaqMissesForConversation,
  upsertFaqCandidate,
  listFaqCandidates,
  getFaqCandidate,
  updateFaqCandidate,
  deleteFaqCandidate,
  faqCandidateStats,
  listMessagesForLearning,
  listScripts,
  getScript,
  createScript,
  updateScript,
  deleteScript,
  seedDefaultScripts,
  now,
};