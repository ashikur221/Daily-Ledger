const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const User = require('../models/User');
const {
  DEFAULT_LEGACY_CUTOFF_ISO,
  hashToken,
  resolveGraceWrappingKey,
  encryptGraceToken,
  decryptGraceToken,
  getLegacyCutoffMs,
} = require('../utils/tokenHash');

test('hashToken produces deterministic 64-char SHA-256 hex digest and rejects empty input', () => {
  const h1 = hashToken('sample-refresh-token');
  const h2 = hashToken('sample-refresh-token');
  assert.equal(h1, h2);
  assert.equal(h1.length, 64);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.throws(() => hashToken(''), /non-empty string/);
  assert.throws(() => hashToken(null), /non-empty string/);
});

test('AES-256-GCM encryptGraceToken/decryptGraceToken round trip succeeds with valid key and AAD', () => {
  const key = resolveGraceWrappingKey({ JWT_REFRESH_SECRET: 'test-refresh-secret-value' });
  const aad = { userId: 'u1', fid: 'fid-1', prevTokenHash: hashToken('old-rt') };
  const encrypted = encryptGraceToken('new-rt-jwt-value', aad, key);

  assert.equal(encrypted.split(':').length, 3);
  assert.equal(encrypted.includes('new-rt-jwt-value'), false);

  const decrypted = decryptGraceToken(encrypted, aad, key);
  assert.equal(decrypted, 'new-rt-jwt-value');
});

test('decryptGraceToken rejects wrong key, wrong AAD, and tampered ciphertext', () => {
  const key1 = resolveGraceWrappingKey({ JWT_REFRESH_SECRET: 'secret-one' });
  const key2 = resolveGraceWrappingKey({ JWT_REFRESH_SECRET: 'secret-two' });
  const aad = { userId: 'u1', fid: 'fid-1', prevTokenHash: hashToken('old-rt') };
  const encrypted = encryptGraceToken('new-rt-jwt-value', aad, key1);

  assert.throws(() => decryptGraceToken(encrypted, aad, key2), /decryption failed/);
  assert.throws(() => decryptGraceToken(encrypted, { ...aad, userId: 'u2' }, key1), /decryption failed/);
  assert.throws(() => decryptGraceToken(encrypted, { ...aad, fid: 'fid-2' }, key1), /decryption failed/);
  assert.throws(() => decryptGraceToken(encrypted, { ...aad, prevTokenHash: 'other' }, key1), /decryption failed/);

  const parts = encrypted.split(':');
  const tamperedCt = Buffer.from(parts[2], 'base64');
  tamperedCt[0] ^= 0xff;
  const tamperedPayload = `${parts[0]}:${parts[1]}:${tamperedCt.toString('base64')}`;
  assert.throws(() => decryptGraceToken(tamperedPayload, aad, key1), /decryption failed/);
});

test('resolveGraceWrappingKey prefers REFRESH_GRACE_ENCRYPTION_KEY and rejects invalid key config', () => {
  const hexKey = crypto.randomBytes(32).toString('hex');
  const resolvedHex = resolveGraceWrappingKey({ REFRESH_GRACE_ENCRYPTION_KEY: hexKey });
  assert.equal(resolvedHex.length, 32);

  const b64Key = crypto.randomBytes(32).toString('base64');
  const resolvedB64 = resolveGraceWrappingKey({ REFRESH_GRACE_ENCRYPTION_KEY: b64Key });
  assert.equal(resolvedB64.length, 32);

  assert.throws(() => resolveGraceWrappingKey({ REFRESH_GRACE_ENCRYPTION_KEY: 'too-short' }), /32 bytes/);
  assert.throws(() => resolveGraceWrappingKey({}), /Missing/);
});

test('getLegacyCutoffMs enforces explicit config in production and deterministic default in dev/test', () => {
  assert.equal(getLegacyCutoffMs(undefined, 'development'), Date.parse(DEFAULT_LEGACY_CUTOFF_ISO));
  assert.equal(
    getLegacyCutoffMs('2026-12-10T12:00:00.000Z', 'production'),
    Date.parse('2026-12-10T12:00:00.000Z')
  );
  assert.throws(() => getLegacyCutoffMs(undefined, 'production'), /explicitly configured in production/);
  assert.throws(() => getLegacyCutoffMs('   ', 'production'), /explicitly configured in production/);
  assert.throws(() => getLegacyCutoffMs('not-a-valid-date', 'production'), /Invalid LEGACY_REFRESH_CUTOFF_ISO/);
});

test('User sessions schema validates required fields', () => {
  const validUser = new User({
    name: 'Session User',
    email: 'session@example.com',
    passwordHash: '$2b$12$hash',
    sessions: [
      {
        fid: 'fid-1',
        tokenHash: hashToken('rt-1'),
        expiresAt: new Date(Date.now() + 86400000),
      },
    ],
  });
  assert.equal(validUser.validateSync(), undefined);

  const invalidUser = new User({
    name: 'Invalid Session User',
    email: 'invalid@example.com',
    passwordHash: '$2b$12$hash',
    sessions: [{ fid: 'fid-only' }],
  });
  const err = invalidUser.validateSync();
  assert.ok(err, 'Expected Mongoose validation error for missing tokenHash and expiresAt');
});
