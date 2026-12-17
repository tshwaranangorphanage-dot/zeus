const crypto = require('node:crypto');
const config = require('../config');

// Storing access tokens as plain text in the DB is unsafe - the SQLite file
// can be copied by anyone. So we encrypt with AES-256-GCM, deriving the key
// from JWT_SECRET (if JWT_SECRET changes, old data can no longer be decrypted,
// so it must be kept stable in production).
const KEY = crypto
  .createHash('sha256')
  .update(config.jwtSecret || 'zeus')
  .digest();

const VERSION = 'v1';

// Output layout: v1:<iv hex>:<authTag hex>:<ciphertext hex>
function encrypt(plain) {
  if (plain === null || plain === undefined || plain === '') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const encrypted = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return [
    VERSION,
    iv.toString('hex'),
    cipher.getAuthTag().toString('hex'),
    encrypted.toString('hex'),
  ].join(':');
}

function decrypt(payload) {
  if (!payload) return null;
  const parts = String(payload).split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(parts[1], 'hex'));
    decipher.setAuthTag(Buffer.from(parts[2], 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(parts[3], 'hex')), decipher.final()]).toString('utf8');
  } catch (err) {
    // JWT_SECRET changed or the data is corrupt
    console.warn('[crypto] decrypt failed:', err.message);
    return null;
  }
}

// Never show the full token in the UI - only the first/last characters.
function mask(value, { head = 8, tail = 4 } = {}) {
  if (!value) return null;
  const s = String(value);
  if (s.length <= head + tail) return '••••';
  return `${s.slice(0, head)}••••${s.slice(-tail)}`;
}

module.exports = { encrypt, decrypt, mask };
