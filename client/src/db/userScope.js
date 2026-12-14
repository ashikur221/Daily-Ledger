/**
 * Pure, dependency-free user identity & ownership primitives for the local
 * (IndexedDB/Dexie) layer.
 *
 * These helpers are intentionally free of any Dexie/React/browser imports so the
 * behavioral contract can be exercised directly by unit tests without an
 * IndexedDB runtime. The database layer (localDb.js) and the auth layer
 * (AuthContext.jsx) consume them so identity handling lives in one place.
 */

// Records whose owner cannot be established are quarantined: kept in the database
// for safety, but never exposed to any user.
export const QUARANTINED_USER_ID = '__quarantined__';

// Persisted identity keys. These are owned by AuthContext; this module only reads
// them to re-establish identity on a cold/offline start. They are deliberately
// declared here (and not in localDb.js) so the DB layer never parses auth state.
// NOTE: OFFLINE_VERIFIER_STORAGE_KEY is declared for reference only — it is a
// password-verification credential (see utils/offlineAuth.js) and is NEVER used
// to resolve an identity, so a signed-out session cannot re-bind a stale user.
export const AUTH_STORAGE_KEY = 'daily_ledger_auth';
export const ACTIVE_USER_STORAGE_KEY = 'daily_ledger_active_user_id';
export const OFFLINE_VERIFIER_STORAGE_KEY = 'daily_ledger_offline_verifier';

/**
 * Normalize an arbitrary id value to a trimmed, non-empty string or null.
 * @param {unknown} userId
 * @returns {string|null}
 */
export function normalizeUserId(userId) {
  if (userId === null || userId === undefined) return null;
  const value = typeof userId === 'string' ? userId.trim() : String(userId).trim();
  return value ? value : null;
}

/**
 * True when `userId` can be used to scope reads/writes: present and not the
 * quarantine sentinel. Everything else fails closed.
 * @param {unknown} userId
 * @returns {boolean}
 */
export function isUsableUserId(userId) {
  const norm = normalizeUserId(userId);
  return Boolean(norm) && norm !== QUARANTINED_USER_ID;
}

function readStoredId(storage, key, extract) {
  if (!storage || typeof storage.getItem !== 'function') return null;
  let raw;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return normalizeUserId(extract(raw));
  } catch {
    return null;
  }
}

/**
 * Resolve the active user id from persisted authentication state so offline /
 * cold-start scoped reads are bound before any component reads data.
 * Returns null (fail closed) when no usable identity can be established.
 * @param {{ getItem?: (key: string) => string|null }|null|undefined} storage
 * @returns {string|null}
 */
export function resolvePersistedUserId(storage) {
  const candidates = [
    // 1. Remembered login session (daily_ledger_auth.user._id). Present only while
    //    a real session exists; removed on logout.
    readStoredId(storage, AUTH_STORAGE_KEY, (raw) => {
      const parsed = JSON.parse(raw);
      return parsed?.user?._id || parsed?.user?.id || null;
    }),
    // 2. Directly persisted active user id — written on a successful
    //    login/register and cleared on logout.
    readStoredId(storage, ACTIVE_USER_STORAGE_KEY, (raw) => raw),
  ];

  // The offline verifier is intentionally NOT consulted: it is a password
  // credential, not proof of an authenticated session, so a signed-out cold
  // startup must fail closed instead of re-binding the previous user. Offline
  // login binds identity through the explicit verifyOfflinePassword() path.
  return candidates.find((id) => isUsableUserId(id)) || null;
}

/**
 * A record is visible to a user only when the user identity is usable, the record
 * is not soft-deleted, and the record is owned by exactly that user.
 * @param {object|null|undefined} record
 * @param {unknown} userId
 * @returns {boolean}
 */
export function isRecordVisibleToUser(record, userId) {
  if (!isUsableUserId(userId)) return false;
  if (!record || typeof record !== 'object') return false;
  if (record.isDeleted) return false;
  const owner = normalizeUserId(record.userId);
  return Boolean(owner) && owner === normalizeUserId(userId) && owner !== QUARANTINED_USER_ID;
}

/**
 * Filter a set of records down to the active user's visible records.
 * @param {object[]} records
 * @param {unknown} userId
 * @returns {object[]}
 */
export function scopeRecords(records, userId) {
  if (!Array.isArray(records)) return [];
  return records.filter((record) => isRecordVisibleToUser(record, userId));
}

/**
 * Stamp a brand-new user-owned record with the active user id.
 * Fails closed by throwing when no usable identity is bound, so ownership is
 * never silently left empty.
 * @param {object} record
 * @param {unknown} userId
 * @returns {object}
 */
export function stampOwnership(record, userId) {
  if (!isUsableUserId(userId)) {
    throw new Error('Cannot write user-owned data without an active user identity.');
  }
  return { ...record, userId: normalizeUserId(userId) };
}

/**
 * Preserve the original owner when updating an existing record so ownership can
 * never be reassigned through an update path or stale local state.
 * @param {object} updatedRecord
 * @param {object|null|undefined} originalRecord
 * @returns {object}
 */
export function preserveOwnership(updatedRecord, originalRecord) {
  const owner = normalizeUserId(originalRecord?.userId);
  if (!owner || owner === QUARANTINED_USER_ID) {
    throw new Error('Cannot update a record without a valid owner.');
  }
  return { ...updatedRecord, userId: owner };
}

/**
 * Migration predicate for the v2 -> v3 upgrade. Quarantines records without a
 * usable owner (preserving them, never assigning a wrong user) and back-fills the
 * revision baseline used by the sync protocol.
 * @param {object} record
 * @param {{ withRevision?: boolean }} [options]
 * @returns {object}
 */
export function migrateRecordOwnership(record, { withRevision = false } = {}) {
  if (!isUsableUserId(record?.userId)) {
    record.userId = QUARANTINED_USER_ID;
  }
  if (withRevision && record.baseRevision === undefined) {
    record.baseRevision = typeof record.revision === 'number' ? record.revision : null;
  }
  return record;
}
