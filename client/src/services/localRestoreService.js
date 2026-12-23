import db from '../db/localDb';
import { getActiveUserId } from './syncService';
import { normalizeUserId, isUsableUserId } from '../db/userScope';
import { verifyBackupEnvelope } from './backupFormat';
import { roundMoney, sumMoney, nearlyEqualMoney } from '../utils/money';

/**
 * Phase 3C — Offline Import/Restore Safety.
 *
 * Restores a validated, checksummed `daily-ledger-backup` envelope into the
 * local IndexedDB (Dexie) store — the offline counterpart of the Phase 3B
 * server restore (`server/services/restoreService.js`). The server remains the
 * authority for the cloud database; this module only ever writes LOCAL records
 * for the active user, and mirrors the server's validation and merge semantics
 * so an offline restore is never a blind, partial, or lossy write.
 *
 * Guarantees
 * ----------
 *  1. Validated FIRST, fail-closed: envelope format/schemaVersion/checksum
 *     (SHA-256 over the authoritative canonical JSON), required collections,
 *     record shape, uniqueness of stable ids, cross-record references and
 *     `ledger_derived` reconciliation are all checked before a single local
 *     write. A malformed, tampered, unsupported or inconsistent file is
 *     rejected and nothing changes.
 *  2. Identity-safe: the owner is the explicit user id or the active user; if
 *     no usable identity can be established the restore fails closed
 *     (`NO_ACTIVE_USER`) rather than writing ownerless/foreign rows.
 *  3. Merge by default: deduplicated by `(userId, localId)`, revision-aware (a
 *     newer LOCAL record is never overwritten) and non-destructive — records
 *     absent from the backup are preserved.
 *  4. Replace is opt-in and atomic: it requires `confirm: true`, deletes only
 *     the active user's `transactions`/`accounts`/`tools`, and runs inside ONE
 *     Dexie read-write transaction, so a failure rolls the whole thing back and
 *     never leaves a partially restored financial state.
 *  5. Nothing is silently dropped: `syncQueue`, `syncConflicts`, `notifications`
 *     and every other user's data are never deleted.
 *  6. A restored record is only marked `synced: true` when the caller can prove
 *     SERVER acceptance (`serverAccepted`); otherwise it is written `synced:
 *     false` and — unless it is a parked/baseline record — queued as a pending
 *     upload so an offline restore is not stranded.
 *
 * Explicitly out of scope: any server change, any change to offline-sync
 * behaviour, deletion propagation to other devices (needs the pending
 * offline-device reconciliation policy — `OFFLINE_DEVICE_POLICY_DECISION_REQUIRED`),
 * and resolving parked transactions.
 */

export const MERGE = 'merge';
export const REPLACE = 'replace';

// Collections Dexie actually stores locally (the backup carries more — ledger,
// deviceSyncState, receipts — which are validated but have no local table).
const LOCAL_COLLECTIONS = Object.freeze(['transactions', 'accounts', 'tools']);

// A record the server deliberately parked (durably stored, balance effect NOT
// applied). Such a record must never be re-driven by a restore — re-queuing it
// would ask the server to re-decide a parked write.
const PARKED_LEDGER_STATUS = 'pre_cutover_pending_review';

