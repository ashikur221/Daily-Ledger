const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Transaction = require('../models/Transaction');
const Account = require('../models/Account');
const Tool = require('../models/Tool');
const BalanceLedger = require('../models/BalanceLedger');
const DeviceSyncState = require('../models/DeviceSyncState');
const UploadReceipt = require('../models/UploadReceipt');
const LegacySnapshotWrite = require('../models/LegacySnapshotWrite');
const adminController = require('../controllers/adminController');
const {
  verifyBackupEnvelope,
  buildBackupEnvelope,
  BACKUP_FORMAT,
  BACKUP_SCHEMA_VERSION,
  BACKUP_COLLECTIONS,
} = require('../services/backupFormat');

/**
 * Phase 3A — Backup export completeness & integrity.
 *
 * Rule under test: the export endpoint emits the single authoritative envelope
 * (format + schemaVersion + snapshotId + exportedAt + counts + sha256 checksum)
 * containing EVERY user-owned financial record and its audit/sync metadata,
 * including soft-deleted (tombstone) rows, scoped to exactly the authenticated
 * user, with sensitive credentials/vault keys never included. A large payload is
 * exported complete — any truncation would break the checksum/counts rather than
 * pass silently.
 *
 * Runs with in-memory model stubs only (no MongoDB, no replica set).
 */

const oid = () => new mongoose.Types.ObjectId();

const COLLECTION_MODELS = {
  transactions: Transaction,
  accounts: Account,
  tools: Tool,
  balanceLedger: BalanceLedger,
  deviceSyncState: DeviceSyncState,
  uploadReceipts: UploadReceipt,
  legacySnapshotWrites: LegacySnapshotWrite,
};

const emptyData = () => ({
  transactions: [],
  accounts: [],
  tools: [],
  balanceLedger: [],
  deviceSyncState: [],
  uploadReceipts: [],
  legacySnapshotWrites: [],
});

const makeRes = () => {
  const out = { statusCode: 200, headers: {}, body: null };
  out.res = {
    status(code) {
      out.statusCode = code;
      return out.res;
    },
    setHeader(key, value) {
      out.headers[key] = value;
      return out.res;
    },
    json(body) {
      out.body = body;
      return out.res;
    },
  };
  return out;
};

// Replace `Model.find(filter)` with a double that records the filter and resolves
// the supplied rows through the `.lean()` chain the controller uses.
const stubFind = (Model, rows, captures) => {
  const original = Model.find;
  Model.find = (filter) => {
    captures.push({ model: Model.modelName, filter });
    const query = { lean: () => Promise.resolve(rows), session: () => query };
    return query;
  };
  return () => {
    Model.find = original;
  };
};

const stubAll = (data, captures) => {
  const restores = [];
  for (const [collection, Model] of Object.entries(COLLECTION_MODELS)) {
    restores.push(stubFind(Model, data[collection] || [], captures));
  }
  return () => restores.forEach((restore) => restore());
};

const runExport = async (userId) => {
  const out = makeRes();
  await adminController.exportBackup({ user: { _id: userId, email: 'user@example.com' } }, out.res);
  return out;
};

