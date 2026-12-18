import db from '../db/localDb';
import { getActiveUserId } from './syncService';
import { normalizeUserId, isUsableUserId } from '../db/userScope';
import { buildBackupEnvelope, verifyBackupEnvelope, BACKUP_COLLECTIONS } from './backupFormat';
import { validateReconciliation } from './localRestoreService';

/**
 * Phase 3D — Offline Export Availability.
 *
 * Builds the SAME authoritative `daily-ledger-backup` envelope that the server
 * export produces (server/services/backupFormat.js) directly from the local
 * IndexedDB (Dexie) store — so a user can download a complete, verified backup
 * with NO server connection. It reuses the Phase 3C client format mirror
 * (`backupFormat.js`) and its validators (`localRestoreService.js`) rather than
 * defining a second, divergent backup shape.
 *
 * Guarantees
 * ----------
 *  1. Scoped strictly to the authenticated active user. An unresolvable
 *     identity fails closed (`NO_ACTIVE_USER`) — an ownerless export is never
 *     produced.
 *  2. Read-only: the snapshot is taken inside a Dexie read-only transaction and
 *     only ever reads `transactions`/`accounts`/`tools` for the owner. Financial
 *     records, the `syncQueue`, `syncConflicts`, notifications and sync state are
 *     never touched.
 *  3. Complete: the envelope carries every required collection (collections with
 *     no local table are present as empty arrays), all soft-deleted (tombstone)
 *     rows, and every stored field — including revision and ledger metadata — so
 *     deletions and ledger state can be reproduced.
 *  4. No secrets: credentials, sessions, refresh/invite tokens and vault
 *     encryption keys are never stored locally and are never exported; vault
 *     items are preserved only as opaque client-side ciphertext.
 *  5. Verified: the generated envelope is checked with the authoritative
 *     checksum/format validation (`verifyBackupEnvelope`) before it is returned,
 *     so a truncated or malformed backup can never be handed to the user.
 *
 * Explicitly out of scope: any server change, schema migration, deletion
 * propagation policy, merge, or deployment.
 */

export const EXPORT_SOURCE = 'local';

// Collections the offline store actually persists. The remaining backup
// collections (`balanceLedger`, `deviceSyncState`, `uploadReceipts`,
// `legacySnapshotWrites`) have no local IndexedDB table, so they are exported as
// empty arrays — the envelope stays contract-complete and body-free rather than
// fabricated.
const LOCAL_TABLES = Object.freeze(['transactions', 'accounts', 'tools']);

class LocalExportError extends Error {
  constructor(message, code, { status = 400, details = null } = {}) {
    super(message);
    this.name = 'LocalExportError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/**
 * Resolve the export owner: an explicit id, else the active user. Returns null
 * when no usable identity can be established (fail-closed).
 * @param {unknown} explicitUserId
 * @returns {string|null}
 */
export function resolveExportOwner(explicitUserId) {
  const owner = normalizeUserId(explicitUserId ?? getActiveUserId());
  return isUsableUserId(owner) ? owner : null;
}

/**
 * Read the active user's locally stored financial records as a single read-only
 * snapshot. Includes soft-deleted rows so a backup can reproduce deletions.
 * @param {string} owner
 * @returns {Promise<object>} `{ <collection>: rows[] }` for every backup collection
 */
export async function readLocalSnapshot(owner) {
  const data = {};
  await db.transaction('r', db.transactions, db.accounts, db.tools, async () => {
    for (const collection of LOCAL_TABLES) {
      // `toArray()` here is deliberately NOT the `getScopedRecords` helper: an
      // export must include tombstones, and it must never mutate anything.
      data[collection] = await db[collection].where('userId').equals(owner).toArray();
    }
  });
  for (const collection of BACKUP_COLLECTIONS) {
    if (!Array.isArray(data[collection])) data[collection] = [];
  }
  return data;
}

/**
 * Build the authoritative backup envelope from the local IndexedDB store for the
 * active user.
 *
 * @param {object} [options]
 * @param {unknown} [options.userId] explicit owner (defaults to the active user)
 * @param {string|null} [options.userEmail]
 * @param {string} [options.exportedAt] injectable snapshot time (tests)
 * @param {string} [options.snapshotId] injectable snapshot id (tests)
 * @returns {Promise<object>} the verified envelope
 */
export async function buildLocalBackupEnvelope({ userId, userEmail = null, exportedAt, snapshotId } = {}) {
  const owner = resolveExportOwner(userId);
  if (!owner) {
    throw new LocalExportError('No active user identity — cannot export local data', 'NO_ACTIVE_USER', {
      status: 401,
    });
  }

  const data = await readLocalSnapshot(owner);

  const envelope = await buildBackupEnvelope({
    source: EXPORT_SOURCE,
    userId: owner,
    userEmail,
    data,
    exportedAt,
    snapshotId,
  });

  // Fail closed on the authoritative checksum/format validation: a backup that
  // does not verify must never be handed to the user as if it were sound.
  const verified = await verifyBackupEnvelope(envelope);
  if (!verified.valid) {
    throw new LocalExportError('Generated backup failed integrity verification', 'EXPORT_INTEGRITY_FAILED', {
      status: 500,
      details: { reason: verified.reason },
    });
  }

  // The offline store does not persist `BalanceLedger` events, so a
  // ledger-derived account whose balance moved past its opening balance cannot
  // be reproduced here. Refuse rather than emit a backup a strict restore would
  // reject (and never fabricate ledger entries to make it "balance").
  const discrepancies = validateReconciliation(envelope);
  if (discrepancies.length) {
    throw new LocalExportError(
      'This device cannot export a complete backup for ledger-derived accounts while offline — export while online',
      'INCOMPLETE_LEDGER',
      {
        status: 409,
        details: { count: discrepancies.length, accounts: discrepancies.map((d) => d.accountLocalId).slice(0, 25) },
      }
    );
  }

  return envelope;
}

export { LocalExportError };