class LocalRestoreError extends Error {
  constructor(message, code, { status = 400, details = null } = {}) {
    super(message);
    this.name = 'LocalRestoreError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

// --- record vocabularies (mirror the server / Mongoose enums) --------------
const TX_TYPES = ['expense', 'income', 'bank', 'transfer'];
const ACCOUNT_TYPES = ['bank', 'mfs', 'cash', 'fdr', 'asset', 'other'];
const BALANCE_MODES = ['snapshot', 'ledger_derived', 'quarantined'];
const TOOL_TYPES = ['savings_goal', 'debt', 'repayment', 'bill', 'budget', 'checklist', 'todo', 'vault_item'];
const LEDGER_EVENT_TYPES = [
  'opening_balance',
  'income',
  'expense',
  'transfer_debit',
  'transfer_credit',
  'fee',
  'adjustment',
  'reversal',
];

// Fields that must match for two records to be considered the same content when
// their revision (or timestamp) is equal. Mirrors the server's
// EQUIVALENCE_FIELDS so equal-revision divergence is classified identically.
export const EQUIVALENCE_FIELDS = {
  accounts: [
    'localId', 'name', 'type', 'balance', 'institution', 'accountNumber', 'maturityDate',
    'notes', 'documentUrl', 'documentName', 'documentType', 'isDeleted', 'clientUpdatedAt',
    'revision', 'balanceMode', 'openingBalance', 'ledgerCutoverAt', 'ledgerSeq',
  ],
  transactions: [
    'localId', 'type', 'amount', 'category', 'account', 'toAccount', 'accountLocalId',
    'toAccountLocalId', 'date', 'note', 'receiptImage', 'isDeleted', 'clientUpdatedAt',
    'revision', 'ledgerStatus',
  ],
  tools: ['localId', 'toolType', 'data', 'isDeleted', 'clientUpdatedAt'],
};

// --- pure validation (mirrors server/services/restoreService.js) -----------

const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
const isNumberLike = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const isValidDate = (v) => v !== null && v !== undefined && !Number.isNaN(new Date(v).getTime());

export function validateShape(envelope) {
  const fields = [];

  envelope.transactions.forEach((t, i) => {
    if (!isNonEmptyString(t.localId)) fields.push(`transactions[${i}].localId`);
    if (!TX_TYPES.includes(t.type)) fields.push(`transactions[${i}].type`);
    if (!isNumberLike(t.amount)) fields.push(`transactions[${i}].amount`);
    if (!isValidDate(t.date)) fields.push(`transactions[${i}].date`);
  });

  envelope.accounts.forEach((a, i) => {
    if (!isNonEmptyString(a.localId)) fields.push(`accounts[${i}].localId`);
    if (!isNonEmptyString(a.name)) fields.push(`accounts[${i}].name`);
    if (!ACCOUNT_TYPES.includes(a.type)) fields.push(`accounts[${i}].type`);
    if (!isNumberLike(a.balance)) fields.push(`accounts[${i}].balance`);
    if (a.balanceMode !== null && a.balanceMode !== undefined && !BALANCE_MODES.includes(a.balanceMode)) {
      fields.push(`accounts[${i}].balanceMode`);
    }
    if (a.openingBalance !== null && a.openingBalance !== undefined && !isNumberLike(a.openingBalance)) {
      fields.push(`accounts[${i}].openingBalance`);
    }
  });

  envelope.tools.forEach((tool, i) => {
    if (!isNonEmptyString(tool.localId)) fields.push(`tools[${i}].localId`);
    if (!TOOL_TYPES.includes(tool.toolType)) fields.push(`tools[${i}].toolType`);
  });

  envelope.balanceLedger.forEach((ev, i) => {
    if (!isNonEmptyString(ev.eventId)) fields.push(`balanceLedger[${i}].eventId`);
    if (!isNonEmptyString(ev.idempotencyKey)) fields.push(`balanceLedger[${i}].idempotencyKey`);
    if (!isNonEmptyString(ev.accountLocalId)) fields.push(`balanceLedger[${i}].accountLocalId`);
    if (!LEDGER_EVENT_TYPES.includes(ev.eventType)) fields.push(`balanceLedger[${i}].eventType`);
    if (!isNumberLike(ev.delta)) fields.push(`balanceLedger[${i}].delta`);
    if (!isNumberLike(ev.seq)) fields.push(`balanceLedger[${i}].seq`);
  });

  envelope.deviceSyncState.forEach((d, i) => {
    if (!isNonEmptyString(d.deviceId)) fields.push(`deviceSyncState[${i}].deviceId`);
  });

  envelope.uploadReceipts.forEach((r, i) => {
    if (!isNonEmptyString(r.localId)) fields.push(`uploadReceipts[${i}].localId`);
    if (!isNumberLike(r.txRevision)) fields.push(`uploadReceipts[${i}].txRevision`);
  });

  envelope.legacySnapshotWrites.forEach((w, i) => {
    if (!isNonEmptyString(w.localId)) fields.push(`legacySnapshotWrites[${i}].localId`);
  });

  return fields;
}

export function validateUniqueness(envelope) {
  const problems = [];
  const unique = (rows, keyFn, label) => {
    const seen = new Set();
    rows.forEach((row, i) => {
      const key = keyFn(row);
      if (key === undefined || key === null) return;
      if (seen.has(key)) problems.push({ collection: label, index: i, key: String(key) });
      else seen.add(key);
    });
  };
  unique(envelope.transactions, (t) => t.localId, 'transactions');
  unique(envelope.accounts, (a) => a.localId, 'accounts');
  unique(envelope.tools, (t) => t.localId, 'tools');
  unique(envelope.balanceLedger, (e) => e.idempotencyKey, 'balanceLedger');
  unique(envelope.balanceLedger, (e) => e.eventId, 'balanceLedger:eventId');
  unique(envelope.uploadReceipts, (r) => `${r.localId}\u0000${r.txRevision}`, 'uploadReceipts');
  unique(envelope.deviceSyncState, (d) => d.deviceId, 'deviceSyncState');
  unique(envelope.legacySnapshotWrites, (w) => w.localId, 'legacySnapshotWrites');
  return problems;
}

export function validateReferences(envelope) {
  const accountIds = new Set(envelope.accounts.map((a) => String(a.localId)));
  const txIds = new Set(envelope.transactions.map((t) => String(t.localId)));
  const problems = [];
  envelope.balanceLedger.forEach((ev, i) => {
    if (!accountIds.has(String(ev.accountLocalId))) {
      problems.push({ index: i, reason: 'unresolved-account', accountLocalId: ev.accountLocalId });
    }
    if (ev.txLocalId !== null && ev.txLocalId !== undefined && !txIds.has(String(ev.txLocalId))) {
      problems.push({ index: i, reason: 'unresolved-transaction', txLocalId: ev.txLocalId });
    }
  });
  return problems;
}

// A ledger_derived account's balance is `openingBalance + Σ(delta)` (mirrors
// services/balanceAuditService). A snapshot that fails this is internally
// inconsistent and must never be applied. The sum is unrounded and rounded once;
// the comparison tolerates sub-cent binary drift.
export function validateReconciliation(envelope) {
  const byAccount = new Map();
  for (const ev of envelope.balanceLedger) {
    const key = String(ev.accountLocalId);
    if (!byAccount.has(key)) byAccount.set(key, []);
    byAccount.get(key).push(ev);
  }
  const discrepancies = [];
  for (const acc of envelope.accounts) {
    if (acc.balanceMode !== 'ledger_derived') continue;
    const events = byAccount.get(String(acc.localId)) || [];
    const ledgerSum = sumMoney(events.map((e) => e.delta));
    const expected = roundMoney((Number(acc.openingBalance) || 0) + ledgerSum);
    if (!nearlyEqualMoney(expected, acc.balance)) {
      discrepancies.push({
        accountLocalId: acc.localId,
        storedBalance: Number(acc.balance),
        expectedBalance: expected,
        diff: roundMoney(Number(acc.balance) - expected),
      });
    }
  }
  return discrepancies;
}

/**
 * Validate a backup envelope against the owner. Throws a LocalRestoreError
 * (never writes anything) on the first failed contract.
 * @param {object} envelope
 * @param {{ userId?: unknown }} options
 * @returns {Promise<{ ok: true }>}
 */
export async function validateLocalRestore(envelope, { userId } = {}) {
  const verified = await verifyBackupEnvelope(envelope);
  if (!verified.valid) {
    throw new LocalRestoreError('Backup failed integrity verification', 'INVALID_BACKUP', {
      details: { reason: verified.reason },
    });
  }

  if (envelope.userId === null || envelope.userId === undefined) {
    throw new LocalRestoreError('Backup has no owning user', 'OWNERSHIP_MISMATCH', { status: 403 });
  }
  if (userId !== null && userId !== undefined && String(envelope.userId) !== String(userId)) {
    throw new LocalRestoreError('Backup belongs to a different user', 'OWNERSHIP_MISMATCH', { status: 403 });
  }

  for (const collection of ['transactions', 'accounts', 'tools', 'balanceLedger', 'deviceSyncState', 'uploadReceipts', 'legacySnapshotWrites']) {
    if (!Array.isArray(envelope[collection])) {
      throw new LocalRestoreError(`Backup is missing the "${collection}" collection`, 'MISSING_COLLECTION', {
        details: { collection },
      });
    }
  }

  const shapeFields = validateShape(envelope);
  if (shapeFields.length) {
    throw new LocalRestoreError('Backup contains malformed records', 'INVALID_RECORDS', {
      details: { count: shapeFields.length, fields: shapeFields.slice(0, 25) },
    });
  }

  const duplicates = validateUniqueness(envelope);
  if (duplicates.length) {
    throw new LocalRestoreError('Backup contains duplicate stable identifiers', 'DUPLICATE_RECORDS', {
      details: { count: duplicates.length, records: duplicates.slice(0, 25) },
    });
  }

  const references = validateReferences(envelope);
  if (references.length) {
    throw new LocalRestoreError('Backup contains unresolved record references', 'UNRESOLVED_REFERENCES', {
      details: { count: references.length, problems: references.slice(0, 25) },
    });
  }

  const discrepancies = validateReconciliation(envelope);
  if (discrepancies.length) {
    throw new LocalRestoreError('Balance ledger does not reconcile with account balances', 'LEDGER_INCONSISTENCY', {
      details: { count: discrepancies.length, discrepancies: discrepancies.slice(0, 25) },
    });
  }

  return { ok: true };
}

// --- canonical comparison (equal-revision divergence detection) ------------

function normalizeValue(value) {
  if (value === undefined) return null;
  if (value === true) return 1;
  if (value === false) return 0;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = normalizeValue(value[key]);
    return out;
  }
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? value : d.toISOString();
  }
  return value;
}