test('export: emits the authoritative envelope with every collection, matching counts and a valid checksum', async () => {
  const userId = oid();
  const captures = [];
  const data = {
    transactions: [{ localId: 't1', type: 'expense', amount: 10, isDeleted: false }],
    accounts: [{ localId: 'a1', name: 'Cash', balanceMode: 'ledger_derived', openingBalance: 100, revision: 4 }],
    tools: [{ localId: 'tl1', toolType: 'debt', data: { amount: 5 } }],
    balanceLedger: [{ eventId: 'e1', accountLocalId: 'a1', eventType: 'opening_balance', delta: 100, seq: 1 }],
    deviceSyncState: [{ deviceId: 'dev-1', ackSeq: 3 }],
    uploadReceipts: [{ localId: 't1', txRevision: 1 }],
    legacySnapshotWrites: [{ localId: 'a9', state: 'pending_review' }],
  };
  const restore = stubAll(data, captures);
  try {
    const out = await runExport(userId);
    assert.equal(out.statusCode, 200);
    const env = out.body;

    assert.equal(env.format, BACKUP_FORMAT);
    assert.equal(env.schemaVersion, BACKUP_SCHEMA_VERSION);
    assert.equal(env.source, 'server');
    assert.ok(typeof env.snapshotId === 'string' && env.snapshotId.length > 0, 'snapshotId present');
    assert.ok(!Number.isNaN(Date.parse(env.exportedAt)), 'exportedAt is a valid timestamp');
    assert.equal(String(env.userId), String(userId));

    for (const collection of BACKUP_COLLECTIONS) {
      assert.ok(Array.isArray(env[collection]), `${collection} must be an array`);
      assert.equal(env.counts[collection], env[collection].length, `${collection} count must match length`);
      assert.equal(env.counts[collection], data[collection].length, `${collection} count must match source`);
    }

    assert.deepEqual(verifyBackupEnvelope(env), { valid: true });
    assert.equal(out.headers['Content-Type'], 'application/json');
    assert.match(String(out.headers['Content-Disposition']), /attachment; filename="daily-ledger-backup-/);

    // User isolation: every collection is queried by exactly the authenticated
    // user's id, and by nothing else (no cross-user leakage, no isDeleted filter).
    assert.equal(captures.length, BACKUP_COLLECTIONS.length);
    for (const capture of captures) {
      assert.deepEqual(Object.keys(capture.filter), ['userId']);
      assert.equal(String(capture.filter.userId), String(userId));
    }
  } finally {
    restore();
  }
});

test('export: includes soft-deleted (tombstone) rows and never filters on isDeleted', async () => {
  const userId = oid();
  const captures = [];
  const data = emptyData();
  data.transactions = [
    { localId: 't-deleted', type: 'expense', amount: 3, isDeleted: true },
    { localId: 't-live', type: 'expense', amount: 7, isDeleted: false },
  ];
  const restore = stubAll(data, captures);
  try {
    const out = await runExport(userId);
    const env = out.body;

    assert.equal(env.counts.transactions, 2);
    assert.ok(
      env.transactions.some((t) => t.localId === 't-deleted' && t.isDeleted === true),
      'tombstone must be present so a restore can reproduce the deletion'
    );

    const txCapture = captures.find((c) => c.model === 'Transaction');
    assert.ok(txCapture, 'transactions collection must be queried');
    assert.equal('isDeleted' in txCapture.filter, false, 'export must not filter out soft-deleted rows');
  } finally {
    restore();
  }
});

test('checksum: a mutated or truncated payload fails verification (damage is never silent)', () => {
  const data = emptyData();
  data.transactions = [{ localId: 't1', amount: 1 }, { localId: 't2', amount: 2 }];
  const env = buildBackupEnvelope({ source: 'server', userId: 'u1', userEmail: 'u@e.com', data });
  assert.deepEqual(verifyBackupEnvelope(env), { valid: true });

  const mutated = structuredClone(env);
  mutated.transactions[0].amount = 999;
  assert.deepEqual(verifyBackupEnvelope(mutated), { valid: false, reason: 'checksum-mismatch' });

  const truncated = structuredClone(env);
  truncated.transactions = truncated.transactions.slice(0, 1);
  assert.equal(verifyBackupEnvelope(truncated).valid, false);

  const foreign = structuredClone(env);
  foreign.format = 'some-other-format';
  assert.deepEqual(verifyBackupEnvelope(foreign), { valid: false, reason: 'format-mismatch' });
});

test('snapshotId is unique per export (each snapshot is individually identifiable)', () => {
  const a = buildBackupEnvelope({ source: 'server', userId: 'u1', data: emptyData() });
  const b = buildBackupEnvelope({ source: 'server', userId: 'u1', data: emptyData() });
  assert.notEqual(a.snapshotId, b.snapshotId);
});

test('large payload: thousands of records export complete and verify (no size-based truncation)', async () => {
  const userId = oid();
  const captures = [];
  const ROWS = 5000;
  const pad = 'x'.repeat(1024); // ~5 MB aggregate payload
  const data = emptyData();
  data.transactions = Array.from({ length: ROWS }, (_, i) => ({
    localId: `t-${i}`,
    type: 'expense',
    amount: i,
    isDeleted: false,
    note: pad,
  }));

  const restore = stubAll(data, captures);
  try {
    const out = await runExport(userId);
    const env = out.body;

    assert.equal(env.counts.transactions, ROWS);
    assert.equal(env.transactions.length, ROWS);
    assert.equal(env.transactions[0].localId, 't-0');
    assert.equal(env.transactions[ROWS - 1].localId, `t-${ROWS - 1}`);
    assert.deepEqual(verifyBackupEnvelope(env), { valid: true });
  } finally {
    restore();
  }
});

test('exclusions: credentials and vault keys are declared as excluded and never exported', async () => {
  const userId = oid();
  const captures = [];
  const restore = stubAll(emptyData(), captures);
  try {
    const out = await runExport(userId);
    const env = out.body;

    for (const excluded of [
      'users',
      'users.passwordHash',
      'users.sessions',
      'users.refreshTokens',
      'users.inviteToken',
      'vaultEncryptionKeys',
    ]) {
      assert.ok(env.excluded.collections.includes(excluded), `excluded list must document ${excluded}`);
      assert.equal(excluded in env, false, `${excluded} must not be a top-level envelope key`);
    }
    assert.ok(typeof env.excluded.note === 'string' && env.excluded.note.length > 0);

    // The User model must never be read by the export.
    assert.equal(captures.some((c) => c.model === 'User'), false);
    assert.deepEqual(
      captures.map((c) => c.model).sort(),
      Object.values(COLLECTION_MODELS).map((m) => m.modelName).sort()
    );

    // No credential/secret keys leak into the exported data payload.
    const dataJson = JSON.stringify(BACKUP_COLLECTIONS.map((c) => env[c]));
    for (const secret of ['passwordHash', 'refreshToken', 'inviteToken', 'previousRefreshToken']) {
      assert.equal(dataJson.includes(secret), false, `${secret} must not appear in exported data`);
    }
  } finally {
    restore();
  }
});
