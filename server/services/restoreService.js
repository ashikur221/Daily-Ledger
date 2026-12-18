const mongoose = require('mongoose');
const Transaction = require('../models/Transaction');
const Account = require('../models/Account');
const Tool = require('../models/Tool');
const BalanceLedger = require('../models/BalanceLedger');
const DeviceSyncState = require('../models/DeviceSyncState');
const UploadReceipt = require('../models/UploadReceipt');
const LegacySnapshotWrite = require('../models/LegacySnapshotWrite');
const PreRestoreSnapshot = require('../models/PreRestoreSnapshot');
const { BACKUP_COLLECTIONS, buildBackupEnvelope, verifyBackupEnvelope } = require('./backupFormat');
const { roundMoney, sumMoney, nearlyEqualMoney } = require('./money');

/**
 * Phase 3B — Restore Data Integrity.
 *
 * The restore path is the ONLY place a backup file can mutate server state, so
 * it is deliberately pessimistic: everything is validated BEFORE anything is
 * written, every write happens inside a single MongoDB transaction, and any
 * failure rolls the whole thing back — a partially restored financial state is
 * never left behind.
 *
 * Guarantees
 * ----------
 *  1. Validated first: format, schemaVersion, checksum, manifest counts,
 *     ownership, required collections, per-record shape, uniqueness of
 *     user-scoped stable identifiers, record references and ledger/account
 *     reconciliation are all checked before a single write.
 *  2. Field-preserving: every financial field and its metadata survives —
 *     `balanceMode`, `openingBalance`, `ledgerCutoverAt`, revisions,
 *     `ledgerSeq`, `accountLocalId`/`toAccountLocalId`, `ledgerStatus`,
 *     tombstones (`isDeleted`) and ledger references.
 *  3. Ledger-consistent: `BalanceLedger` is restored together with accounts and
 *     transactions; a `ledger_derived` account's `balance`/`ledgerSeq` is
 *     always reconciled to `openingBalance + Σ(delta)` before the commit, so a
 *     restore can never persist an inconsistent Account/BalanceLedger pair.
 *  4. Merge by default: non-destructive, deduplicated by user-scoped stable id,
 *     revision-aware (a newer server revision is never overwritten), and it
 *     never deletes an existing record.
 *  5. Replace is opt-in and recoverable: it demands explicit confirmation and a
 *     verified, durably stored pre-restore snapshot taken earlier in the same
 *     transaction; if that snapshot cannot be produced or verified the replace
 *     aborts before deleting anything.
 *  6. Explicit outcomes: no `Promise.allSettled` "some succeeded" reporting —
 *     the result is a per-collection accounting of inserted/updated/unchanged/
 *     skipped/conflicted rows, and any failure is reported as a full rollback.
 *
 * Out of scope (Phase 3C): offline/local restore and syncQueue behaviour. This
 * module only ever talks to the server database.
 */

const MERGE = 'merge';
const REPLACE = 'replace';