export function recordsEquivalent(a, b, fields) {
  const project = (record) => {
    const out = {};
    for (const field of fields) out[field] = normalizeValue(record ? record[field] : undefined);
    return JSON.stringify(out);
  };
  return project(a) === project(b);
}

// --- outcome accounting ----------------------------------------------------

const MAX_DETAILS = 50;

function newBucket() {
  return { inserted: 0, updated: 0, unchanged: 0, skippedNewer: 0, conflicts: 0 };
}

function newOutcome(mode) {
  const outcome = { mode };
  for (const collection of LOCAL_COLLECTIONS) outcome[collection] = newBucket();
  outcome.details = { conflicts: [], skippedNewer: [] };
  outcome.totals = { inserted: 0, updated: 0, unchanged: 0, skippedNewer: 0, conflicts: 0 };
  return outcome;
}

function pushCapped(list, entry) {
  if (list.length < MAX_DETAILS) list.push(entry);
}

function finalizeTotals(outcome) {
  const totals = { inserted: 0, updated: 0, unchanged: 0, skippedNewer: 0, conflicts: 0 };
  for (const collection of LOCAL_COLLECTIONS) {
    const bucket = outcome[collection];
    totals.inserted += bucket.inserted;
    totals.updated += bucket.updated;
    totals.unchanged += bucket.unchanged;
    totals.skippedNewer += bucket.skippedNewer;
    totals.conflicts += bucket.conflicts;
  }
  outcome.totals = totals;
  return outcome;
}

