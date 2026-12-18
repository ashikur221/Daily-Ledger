/**
 * Phase 3C — Client-side mirror of the authoritative backup format contract.
 *
 * The server owns the format (server/services/backupFormat.js). This module is a
 * faithful PORT of its pure, dependency-free parts so the offline (IndexedDB)
 * restore path can verify a backup file WITHOUT trusting it and WITHOUT a round
 * trip to the server. It MUST stay in lock-step with the server module: the
 * format string, schema version, canonicalization label and (critically) the
 * SHA-256-over-canonical-JSON checksum algorithm must be byte-for-byte
 * identical, or a legitimate backup would be rejected offline. The client test
 * suite pins these constants against the server source (`batch3cLocalRestore`).
 *
 * Envelope (flat JSON, top-level collection arrays):
 *   {
 *     format: 'daily-ledger-backup',
 *     schemaVersion: 1,
 *     snapshotId, exportedAt, source, userId, userEmail,
 *     counts: { <collection>: <n> },        // must match the arrays
 *     excluded: { collections, note },
 *     manifest: { algorithm: 'sha256', canonicalization: 'json-sorted-keys-v1', checksum },
 *     transactions, accounts, tools, balanceLedger, deviceSyncState,
 *     uploadReceipts, legacySnapshotWrites
 *   }
 *
 * Integrity: `manifest.checksum` is the SHA-256 (hex) of the canonical JSON of
 * the envelope WITHOUT the `manifest` object — canonical JSON is
 * `json-sorted-keys-v1` (round-trip through JSON, then recursively sort every
 * object's keys, array order preserved). Any truncation or mutation changes the
 * checksum, so a damaged file is never applied.
 */

export const BACKUP_FORMAT = 'daily-ledger-backup';
export const BACKUP_SCHEMA_VERSION = 1;
export const CHECKSUM_ALGORITHM = 'sha256';
export const CANONICALIZATION = 'json-sorted-keys-v1';

// User-owned financial records + required audit/sync metadata. Order is stable
// and MUST match the server's BACKUP_COLLECTIONS.
export const BACKUP_COLLECTIONS = Object.freeze([
  'transactions',
  'accounts',
  'tools',
  'balanceLedger',
  'deviceSyncState',
  'uploadReceipts',
  'legacySnapshotWrites',
]);

// Documented, always-excluded sensitive data. Listed in the envelope so a reader
// can see exactly what a backup never contains. MUST match the server.
export const EXCLUDED_COLLECTIONS = Object.freeze([
  'users',
  'users.passwordHash',
  'users.sessions',
  'users.refreshTokens',
  'users.previousRefreshToken',
  'users.refreshToken',
  'users.inviteToken',
  'vaultEncryptionKeys',
]);

export const EXCLUDED_NOTE =
  'Credentials (passwords, sessions, refresh tokens, invite tokens) and vault encryption keys are never exported. Vault items are stored as client-side ciphertext only.';

// Round-trip through JSON so the canonical form matches exactly what a consumer
// reads from the downloaded file (Date -> ISO string, no `undefined`).
function toPlain(value) {
  return JSON.parse(JSON.stringify(value));
}

// json-sorted-keys-v1: recursively sort object keys for a deterministic byte
// sequence; array order is preserved (record order is significant).
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(toPlain(value)));
}

/**
 * SHA-256 (lowercase hex) of a UTF-8 string via the Web Crypto API.
 * Throws when `crypto.subtle` is unavailable so a backup can never be silently
 * trusted: the restore path turns that into a fail-closed rejection.
 * @param {string} input
 * @returns {Promise<string>}
 */
export async function sha256Hex(input) {
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (!cryptoObj || !cryptoObj.subtle || typeof cryptoObj.subtle.digest !== 'function') {
    throw new Error('SHA-256 (crypto.subtle) is unavailable in this environment');
  }
  const bytes = new TextEncoder().encode(input);
  const digest = await cryptoObj.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// The checksum covers everything except `manifest`, so it can never depend on
// itself.
function checksumContent(envelope) {
  const { manifest, ...rest } = envelope;
  void manifest;
  return rest;
}

export async function computeChecksum(envelope) {
  return sha256Hex(canonicalJson(checksumContent(envelope)));
}

/**
 * Validate an envelope's structure, checksum and manifest counts. Never throws —
 * returns a result object so callers can fail closed without a partial restore.
 * @param {object} envelope
 * @returns {Promise<{ valid: boolean, reason?: string }>}
 */
export async function verifyBackupEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { valid: false, reason: 'not-an-object' };
  }
  if (envelope.format !== BACKUP_FORMAT) {
    return { valid: false, reason: 'format-mismatch' };
  }
  if (envelope.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    return { valid: false, reason: 'schema-version-mismatch' };
  }
  if (!envelope.manifest || typeof envelope.manifest.checksum !== 'string' || !envelope.manifest.checksum) {
    return { valid: false, reason: 'missing-checksum' };
  }
  let expected;
  try {
    expected = await computeChecksum(envelope);
  } catch {
    return { valid: false, reason: 'crypto-unavailable' };
  }
  if (expected !== envelope.manifest.checksum) {
    return { valid: false, reason: 'checksum-mismatch' };
  }
  for (const collection of BACKUP_COLLECTIONS) {
    const rows = Array.isArray(envelope[collection]) ? envelope[collection] : [];
    if (!envelope.counts || envelope.counts[collection] !== rows.length) {
      return { valid: false, reason: `count-mismatch:${collection}` };
    }
  }
  return { valid: true };
}

// A unique per-export label. Cryptographically random when the platform exposes
// `crypto.randomUUID` (browsers in a secure context, Node); otherwise a v4 built
// from `crypto.getRandomValues`. It is a non-secret identifier, never a key.
function newSnapshotId() {
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID();
  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') cryptoObj.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Build the authoritative backup envelope, mirroring the server's
 * `buildBackupEnvelope`. Same format/`schemaVersion`/`counts`/`excluded`/
 * `manifest`, so an envelope produced here (online OR offline) is byte-
 * verifiable by both the client mirror and the server contract.
 *
 * `exportedAt`/`snapshotId` are injectable for deterministic tests; in normal
 * use they default to "now" and a fresh random id.
 *
 * @param {{ source?: string, userId?: unknown, userEmail?: string|null, data?: object, exportedAt?: string, snapshotId?: string }} input
 * @returns {Promise<object>} the envelope (with a freshly computed checksum)
 */
export async function buildBackupEnvelope({ source, userId, userEmail, data, exportedAt, snapshotId } = {}) {
  const normalized = {};
  const counts = {};
  for (const collection of BACKUP_COLLECTIONS) {
    const rows = data && Array.isArray(data[collection]) ? data[collection] : [];
    normalized[collection] = rows;
    counts[collection] = rows.length;
  }

  const envelope = {
    format: BACKUP_FORMAT,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    snapshotId: snapshotId || newSnapshotId(),
    exportedAt: exportedAt || new Date().toISOString(),
    source: source || 'local',
    userId: userId === null || userId === undefined ? null : String(userId),
    userEmail: userEmail || null,
    counts,
    excluded: { collections: [...EXCLUDED_COLLECTIONS], note: EXCLUDED_NOTE },
    manifest: {
      algorithm: CHECKSUM_ALGORITHM,
      canonicalization: CANONICALIZATION,
      checksum: '',
    },
    // Data arrays are top-level so the legacy import (`req.body.transactions`)
    // keeps working; collections without a local table remain empty arrays.
    ...normalized,
  };

  envelope.manifest.checksum = await computeChecksum(envelope);
  return envelope;
}
