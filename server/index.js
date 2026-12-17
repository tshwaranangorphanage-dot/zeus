const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const compression = require('compression');
const config = require('./config');
const dbSnapshot = require('./services/db-snapshot');

// Render's filesystem is ephemeral. So first we restore the DB from the R2
// snapshot — this must happen BEFORE db.js is required, otherwise SQLite just
// creates a new (empty) file.
async function main() {
  try {
    const r = await dbSnapshot.restoreDbIfMissing();
    if (r.restored) console.log(`[snapshot] DB restored from R2 (${r.bytes} bytes)`);
    else console.log(`[snapshot] restore skip: ${r.reason}`);
  } catch (e) {
    console.warn(`[snapshot] restore fail: ${e.message}`);
  }

  const db = require('./db');
  const { router: apiRouter } = require('./api');
  const webhookRouter = require('./webhook');
  const { stream } = require('./realtime');
  const backup = require('./services/backup');
  const bootstrap = require('./services/bootstrap');
  const { syncConnection } = require('./services/sync');
  const metaRate = require('./services/meta-rate');

  db.seedAdmin();
  db.seedOwner();
  try { db.seedDefaultScripts(); } catch (e) { console.warn('[scripts] seed failed:', e.message); }

  // A consistent backup of the DB is made on every server start (WAL-safe).
  // On failure, just warn — it does not stop the server from starting.
  try {
    const backedUp = backup.createBackup();
    console.log(`[backup] DB backup created: ${path.basename(backedUp)}`);
  } catch (e) {
    console.warn(`[backup] backup failed: ${e.message}`);
  }

  // Every change to the DB is snapshotted to R2 (agent attribution, chats,
  // connections — all survive deploys).
  dbSnapshot.startAutoSnapshot(db);

  // Have `.env` fallback tokens but no DB connections? Seed them from those
  // so they show up on the Channels page (this only resolves names, no bulk
  // API calls).
  //
  // Render's filesystem is ephemeral, so the SQLite DB is reset on every
  // deploy. If the DB is empty, we import old chats from Meta once (can be
  // disabled with AUTO_SYNC_ON_EMPTY=false). The sync is paced so Meta does
  // not rate-limit us.
  const AUTO_SYNC_ON_EMPTY = process.env.AUTO_SYNC_ON_EMPTY !== 'false';

  async function autoSyncIfEmpty() {
    if (!AUTO_SYNC_ON_EMPTY) return;
    if (db.countConversations() > 0) return;

    const conns = db
      .listConnections()
      .filter((c) => c.enabled && c.has_token && c.channel !== 'whatsapp' && c.channel !== 'telegram')
      .map((c) => db.getConnection(c.id))
      .filter(Boolean);

    if (!conns.length) return;

    console.log('[auto-sync] DB is empty - importing old chats...');
    for (const conn of conns) {
      // A previous connection already exhausted Meta's app-level quota.
      if (metaRate.coolingDown()) {
        console.warn('[auto-sync] Meta is rate-limiting the app - stopping the import.');
        break;
      }
      try {
        const result = await syncConnection(conn);
        console.log(
          `[auto-sync] ${conn.channel} (id ${conn.id}): total=${result.total} created=${result.created} messages=${result.messages_imported} error=${result.error || 'none'}`
        );
        if (result.rate_limited) {
          console.warn('[auto-sync] Meta rate-limit - skipping the remaining connections.');
          break;
        }
      } catch (e) {
        console.warn(`[auto-sync] ${conn.channel} (id ${conn.id}) fail: ${e.message}`);
      }
      // Gap between connections — give Meta some breathing room.
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  (async () => {
    try {
      await bootstrap.seedFromEnv();
    } catch (e) {
      console.warn(`[bootstrap] .env seed failed: ${e.message}`);
    }
    try {
      await autoSyncIfEmpty();
    } catch (e) {
      console.warn(`[auto-sync] fail: ${e.message}`);
    }
  })();

  const app = express();
  app.disable('x-powered-by');
  // Gzip JSON/JS/CSS - on slow internet this cuts the response size by
  // 70-80% (a 75KB conversation list becomes ~10KB). SSE (text/event-stream)
  // is unaffected because it is not compressible.
  app.use(compression());
  // Meta webhooks land here for all three channels.
  // Mounted BEFORE express.json so we can capture the raw body for HMAC verification.
  app.use('/webhook', webhookRouter);

  app.use(express.json());

  // Public media files (Meta fetches attachment URLs server-side on our behalf).
  app.use('/uploads', express.static(config.uploadDir));

  // Agent API
  app.use('/api', apiRouter);

  // Realtime push to the inbox (Server-Sent Events)
  app.get('/api/stream', stream);

  // Live privacy policy page (used for Meta App verification)
  app.get('/privacy-policy', (_req, res) => {
    res.send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Privacy Policy</title>
<style>
  body{font-family:'Segoe UI',system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;color:#111827;line-height:1.6}
  h1{color:#4f46e5;margin-bottom:4px}
  h2{font-size:1.05rem;margin-top:28px}
  p{font-size:0.95rem;color:#374151}
  .muted{color:#6b7280;font-size:0.9rem}
</style>
</head>
<body>
  <h1>Privacy Policy</h1>
  <p class="muted">Effective date: ${new Date().toISOString().slice(0, 10)}</p>

  <p>This Privacy Policy explains how our customer support service collects and uses information when
  you contact us through Meta Messenger, Instagram or WhatsApp.</p>

  <h2>Information we collect</h2>
  <p>When you message our page, we receive the content of your message, your display name, and a unique
  user identifier assigned to you by the messaging platform. We use this only to reply and provide
  support.</p>

  <h2>How we use it</h2>
  <p>We use your messages solely to respond to your enquiries and manage customer support
  conversations. We do not sell or share your personal data with third parties.</p>

  <h2>Data retention</h2>
  <p>Conversation records are kept for internal support purposes and deleted upon request or after they
  are no longer needed.</p>

  <h2>Your rights</h2>
  <p>You may ask us to show, correct or delete the data we hold about you at any time by messaging our
  page or contacting our support team.</p>

  <h2>Contact</h2>
  <p>For any privacy questions, message our page directly and we will assist you.</p>
</body>
</html>`);
  });

  // Serve the built React app, if present
  const clientDist = path.join(__dirname, '..', 'client', 'dist');
  if (fs.existsSync(clientDist)) {
    // Vite filenames include a hash (index-ABC123.js), so assets can be
    // cached for 1 year - on repeat visits the bundle is not downloaded again.
    // index.html is not cached so deploys show up immediately.
    const assetsDir = path.join(clientDist, 'assets');
    if (fs.existsSync(assetsDir)) {
      app.use('/assets', express.static(assetsDir, { maxAge: '1y', immutable: true }));
    }
    app.use(express.static(clientDist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/webhook')) return next();
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  function printStatus() {
    const conns = db.listConnections();
    console.log('[server] UI connections:');
    if (!conns.length) {
      console.log('  (none - add from Channels page)');
    } else {
      for (const c of conns) {
        const state = c.enabled ? (c.has_token ? 'active' : 'MISSING TOKEN') : 'disabled';
        console.log(`  - [${c.channel}] ${c.name} (id ${c.id}) -> ${state}`);
      }
    }
    console.log('[server] .env fallback tokens:');
    console.log(`  - Facebook: ${config.pageAccessToken ? 'configured' : 'not set'}`);
    console.log(`  - Instagram: ${config.igAccessToken ? 'configured' : 'not set'}`);
    console.log(`  - WhatsApp: ${config.waAccessToken ? 'configured' : 'not set'}`);
  }

  app.listen(config.port, () => {
    console.log(`[server] ZEUS inbox running on http://localhost:${config.port}`);
    console.log(`[server] Webhook URL:   http://<your-public-host>/webhook`);
    printStatus();
  });

  // Keep working even without .env (on deploy), after config has loaded
  process.on('SIGHUP', printStatus);
}

main().catch((e) => {
  console.error('[server] fatal:', e);
  process.exit(1);
});