// Drop server-managed keys and force ownership/local flags onto the record.
function sanitizeLocal(record, owner, serverAccepted, prior) {
  const { _id, __v, ...rest } = record;
  void _id;
  void __v;
  const revision = Number(record.revision);
  return {
    ...rest,
    userId: owner,
    localId: String(record.localId),
    isDeleted: record.isDeleted ? 1 : 0,
    synced: serverAccepted === true,
    baseRevision: Number.isFinite(revision) ? revision : (prior?.baseRevision ?? null),
  };
}

const isParked = (record) => record.ledgerStatus === PARKED_LEDGER_STATUS;

// --- Dexie apply -----------------------------------------------------------

async function deleteUserRows(owner, tableName) {
  const keys = await db[tableName].where('userId').equals(owner).primaryKeys();
  if (keys.length > 0) await db[tableName].bulkDelete(keys);
}

// Revision-ordered collections (transactions, accounts): newer revision wins,
// equal revision is either identical (unchanged) or a conflict, older is never
// allowed to overwrite the local copy.
async function applyRevisioned({ owner, envelope, collection, outcome, serverAccepted, pendingUploads }) {
  const existing = await db[collection].where('userId').equals(owner).toArray();
  const byLocalId = new Map(existing.map((r) => [String(r.localId), r]));
  const bucket = outcome[collection];
  const writes = [];
  const fields = EQUIVALENCE_FIELDS[collection];

  for (const record of envelope[collection]) {
    const key = String(record.localId);
    const prior = byLocalId.get(key);
    const doc = sanitizeLocal(record, owner, serverAccepted, prior);
    const incomingRevision = Number(record.revision) || 1;

    if (!prior) {
      writes.push(doc);
      bucket.inserted += 1;
      if (pendingUploads) pendingUploads.push({ entity: collection, localId: doc.localId, isDeleted: doc.isDeleted, record });
      continue;
    }

    const localRevision = Number(prior.revision) || 1;
    if (incomingRevision > localRevision) {
      writes.push(doc);
      bucket.updated += 1;
      if (pendingUploads) pendingUploads.push({ entity: collection, localId: doc.localId, isDeleted: doc.isDeleted, record });
    } else if (incomingRevision === localRevision) {
      if (recordsEquivalent(prior, doc, fields)) bucket.unchanged += 1;
      else {
        bucket.conflicts += 1;
        pushCapped(outcome.details.conflicts, { collection, localId: record.localId, reason: 'equal-revision-divergent' });
      }
    } else {
      bucket.skippedNewer += 1;
      pushCapped(outcome.details.skippedNewer, { collection, localId: record.localId, localRevision, incomingRevision });
    }
  }

  if (writes.length > 0) await db[collection].bulkPut(writes);
}

