const crypto = require('node:crypto');
const { v4: uuidv4 } = require('uuid');

/**
 * Phase 3-0 — Authoritative Backup Format & Safety Contract (server side).
 *
 * This module is the SINGLE source of truth for the Daily Ledger backup
 * envelope. Both the server export endpoint and any future restore path must
 * build/validate backups through here so the format can never diverge again
 * (previously the server emitted `version: '2.0'` and the client emitted
 * `version: '3.0'` — two incompatible shapes).
 *
 * Envelope (flat JSON, top-level collection arrays):
 *   {
 *     format: 'daily-ledger-backup',
 *     schemaVersion: 1,
 *     snapshotId: '<uuid v4>',            // unique per export
 *     exportedAt: '<ISO-8601>',           // snapshot time
 *     source: 'server' | 'local',
 *     userId, userEmail,
 *     counts: { <collection>: <n>, ... }, // manifest counts, must match arrays
 *     excluded: { collections: [...], note }, // always-excluded sensitive data
 *     manifest: { algorithm:'sha256', canonicalization, checksum },
 *     transactions, accounts, tools,      // top-level so legacy import still reads them
 *     balanceLedger, deviceSyncState, uploadReceipts, legacySnapshotWrites
 *   }
 *
 * Integrity: `manifest.checksum` is the SHA-256 (hex) of the canonical JSON of
 * the envelope WITHOUT the `manifest` object. Canonical JSON is
 * `json-sorted-keys-v1`: the value is round-tripped through JSON (so Date ->
 * ISO string, ObjectId -> hex string, exactly what the downloaded file shows),
 * then every object's keys are recursively sorted, then serialized. Any
 * truncation or mutation of the payload changes the checksum, so damage is never
 * silent.
 *
 * Compatibility rules:
 *   - A reader MUST reject an envelope whose `format` is not
 *     `daily-ledger-backup` or whose `schemaVersion` is not understood.
 *   - `schemaVersion` is a monotonically increasing integer. Adding an OPTIONAL
 *     top-level collection is backwards compatible and does NOT bump it;
 *     changing the meaning/type of an existing field, or making a new field
 *     required, DOES bump it.
 *   - `counts` and `checksum` are advisory to a reader: a mismatch means the
 *     file is damaged and the restore must refuse it (Phase 3B), never proceed
 *     partially.
 *
 * Non-destructive restore principles (enforced in Phase 3B, declared here):
 *   1. Merge is the default; a wholesale replace is opt-in and MUST be preceded
 *      by an automatic safety snapshot of current data.
 *   2. A backup carries soft-deleted rows and its `checksum`; a restore must not
 *      fabricate deletions or resolve parked/pending records.
 *   3. No restore may write a `BalanceLedger`/`Account.balance` pair that is
 *      internally inconsistent.
 *
 * Sensitive data / vault-key exclusions (NEVER exported):
 *   - `users` document and every credential field on it: `passwordHash`,
 *     `sessions`, `refreshTokens`, `previousRefreshToken`, `refreshToken`,
 *     `refreshTokenUpdatedAt`, `inviteToken`.
 *   - Vault encryption KEYS. Vault items are stored as client-side AES-256-GCM
 *     ciphertext (see client/src/utils/cryptoVault.js); the key never leaves the
 *     device and is never persisted server-side, so a backup can only ever
 *     contain opaque ciphertext. Restoring vault items without the original key
 *     is impossible by design.
 *   - Note: `transactions[].receiptImage` (inline base64) IS user data and is
 *     included, but it is sensitive PII and must be handled as such.
 */

const BACKUP_FORMAT = 'daily-ledger-backup';
const BACKUP_SCHEMA_VERSION = 1;
const CHECKSUM_ALGORITHM = 'sha256';
const CANONICALIZATION = 'json-sorted-keys-v1';

// User-owned financial records + required audit/sync metadata. Order is stable;
// it is the canonical ordering used for `counts`.
const BACKUP_COLLECTIONS = Object.freeze([
  'transactions',
  'accounts',
  'tools',
  'balanceLedger',
  'deviceSyncState',
  'uploadReceipts',
  'legacySnapshotWrites',
]);

// Documented, always-excluded sensitive data. These are listed in the envelope
// so a reader can see exactly what a backup will never contain.
const EXCLUDED_COLLECTIONS = Object.freeze([
  'users',
  'users.passwordHash',
  'users.sessions',
  'users.refreshTokens',
  'users.previousRefreshToken',
  'users.refreshToken',
  'users.inviteToken',
  'vaultEncryptionKeys',
]);

const EXCLUDED_NOTE =
  'Credentials (passwords, sessions, refresh tokens, invite tokens) and vault encryption keys are never exported. Vault items are stored as client-side ciphertext only.';

// Round-trip through JSON so the canonical form matches exactly what a consumer
// reads from the downloaded file (Date -> ISO string, ObjectId -> hex string).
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

function canonicalJson(value) {
  return JSON.stringify(canonicalize(toPlain(value)));
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

// The checksum covers everything except `manifest`, so the stored checksum can
// never depend on itself.
function checksumContent(envelope) {
  const { manifest, ...rest } = envelope;
  void manifest;
  return rest;
}

function computeChecksum(envelope) {
  return sha256Hex(canonicalJson(checksumContent(envelope)));
}

/**
 * Build the authoritative backup envelope.
 * @param {{ source: string, userId?: unknown, userEmail?: string|null, data?: object }} input
 * @returns {object} the envelope (with a freshly computed checksum)
 */
function buildBackupEnvelope({ source, userId, userEmail, data }) {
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
    snapshotId: uuidv4(),
    exportedAt: new Date().toISOString(),
    source: source || 'server',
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
    // keeps working; new collections are additive.
    ...normalized,
  };

  envelope.manifest.checksum = computeChecksum(envelope);
  return envelope;
}

/**
 * Validate an envelope's structure, checksum and manifest counts. Returns a
 * result object (never throws) so callers can fail closed without a partial
 * restore.
 * @param {object} envelope
 * @returns {{ valid: boolean, reason?: string }}
 */
function verifyBackupEnvelope(envelope) {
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
  const expected = computeChecksum(envelope);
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

module.exports = {
  BACKUP_FORMAT,
  BACKUP_SCHEMA_VERSION,
  CHECKSUM_ALGORITHM,
  CANONICALIZATION,
  BACKUP_COLLECTIONS,
  EXCLUDED_COLLECTIONS,
  EXCLUDED_NOTE,
  canonicalJson,
  sha256Hex,
  buildBackupEnvelope,
  verifyBackupEnvelope,
};
