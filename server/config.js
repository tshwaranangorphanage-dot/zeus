const path = require('node:path');

function loadEnv() {
  const envPath = path.join(__dirname, '..', '.env');
  try {
    if (typeof process.loadEnvFile === 'function') {
      process.loadEnvFile(envPath);
    }
  } catch {
    // .env does not exist - fall back to process.env only
  }
}
loadEnv();

const config = {
  port: parseInt(process.env.PORT || '4000', 10),
  verifyToken: process.env.VERIFY_TOKEN || 'zeus_verify_token',
  appId: process.env.APP_ID || process.env.META_APP_ID || '',
  appSecret: process.env.APP_SECRET || '',

  pageAccessToken: process.env.PAGE_ACCESS_TOKEN || '',
  pageId: process.env.PAGE_ID || '',
  igAccessToken: process.env.IG_ACCESS_TOKEN || '',
  igAccountId: process.env.IG_ACCOUNT_ID || '',
  // Optional: a separate Meta app that only has the Instagram product. Using
  // its App ID/Secret with an IGAA (Instagram Login) token keeps Instagram
  // working even if the Facebook app/page is restricted or suspended.
  igAppId: process.env.IG_APP_ID || process.env.INSTAGRAM_APP_ID || '',
  igAppSecret: process.env.IG_APP_SECRET || process.env.INSTAGRAM_APP_SECRET || '',
  // Optional: a verify token for the dedicated Instagram app's webhook. Falls
  // back to the shared VERIFY_TOKEN when not set.
  igVerifyToken: process.env.IG_VERIFY_TOKEN || '',
  waAccessToken: process.env.WA_ACCESS_TOKEN || '',
  waPhoneNumberId: process.env.WA_PHONE_NUMBER_ID || '',
  waOwnNumber: (process.env.WA_OWN_NUMBER || '').replace(/[^0-9]/g, ''),

  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  telegramAccountId: process.env.TELEGRAM_ACCOUNT_ID || '',

  graphVersion: process.env.GRAPH_VERSION || 'v21.0',

  uploadDir: process.env.UPLOAD_DIR
    ? (path.isAbsolute(process.env.UPLOAD_DIR)
        ? process.env.UPLOAD_DIR
        : path.resolve(__dirname, '..', process.env.UPLOAD_DIR))
    : path.join(__dirname, '..', 'data', 'uploads'),
  maxUploadBytes: parseInt(process.env.MAX_UPLOAD_BYTES || '26214400', 10),

  jwtSecret: process.env.JWT_SECRET || 'please_change_in_production',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',

  adminEmail: process.env.ADMIN_EMAIL || 'admin@zeus.local',
  adminPassword: process.env.ADMIN_PASSWORD || 'ChangeMe-Admin-123',
  adminName: process.env.ADMIN_NAME || 'Admin',

  // Owner is the top-level account - only owner can create/promote/demote admins.
  ownerEmail: process.env.OWNER_EMAIL || 'owner@zeus.com',
  ownerPassword: process.env.OWNER_PASSWORD || 'Zeus-9115',
  ownerName: process.env.OWNER_NAME || 'ZEUS Owner',

  dbFile: process.env.DB_FILE
    ? (path.isAbsolute(process.env.DB_FILE)
        ? process.env.DB_FILE
        : path.resolve(__dirname, '..', process.env.DB_FILE))
    : path.join(__dirname, '..', 'data', 'zeus.db'),

  backupDir: process.env.BACKUP_DIR
    ? (path.isAbsolute(process.env.BACKUP_DIR)
        ? process.env.BACKUP_DIR
        : path.resolve(__dirname, '..', process.env.BACKUP_DIR))
    : path.join(__dirname, '..', 'data', 'backups'),
  backupKeep: parseInt(process.env.BACKUP_KEEP || '10', 10),
};

module.exports = config;