// Tools carry no revision authority: the client timestamp is the only ordering
// signal, and an older timestamp never overwrites a newer local row.
async function applyTools({ owner, envelope, outcome, serverAccepted, pendingUploads }) {
  const existing = await db.tools.where('userId').equals(owner).toArray();
  const byLocalId = new Map(existing.map((r) => [String(r.localId), r]));
  const bucket = outcome.tools;
  const writes = [];

  for (const record of envelope.tools) {
    const key = String(record.localId);
    const prior = byLocalId.get(key);
    const doc = sanitizeLocal(record, owner, serverAccepted, prior);

    if (!prior) {
      writes.push(doc);
      bucket.inserted += 1;
      if (pendingUploads) pendingUploads.push({ entity: 'tools', localId: doc.localId, isDeleted: doc.isDeleted, record });
      continue;
    }

    const incomingAt = record.clientUpdatedAt ? new Date(record.clientUpdatedAt).getTime() : 0;
    const localAt = prior.clientUpdatedAt ? new Date(prior.clientUpdatedAt).getTime() : 0;

    if (incomingAt > localAt) {
      writes.push(doc);
      bucket.updated += 1;
      if (pendingUploads) pendingUploads.push({ entity: 'tools', localId: doc.localId, isDeleted: doc.isDeleted, record });
    } else if (incomingAt === localAt) {
      if (recordsEquivalent(prior, doc, EQUIVALENCE_FIELDS.tools)) bucket.unchanged += 1;
      else {
        bucket.conflicts += 1;
        pushCapped(outcome.details.conflicts, { collection: 'tools', localId: record.localId, reason: 'equal-timestamp-divergent' });
      }
    } else {
      bucket.skippedNewer += 1;
      pushCapped(outcome.details.skippedNewer, { collection: 'tools', localId: record.localId });
    }
  }

  if (writes.length > 0) await db.tools.bulkPut(writes);
}

