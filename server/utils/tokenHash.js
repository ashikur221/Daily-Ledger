const crypto = require('node:crypto');

const DEFAULT_LEGACY_CUTOFF_ISO = '2026-12-07T00:00:00.000Z';
const HKDF_INFO = 'daily-ledger-refresh-grace-v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/**
 * Deterministic SHA-256 hex digest for refresh token storage and lookup.
 */
function hashToken(token) {
  if (typeof token !== 'string' || !token) {
    throw new Error('Token must be a non-empty string');
  }
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Resolve the 32-byte AES-256-GCM wrapping key for short-lived grace rotation cache.
 * Prefers REFRESH_GRACE_ENCRYPTION_KEY (64-char hex or base64 32 bytes),
 * falling back to HKDF-SHA256 derived from JWT_REFRESH_SECRET.
 */
function resolveGraceWrappingKey(env = process.env) {
  const explicit = typeof env.REFRESH_GRACE_ENCRYPTION_KEY === 'string'
    ? env.REFRESH_GRACE_ENCRYPTION_KEY.trim()
    : '';

  if (explicit) {
    let keyBuf;
    if (/^[0-9a-fA-F]{64}$/.test(explicit)) {
      keyBuf = Buffer.from(explicit, 'hex');
    } else {
      keyBuf = Buffer.from(explicit, 'base64');
    }
    if (keyBuf.length !== KEY_BYTES) {
      throw new Error('REFRESH_GRACE_ENCRYPTION_KEY must decode to exactly 32 bytes');
    }
    return keyBuf;
  }

  const refreshSecret = typeof env.JWT_REFRESH_SECRET === 'string' ? env.JWT_REFRESH_SECRET : '';
  if (!refreshSecret) {
    throw new Error('Missing REFRESH_GRACE_ENCRYPTION_KEY and JWT_REFRESH_SECRET');
  }

  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(refreshSecret, 'utf8'),
      Buffer.alloc(0),
      Buffer.from(HKDF_INFO, 'utf8'),
      KEY_BYTES
    )
  );
}

function buildGraceAad({ userId, fid, prevTokenHash }) {
  if (!userId || !fid || !prevTokenHash) {
    throw new Error('AAD requires userId, fid, and prevTokenHash');
  }
  return Buffer.from(`${String(userId)}:${String(fid)}:${String(prevTokenHash)}`, 'utf8');
}

/**
 * Encrypt a newly minted refresh token for short-lived (60s) concurrent-refresh recovery.
 * Format: ivB64:tagB64:ciphertextB64
 */
function encryptGraceToken(plaintextToken, aadContext, key) {
  if (typeof plaintextToken !== 'string' || !plaintextToken) {
    throw new Error('Plaintext token must be a non-empty string');
  }
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error('Invalid AES-256-GCM wrapping key');
  }

  const iv = crypto.randomBytes(IV_BYTES);
  const aad = buildGraceAad(aadContext);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);

  const encrypted = Buffer.concat([cipher.update(plaintextToken, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypt a grace-cached refresh token, verifying GCM auth tag and AAD binding.
 */
function decryptGraceToken(payload, aadContext, key) {
  if (typeof payload !== 'string' || !payload) {
    throw new Error('Invalid grace token payload');
  }
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error('Invalid AES-256-GCM wrapping key');
  }

  const parts = payload.split(':');
  if (parts.length !== 3 || parts.some((p) => !p)) {
    throw new Error('Malformed grace token payload');
  }

  const iv = Buffer.from(parts[0], 'base64');
  const tag = Buffer.from(parts[1], 'base64');
  const ciphertext = Buffer.from(parts[2], 'base64');

  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || ciphertext.length === 0) {
    throw new Error('Invalid grace token component lengths');
  }

  const aad = buildGraceAad(aadContext);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(tag);
  decipher.setAAD(aad);

  try {
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    throw new Error('Grace token decryption failed');
  }
}

/**
 * Parse and validate the static legacy refresh-token migration cutoff timestamp.
 * In production, LEGACY_REFRESH_CUTOFF_ISO must be explicitly configured.
 */
function getLegacyCutoffMs(
  rawIso = process.env.LEGACY_REFRESH_CUTOFF_ISO,
  nodeEnv = process.env.NODE_ENV
) {
  const trimmed = typeof rawIso === 'string' ? rawIso.trim() : '';
  if (!trimmed) {
    if (nodeEnv === 'production') {
      throw new Error('LEGACY_REFRESH_CUTOFF_ISO must be explicitly configured in production');
    }
    return Date.parse(DEFAULT_LEGACY_CUTOFF_ISO);
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error('Invalid LEGACY_REFRESH_CUTOFF_ISO timestamp');
  }
  return ms;
}

module.exports = {
  DEFAULT_LEGACY_CUTOFF_ISO,
  hashToken,
  resolveGraceWrappingKey,
  encryptGraceToken,
  decryptGraceToken,
  getLegacyCutoffMs,
};