class RestoreError extends Error {
  constructor(message, code, { status = 400, details = null } = {}) {
    super(message);
    this.name = 'RestoreError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

// --- record vocabularies (mirror the Mongoose schema enums) ----------------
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
// their revision (or timestamp) is equal. Curated so `_id`/timestamps cannot
// fabricate a false "divergence".
const EQUIVALENCE_FIELDS = {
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

// `Model.find()` returns a query in real Mongoose; the session/lean chain keeps
// the read pinned to the surrounding transaction.
async function readAll(Model, filter, session) {
  const query = Model.find(filter);
  const scoped = session ? query.session(session) : query;
  return scoped.lean();
}

function resolveModels(deps = {}) {
  return {
    transactions: deps.Transaction || Transaction,
    accounts: deps.Account || Account,
    tools: deps.Tool || Tool,
    balanceLedger: deps.BalanceLedger || BalanceLedger,
    deviceSyncState: deps.DeviceSyncState || DeviceSyncState,
    uploadReceipts: deps.UploadReceipt || UploadReceipt,
    legacySnapshotWrites: deps.LegacySnapshotWrite || LegacySnapshotWrite,
    preRestoreSnapshots: deps.PreRestoreSnapshot || PreRestoreSnapshot,
  };
}

// --- pure validation -------------------------------------------------------

const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
const isNumberLike = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const isValidDate = (v) => v !== null && v !== undefined && !Number.isNaN(new Date(v).getTime());

function validateShape(envelope) {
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

// Stable identifiers must be unique WITHIN the file so "deduplicate by stable
// identifier" is well defined and no record is silently lost.
function validateUniqueness(envelope) {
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

// Every ledger event must point at an account and (when present) a transaction
// that the same snapshot contains. The backup is a complete snapshot, so an
// unresolved reference means the file is damaged or incomplete.
function validateReferences(envelope) {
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

// Mirrors services/balanceAuditService: a ledger_derived account's balance is
// `openingBalance + Σ(delta)`. A snapshot that fails this is internally
// inconsistent and must never be applied. The sum is unrounded and rounded once;
// the comparison tolerates sub-cent binary drift.
function validateReconciliation(envelope) {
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
 * Validate a backup envelope against the authenticated user. Throws a
 * RestoreError (never writes anything) on the first failed contract.
 * @returns {{ ok: true }}
 */
function validateRestore(envelope, { userId } = {}) {
  const verified = verifyBackupEnvelope(envelope);
  if (!verified.valid) {
    throw new RestoreError('Backup failed integrity verification', 'INVALID_BACKUP', {
      details: { reason: verified.reason },
    });
  }

  if (envelope.userId === null || envelope.userId === undefined) {
    throw new RestoreError('Backup has no owning user', 'OWNERSHIP_MISMATCH', { status: 403 });
  }
  if (userId !== null && userId !== undefined && String(envelope.userId) !== String(userId)) {
    throw new RestoreError('Backup belongs to a different user', 'OWNERSHIP_MISMATCH', { status: 403 });
  }

  for (const collection of BACKUP_COLLECTIONS) {
    if (!Array.isArray(envelope[collection])) {
      throw new RestoreError(`Backup is missing the "${collection}" collection`, 'MISSING_COLLECTION', {
        details: { collection },
      });
    }
  }

  const shapeFields = validateShape(envelope);
  if (shapeFields.length) {
    throw new RestoreError('Backup contains malformed records', 'INVALID_RECORDS', {
      details: { count: shapeFields.length, fields: shapeFields.slice(0, 25) },
    });
  }

  const duplicates = validateUniqueness(envelope);
  if (duplicates.length) {
    throw new RestoreError('Backup contains duplicate stable identifiers', 'DUPLICATE_RECORDS', {
      details: { count: duplicates.length, records: duplicates.slice(0, 25) },
    });
  }

  const references = validateReferences(envelope);
  if (references.length) {
    throw new RestoreError('Backup contains unresolved record references', 'UNRESOLVED_REFERENCES', {
      details: { count: references.length, problems: references.slice(0, 25) },
    });
  }

  const discrepancies = validateReconciliation(envelope);
  if (discrepancies.length) {
    throw new RestoreError('Balance ledger does not reconcile with account balances', 'LEDGER_INCONSISTENCY', {
      details: { count: discrepancies.length, discrepancies: discrepancies.slice(0, 25) },
    });
  }

  return { ok: true };
}

// --- canonical comparison (equal-revision divergence detection) ------------

function normalizeValue(value) {
  if (value === undefined) return null;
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

function recordsEquivalent(a, b, fields) {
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
  for (const collection of BACKUP_COLLECTIONS) outcome[collection] = newBucket();
  outcome.reconciled = [];
  outcome.details = { conflicts: [], skippedNewer: [] };
  outcome.preRestoreSnapshotId = null;
  outcome.totals = { inserted: 0, updated: 0, unchanged: 0, skippedNewer: 0, conflicts: 0 };
  return outcome;
}

function resetOutcome(outcome) {
  for (const collection of BACKUP_COLLECTIONS) outcome[collection] = newBucket();
  outcome.reconciled = [];
  outcome.details = { conflicts: [], skippedNewer: [] };
  outcome.preRestoreSnapshotId = null;
  outcome.totals = { inserted: 0, updated: 0, unchanged: 0, skippedNewer: 0, conflicts: 0 };
}

function pushCapped(list, entry) {
  if (list.length < MAX_DETAILS) list.push(entry);
}

function finalizeTotals(outcome) {
  const totals = { inserted: 0, updated: 0, unchanged: 0, skippedNewer: 0, conflicts: 0 };
  for (const collection of BACKUP_COLLECTIONS) {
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

// Drop server-managed keys so a re-import never tries to reuse a foreign _id,
// and force ownership onto the authenticated user.
function sanitize(record, userId) {
  const { _id, __v, ...rest } = record;
  void _id;
  void __v;
  return { ...rest, userId };
}

// --- apply helpers ---------------------------------------------------------

async function applyAccounts({ userId, envelope, session, models, outcome }) {
  const applied = new Set();
  const existing = await readAll(models.accounts, { userId }, session);
  const byLocalId = new Map(existing.map((r) => [String(r.localId), r]));

  for (const record of envelope.accounts) {
    const key = String(record.localId);
    const prior = byLocalId.get(key);
    const doc = sanitize(record, userId);
    const incomingRevision = Number(record.revision) || 1;

    if (!prior) {
      await models.accounts.create([doc], { session });
      outcome.accounts.inserted += 1;
      byLocalId.set(key, doc);
      applied.add(key);
      continue;
    }

    const serverRevision = Number(prior.revision) || 1;
    if (incomingRevision > serverRevision) {
      await models.accounts.updateOne({ userId, localId: record.localId }, { $set: doc }, { session });
      outcome.accounts.updated += 1;
      byLocalId.set(key, doc);
      applied.add(key);
    } else if (incomingRevision === serverRevision) {
      if (recordsEquivalent(prior, doc, EQUIVALENCE_FIELDS.accounts)) {
        outcome.accounts.unchanged += 1;
      } else {
        outcome.accounts.conflicts += 1;
        pushCapped(outcome.details.conflicts, { collection: 'accounts', localId: record.localId, reason: 'equal-revision-divergent' });
      }
      applied.add(key);
    } else {
      outcome.accounts.skippedNewer += 1;
      pushCapped(outcome.details.skippedNewer, { collection: 'accounts', localId: record.localId, serverRevision, incomingRevision });
    }
  }

  return applied;
}

async function applyRevisioned({ userId, envelope, collection, model, fields, session, outcome, appliedSet }) {
  const existing = await readAll(model, { userId }, session);
  const byLocalId = new Map(existing.map((r) => [String(r.localId), r]));
  const bucket = outcome[collection];

  for (const record of envelope[collection]) {
    const key = String(record.localId);
    const prior = byLocalId.get(key);
    const doc = sanitize(record, userId);
    const incomingRevision = Number(record.revision) || 1;

    if (!prior) {
      await model.create([doc], { session });
      bucket.inserted += 1;
      byLocalId.set(key, doc);
      continue;
    }

    const serverRevision = Number(prior.revision) || 1;
    if (incomingRevision > serverRevision) {
      await model.updateOne({ userId, localId: record.localId }, { $set: doc }, { session });
      bucket.updated += 1;
      byLocalId.set(key, doc);
    } else if (incomingRevision === serverRevision) {
      if (recordsEquivalent(prior, doc, fields)) bucket.unchanged += 1;
      else {
        bucket.conflicts += 1;
        pushCapped(outcome.details.conflicts, { collection, localId: record.localId, reason: 'equal-revision-divergent' });
      }
    } else {
      bucket.skippedNewer += 1;
      pushCapped(outcome.details.skippedNewer, { collection, localId: record.localId, serverRevision, incomingRevision });
    }
  }

  void appliedSet;
}

async function applyTools({ userId, envelope, session, models, outcome }) {
  const existing = await readAll(models.tools, { userId }, session);
  const byLocalId = new Map(existing.map((r) => [String(r.localId), r]));
  const bucket = outcome.tools;

  for (const record of envelope.tools) {
    const key = String(record.localId);
    const prior = byLocalId.get(key);
    const doc = sanitize(record, userId);

    if (!prior) {
      await models.tools.create([doc], { session });
      bucket.inserted += 1;
      byLocalId.set(key, doc);
      continue;
    }

    // Tools carry no revision authority; the client timestamp is the only
    // ordering signal, and an older timestamp never overwrites a newer row.
    const incomingAt = record.clientUpdatedAt ? new Date(record.clientUpdatedAt).getTime() : 0;
    const serverAt = prior.clientUpdatedAt ? new Date(prior.clientUpdatedAt).getTime() : 0;

    if (incomingAt > serverAt) {
      await models.tools.updateOne({ userId, localId: record.localId }, { $set: doc }, { session });
      bucket.updated += 1;
      byLocalId.set(key, doc);
    } else if (incomingAt === serverAt) {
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
}

// BalanceLedger is an immutable audit log: events are only ever ADDED, keyed by
// (userId, idempotencyKey)/(userId, eventId). Re-importing is a no-op, and a
// missing event is restored even when its account document is otherwise
// untouched, so the ledger history is never silently dropped.
async function applyLedger({ userId, envelope, session, models, outcome }) {
  const existing = await readAll(models.balanceLedger, { userId }, session);
  const byKey = new Set(existing.map((e) => e.idempotencyKey));
  const byEvent = new Set(existing.map((e) => e.eventId));
  const bucket = outcome.balanceLedger;

  const accounts = await readAll(models.accounts, { userId }, session);
  const accountIdByLocalId = new Map(accounts.map((a) => [String(a.localId), a._id]));
  const touched = new Set();

  for (const record of envelope.balanceLedger) {
    if (byKey.has(record.idempotencyKey) || byEvent.has(record.eventId)) {
      bucket.unchanged += 1;
      continue;
    }
    const doc = sanitize(record, userId);
    doc.accountId = accountIdByLocalId.get(String(record.accountLocalId)) || null;
    await models.balanceLedger.create([doc], { session });
    byKey.add(record.idempotencyKey);
    byEvent.add(record.eventId);
    bucket.inserted += 1;
    touched.add(String(record.accountLocalId));
  }

  return touched;
}

async function applyDeviceSyncState({ userId, envelope, session, models, outcome }) {
  const existing = await readAll(models.deviceSyncState, { userId }, session);
  const byDevice = new Map(existing.map((r) => [String(r.deviceId), r]));
  const bucket = outcome.deviceSyncState;

  for (const record of envelope.deviceSyncState) {
    const key = String(record.deviceId);
    const prior = byDevice.get(key);
    const doc = sanitize(record, userId);

    if (!prior) {
      await models.deviceSyncState.create([doc], { session });
      bucket.inserted += 1;
      byDevice.set(key, doc);
      continue;
    }

    const incomingAck = Number(record.ackSeq) || 0;
    const serverAck = Number(prior.ackSeq) || 0;
    if (incomingAck > serverAck) {
      await models.deviceSyncState.updateOne({ userId, deviceId: record.deviceId }, { $set: doc }, { session });
      bucket.updated += 1;
      byDevice.set(key, doc);
    } else if (incomingAck === serverAck) {
      bucket.unchanged += 1;
    } else {
      bucket.skippedNewer += 1;
    }
  }
}

async function applyUploadReceipts({ userId, envelope, session, models, outcome }) {
  const existing = await readAll(models.uploadReceipts, { userId }, session);
  const seen = new Set(existing.map((r) => `${r.localId}\u0000${r.txRevision}`));
  const bucket = outcome.uploadReceipts;

  for (const record of envelope.uploadReceipts) {
    const key = `${record.localId}\u0000${record.txRevision}`;
    if (seen.has(key)) {
      bucket.unchanged += 1;
      continue;
    }
    await models.uploadReceipts.create([sanitize(record, userId)], { session });
    seen.add(key);
    bucket.inserted += 1;
  }
}

// Legacy snapshot refusals are a durable audit trail: an existing row is never
// overwritten or re-opened by a restore.
async function applyLegacySnapshotWrites({ userId, envelope, session, models, outcome }) {
  const existing = await readAll(models.legacySnapshotWrites, { userId }, session);
  const seen = new Set(existing.map((r) => String(r.localId)));
  const bucket = outcome.legacySnapshotWrites;

  for (const record of envelope.legacySnapshotWrites) {
    const key = String(record.localId);
    if (seen.has(key)) {
      bucket.unchanged += 1;
      continue;
    }
    await models.legacySnapshotWrites.create([sanitize(record, userId)], { session });
    seen.add(key);
    bucket.inserted += 1;
  }
}

// After the merge, make every ledger_derived account that the restore touched
// internally consistent again: balance = openingBalance + Σ(delta), ledgerSeq =
// max(seq). For a clean round-trip this reproduces the exported values exactly;
// in a merge it repairs any drift introduced by combining two histories.
async function reconcileTouchedAccounts({ userId, session, models, outcome, touchedAccounts }) {
  if (touchedAccounts.size === 0) return;
  const accounts = await readAll(models.accounts, { userId }, session);
  const ledger = await readAll(models.balanceLedger, { userId }, session);

  const byAccount = new Map();
  for (const ev of ledger) {
    const key = String(ev.accountLocalId);
    if (!byAccount.has(key)) byAccount.set(key, []);
    byAccount.get(key).push(ev);
  }

  for (const account of accounts) {
    const key = String(account.localId);
    if (account.balanceMode !== 'ledger_derived' || !touchedAccounts.has(key)) continue;

    const events = byAccount.get(key) || [];
    const ledgerSum = sumMoney(events.map((e) => e.delta));
    const expectedBalance = roundMoney((Number(account.openingBalance) || 0) + ledgerSum);
    const expectedSeq = events.reduce((max, e) => Math.max(max, Number(e.seq) || 0), 0);

    // Repair only a real discrepancy; sub-cent binary drift is inside tolerance
    // and must not churn the record.
    if (!nearlyEqualMoney(Number(account.balance), expectedBalance) || Number(account.ledgerSeq || 0) !== expectedSeq) {
      const from = { balance: Number(account.balance), ledgerSeq: Number(account.ledgerSeq || 0) };
      await models.accounts.updateOne(
        { userId, localId: account.localId },
        { $set: { balance: expectedBalance, ledgerSeq: expectedSeq } },
        { session }
      );
      pushCapped(outcome.reconciled, {
        accountLocalId: account.localId,
        from,
        to: { balance: expectedBalance, ledgerSeq: expectedSeq },
      });
    }
  }
}

// --- pre-restore safety snapshot -------------------------------------------

async function capturePreRestoreSnapshot({ userId, session, models, envelope }) {
  if (!models.preRestoreSnapshots || typeof models.preRestoreSnapshots.create !== 'function') {
    throw new RestoreError('Pre-restore safety snapshot storage is unavailable', 'RECOVERY_NOT_GUARANTEED', {
      status: 500,
    });
  }

  const data = {};
  for (const collection of BACKUP_COLLECTIONS) {
    data[collection] = await readAll(models[collection], { userId }, session);
  }

  const captured = buildBackupEnvelope({ source: 'server', userId, userEmail: null, data });
  const verified = verifyBackupEnvelope(captured);
  if (!verified.valid) {
    throw new RestoreError('Pre-restore safety snapshot could not be verified', 'RECOVERY_NOT_GUARANTEED', {
      status: 500,
      details: { reason: verified.reason },
    });
  }

  await models.preRestoreSnapshots.create(
    [
      {
        userId,
        snapshotId: captured.snapshotId,
        mode: REPLACE,
        checksum: captured.manifest.checksum,
        counts: captured.counts,
        envelope: captured,
      },
    ],
    { session }
  );

  void envelope;
  return captured.snapshotId;
}

// --- public API ------------------------------------------------------------

/**
 * Restore a validated backup for a user inside one atomic transaction.
 *
 * @param {object} options
 * @param {unknown} options.userId authenticated owner
 * @param {object} options.envelope the backup envelope (as exported)
 * @param {'merge'|'replace'} [options.mode]
 * @param {boolean} [options.confirm] required (true) for a destructive replace
 * @param {object} [options.deps] model doubles for tests
 * @returns {Promise<object>} explicit per-collection outcome
 */
async function restoreBackup({ userId, envelope, mode = MERGE, confirm = false, deps = {} }) {
  validateRestore(envelope, { userId });

  const resolvedMode = mode === REPLACE ? REPLACE : MERGE;
  if (resolvedMode === REPLACE && confirm !== true) {
    throw new RestoreError('Replace mode is destructive and requires explicit confirmation', 'REPLACE_CONFIRMATION_REQUIRED', {
      details: { mode: REPLACE, required: 'confirm: true' },
    });
  }

  const models = resolveModels(deps);
  const conn = deps.mongoose || mongoose;
  const canTransaction = Boolean(deps.mongoose) || (conn.connection && conn.connection.readyState === 1);
  if (!canTransaction || typeof conn.startSession !== 'function') {
    // A non-transactional restore could be interrupted and left half-applied.
    throw new RestoreError('Restore requires a transactional database connection', 'TRANSACTION_UNAVAILABLE', {
      status: 503,
    });
  }

  const outcome = newOutcome(resolvedMode);
  const session = await conn.startSession();

  try {
    await session.withTransaction(async () => {
      // withTransaction may retry the callback; never accumulate across attempts.
      resetOutcome(outcome);

      if (resolvedMode === REPLACE) {
        // Capture + verify a recoverable safety copy BEFORE deleting anything.
        outcome.preRestoreSnapshotId = await capturePreRestoreSnapshot({ userId, session, models, envelope });
        for (const collection of BACKUP_COLLECTIONS) {
          await models[collection].deleteMany({ userId }, { session });
        }
      }

      const touchedAccounts = new Set();

      const appliedAccounts = await applyAccounts({ userId, envelope, session, models, outcome });
      for (const localId of appliedAccounts) touchedAccounts.add(localId);

      await applyRevisioned({
        userId, envelope, collection: 'transactions', model: models.transactions,
        fields: EQUIVALENCE_FIELDS.transactions, session, outcome,
      });
      await applyTools({ userId, envelope, session, models, outcome });
      const ledgerTouched = await applyLedger({ userId, envelope, session, models, outcome });
      for (const localId of ledgerTouched) touchedAccounts.add(localId);
      await applyDeviceSyncState({ userId, envelope, session, models, outcome });
      await applyUploadReceipts({ userId, envelope, session, models, outcome });
      await applyLegacySnapshotWrites({ userId, envelope, session, models, outcome });

      await reconcileTouchedAccounts({ userId, session, models, outcome, touchedAccounts });
    });
  } catch (err) {
    // The transaction has already rolled back: report an explicit, whole
    // failure rather than a silent partial success.
    if (err && err.name === 'RestoreError') throw err;
    throw new RestoreError('Restore failed and was rolled back', 'RESTORE_ROLLED_BACK', {
      status: 500,
      details: { cause: err && err.message ? err.message : String(err) },
    });
  } finally {
    if (session && typeof session.endSession === 'function') {
      try {
        await session.endSession();
      } catch {
        /* ignore */
      }
    }
  }

  return finalizeTotals(outcome);
}

module.exports = {
  MERGE,
  REPLACE,
  RestoreError,
  validateRestore,
  validateShape,
  validateUniqueness,
  validateReferences,
  validateReconciliation,
  recordsEquivalent,
  restoreBackup,
  EQUIVALENCE_FIELDS,
};