// A restored-but-unconfirmed row is queued for upload so an OFFLINE restore is
// never stranded. Parked records are deliberately NOT re-queued (re-driving a
// parked write would ask the server to re-decide it — out of scope).
async function enqueuePendingUploads(owner, pendingUploads) {
  for (const item of pendingUploads) {
    if (isParked(item.record)) continue;
    await db.syncQueue.where({ userId: owner, entity: item.entity, localId: item.localId }).delete();
    await db.syncQueue.add({
      userId: owner,
      entity: item.entity,
      localId: item.localId,
      operation: item.isDeleted ? 'delete' : 'upsert',
      retries: 0,
      createdAt: new Date(),
    });
  }
}

/**
 * Resolve the restore owner: an explicit id, else the active user. Returns null
 * when no usable identity can be established (fail-closed).
 * @param {unknown} explicitUserId
 * @returns {string|null}
 */
export function resolveRestoreOwner(explicitUserId) {
  const owner = normalizeUserId(explicitUserId ?? getActiveUserId());
  return isUsableUserId(owner) ? owner : null;
}

/**
 * Restore a validated backup into the local IndexedDB store for the active user.
 *
 * @param {object} options
 * @param {object} options.envelope the backup envelope (as downloaded)
 * @param {'merge'|'replace'} [options.mode]
 * @param {boolean} [options.confirm] required (true) for a destructive replace
 * @param {unknown} [options.userId] explicit owner (defaults to the active user)
 * @param {boolean} [options.serverAccepted] true only when the server has already
 *   accepted this backup — gates whether restored rows are marked `synced`
 * @returns {Promise<object>} explicit per-collection outcome
 */
export async function restoreLocalBackup({ envelope, mode = MERGE, confirm = false, userId, serverAccepted = false }) {
  const owner = resolveRestoreOwner(userId);
  if (!owner) {
    throw new LocalRestoreError('No active user identity — cannot restore local data', 'NO_ACTIVE_USER', {
      status: 401,
    });
  }

  await validateLocalRestore(envelope, { userId: owner });

  const resolvedMode = mode === REPLACE ? REPLACE : MERGE;
  if (resolvedMode === REPLACE && confirm !== true) {
    throw new LocalRestoreError('Replace mode is destructive and requires explicit confirmation', 'REPLACE_CONFIRMATION_REQUIRED', {
      details: { mode: REPLACE, required: 'confirm: true' },
    });
  }

  const outcome = newOutcome(resolvedMode);
  const pendingUploads = serverAccepted === true ? null : [];

  try {
    await db.transaction('rw', db.transactions, db.accounts, db.tools, db.syncQueue, async () => {
      if (resolvedMode === REPLACE) {
        // Delete only THIS user's local financial rows; syncQueue, syncConflicts,
        // notifications and every other user's data are preserved. The whole
        // delete+restore runs in one transaction, so a failure rolls it back.
        for (const tableName of LOCAL_COLLECTIONS) await deleteUserRows(owner, tableName);
      }

      await applyRevisioned({ owner, envelope, collection: 'transactions', outcome, serverAccepted, pendingUploads });
      await applyRevisioned({ owner, envelope, collection: 'accounts', outcome, serverAccepted, pendingUploads });
      await applyTools({ owner, envelope, outcome, serverAccepted, pendingUploads });

      if (pendingUploads && pendingUploads.length > 0) {
        await enqueuePendingUploads(owner, pendingUploads);
      }
    });
  } catch (err) {
    // Dexie has already aborted and rolled back the transaction.
    if (err && err.name === 'LocalRestoreError') throw err;
    throw new LocalRestoreError('Local restore failed and was rolled back', 'RESTORE_ROLLED_BACK', {
      status: 500,
      details: { cause: err && err.message ? err.message : String(err) },
    });
  }

  return finalizeTotals(outcome);
}

export { LocalRestoreError };
