const test = require('node:test');
const assert = require('node:assert/strict');

const {
  canonicalJson,
  sha256Hex,
  buildBackupEnvelope,
  BACKUP_COLLECTIONS,
  BACKUP_SCHEMA_VERSION,
} = require('../services/backupFormat');
const { restoreBackup, validateRestore, RestoreError } = require('../services/restoreService');

/**
 * Phase 3B — Restore data integrity (model-stubbed runtime tests).
 *
 * These execute the REAL restore service against an in-memory model harness
 * whose `withTransaction` rolls the stores back on error, so merge/replace
 * semantics, field preservation, ledger reconciliation, per-record outcomes,
 * explicit confirmation, the pre-restore safety snapshot and rollback are all
 * exercised as behavior — not asserted as source text.
 *
 * Real MongoDB replica-set atomicity is covered separately (CI-only) by
 * `restoreBatch3BMongo.test.js`. Nothing here touches a real database.
 */

// ---------------------------------------------------------------------------
// in-memory model harness
// ---------------------------------------------------------------------------

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

class MemoryModel {
  constructor(name) {
    this.modelName = name;
    this.rows = [];
    this._seq = 0;
  }

  _matches(row, filter) {
    for (const [key, value] of Object.entries(filter || {})) {
      if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && '$ne' in value) {
        if (String(row[key]) === String(value.$ne)) return false;
        continue;
      }
      if (String(row[key]) !== String(value)) return false;
    }
    return true;
  }

  _apply(row, update) {
    if (update && update.$set) Object.assign(row, clone(update.$set));
    if (update && update.$inc) {
      for (const [key, amount] of Object.entries(update.$inc)) {
        row[key] = (Number(row[key]) || 0) + amount;
      }
    }
  }

  find(filter = {}) {
    const rows = this.rows.filter((r) => this._matches(r, filter)).map(clone);
    const query = {
      session() {
        return query;
      },
      lean() {
        return Promise.resolve(rows);
      },
    };
    return query;
  }

  async create(docs) {
    const list = Array.isArray(docs) ? docs : [docs];
    return list.map((doc) => {
      const row = { _id: `${this.modelName}_${++this._seq}`, ...clone(doc) };
      this.rows.push(row);
      return clone(row);
    });
  }

  async updateOne(filter, update) {
    const row = this.rows.find((r) => this._matches(r, filter));
    if (!row) return { matchedCount: 0, modifiedCount: 0 };
    this._apply(row, update);
    return { matchedCount: 1, modifiedCount: 1 };
  }

  async deleteMany(filter) {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !this._matches(r, filter));
    return { deletedCount: before - this.rows.length };
  }
}

const MODEL_KEYS = {
  transactions: 'Transaction',
  accounts: 'Account',
  tools: 'Tool',
  balanceLedger: 'BalanceLedger',
  deviceSyncState: 'DeviceSyncState',
  uploadReceipts: 'UploadReceipt',
  legacySnapshotWrites: 'LegacySnapshotWrite',
  preRestoreSnapshots: 'PreRestoreSnapshot',
};

function createHarness() {
  const models = {};
  for (const [key, name] of Object.entries(MODEL_KEYS)) models[key] = new MemoryModel(name);

  const snapshot = () =>
    Object.fromEntries(Object.entries(models).map(([key, model]) => [key, model.rows.map(clone)]));
  const rollback = (snap) => {
    for (const [key, rows] of Object.entries(snap)) models[key].rows = rows.map(clone);
  };

  const fakeMongoose = {
    connection: { readyState: 1 },
    async startSession() {
      let snap = null;
      let depth = 0;
      return {
        async withTransaction(fn) {
          if (depth === 0) snap = snapshot();
          depth += 1;
          try {
            const result = await fn();
            depth -= 1;
            return result;
          } catch (err) {
            depth -= 1;
            if (snap) rollback(snap);
            throw err;
          }
        },
        async endSession() {},
      };
    },
  };

  const deps = {
    mongoose: fakeMongoose,
    Transaction: models.transactions,
    Account: models.accounts,
    Tool: models.tools,
    BalanceLedger: models.balanceLedger,
    DeviceSyncState: models.deviceSyncState,
    UploadReceipt: models.uploadReceipts,
    LegacySnapshotWrite: models.legacySnapshotWrites,
    PreRestoreSnapshot: models.preRestoreSnapshots,
  };

  return { models, deps };
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

const USER = 'user-1';

// A valid ledger_derived account: balance = openingBalance + Σ(delta).
const CASH_ACCOUNT = {
  localId: 'acc-cash',
  name: 'Cash in Hand',
  type: 'cash',
  balance: 865,
  openingBalance: 1000,
  balanceMode: 'ledger_derived',
  ledgerCutoverAt: '2026-01-01T00:00:00.000Z',
  ledgerSeq: 1,
  revision: 3,
  isDeleted: false,
  clientUpdatedAt: '2026-02-02T00:00:00.000Z',
  notes: 'household cash',
};

const EXPENSE_TX = {
  localId: 'tx-1',
  type: 'expense',
  amount: 135,
  category: 'Food',
  account: 'Cash in Hand',
  accountLocalId: 'acc-cash',
  toAccountLocalId: null,
  date: '2026-02-01T00:00:00.000Z',
  note: 'groceries',
  receiptImage: null,
  isDeleted: false,
  revision: 1,
  ledgerStatus: 'ledger_applied',
  clientUpdatedAt: '2026-02-01T00:00:00.000Z',
};

const EXPENSE_EVENT = {
  eventId: 'ev-1',
  idempotencyKey: 'tx-1:rev:1:expense',
  accountLocalId: 'acc-cash',
  txLocalId: 'tx-1',
  txRevision: 1,
  eventType: 'expense',
  delta: -135,
  seq: 1,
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

const validData = () => ({
  ...emptyData(),
  accounts: [clone(CASH_ACCOUNT)],
  transactions: [clone(EXPENSE_TX)],
  balanceLedger: [clone(EXPENSE_EVENT)],
  tools: [{ localId: 'tool-1', toolType: 'debt', data: { amount: 500 }, isDeleted: false }],
  deviceSyncState: [{ deviceId: 'device-1', ackSeq: 4, protocolVersion: 2 }],
  uploadReceipts: [{ localId: 'tx-1', txRevision: 1, deviceId: 'device-1' }],
  legacySnapshotWrites: [{ localId: 'acc-old', state: 'pending_review', reason: 'PROTOCOL_UPGRADE_REQUIRED' }],
});

const envelopeFor = (data) => buildBackupEnvelope({ source: 'server', userId: USER, userEmail: 'u@e.com', data });

// Recompute the manifest checksum after an out-of-band structural edit, so that
// a later validation stage (not the checksum) is the one under test.
const resign = (env) => {
  const rest = { ...env };
  delete rest.manifest;
  env.manifest = { ...env.manifest, checksum: sha256Hex(canonicalJson(rest)) };
  return env;
};

const expectRestoreError = async (promise, code) => {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof RestoreError, `expected RestoreError, got ${err && err.name}`);
    assert.equal(err.code, code);
    return true;
  });
};

// ---------------------------------------------------------------------------
// validation: format / checksum / schema
// ---------------------------------------------------------------------------

test('validate: rejects a tampered checksum, a wrong format and an unsupported schema version', () => {
  const env = envelopeFor(validData());

  const tampered = clone(env);
  tampered.transactions[0].amount = 9999;
  assert.throws(() => validateRestore(tampered, { userId: USER }), (e) => e.code === 'INVALID_BACKUP');

  const foreign = clone(env);
  foreign.format = 'not-a-daily-ledger-backup';
  assert.throws(() => validateRestore(foreign, { userId: USER }), (e) => e.code === 'INVALID_BACKUP');

  const future = clone(env);
  future.schemaVersion = BACKUP_SCHEMA_VERSION + 1;
  assert.throws(() => validateRestore(future, { userId: USER }), (e) => e.code === 'INVALID_BACKUP');
});

// ---------------------------------------------------------------------------
// user isolation
// ---------------------------------------------------------------------------

test('validate: refuses a backup owned by a different user (user isolation)', () => {
  const env = envelopeFor(validData());
  assert.throws(
    () => validateRestore(env, { userId: 'someone-else' }),
    (e) => e.code === 'OWNERSHIP_MISMATCH' && e.status === 403
  );

  const ownerless = buildBackupEnvelope({ source: 'server', userId: null, userEmail: null, data: validData() });
  assert.throws(() => validateRestore(ownerless, { userId: USER }), (e) => e.code === 'OWNERSHIP_MISMATCH');
});

test('validate: a missing collection, malformed record, duplicate id and unresolved reference are all refused', () => {
  const env = envelopeFor(validData());

  const missing = clone(env);
  delete missing.tools;
  missing.counts.tools = 0;
  resign(missing);
  assert.throws(() => validateRestore(missing, { userId: USER }), (e) => e.code === 'MISSING_COLLECTION');

  const malformed = buildBackupEnvelope({
    source: 'server',
    userId: USER,
    data: { ...validData(), transactions: [{ ...EXPENSE_TX, type: 'nonsense' }] },
  });
  assert.throws(() => validateRestore(malformed, { userId: USER }), (e) => e.code === 'INVALID_RECORDS');

  const duplicated = buildBackupEnvelope({
    source: 'server',
    userId: USER,
    data: { ...validData(), transactions: [clone(EXPENSE_TX), clone(EXPENSE_TX)] },
  });
  assert.throws(() => validateRestore(duplicated, { userId: USER }), (e) => e.code === 'DUPLICATE_RECORDS');

  const dangling = buildBackupEnvelope({
    source: 'server',
    userId: USER,
    data: { ...validData(), balanceLedger: [{ ...clone(EXPENSE_EVENT), accountLocalId: 'ghost-account' }] },
  });
  assert.throws(() => validateRestore(dangling, { userId: USER }), (e) => e.code === 'UNRESOLVED_REFERENCES');
});

test('validate: refuses a ledger_derived account whose balance does not reconcile with its ledger', () => {
  const data = validData();
  data.accounts[0].balance = 999999; // no longer openingBalance + Σdelta
  const env = buildBackupEnvelope({ source: 'server', userId: USER, data });
  assert.throws(() => validateRestore(env, { userId: USER }), (e) => e.code === 'LEDGER_INCONSISTENCY');
});

// ---------------------------------------------------------------------------
// merge semantics + field preservation
// ---------------------------------------------------------------------------

test('merge: restores every collection and preserves financial fields and metadata exactly', async () => {
  const { models, deps } = createHarness();
  const env = envelopeFor(validData());
  const expectedTotal = BACKUP_COLLECTIONS.reduce((n, c) => n + validData()[c].length, 0);

  const outcome = await restoreBackup({ userId: USER, envelope: env, mode: 'merge', deps });
  assert.equal(outcome.mode, 'merge');
  assert.equal(outcome.totals.inserted, expectedTotal);

  const account = models.accounts.rows[0];
  for (const field of ['balance', 'balanceMode', 'openingBalance', 'ledgerSeq', 'revision', 'ledgerCutoverAt', 'isDeleted']) {
    assert.deepEqual(account[field], CASH_ACCOUNT[field], `account.${field} must round-trip`);
  }
  assert.equal(account.userId, USER, 'restored records are stamped with the authenticated owner');

  const tx = models.transactions.rows[0];
  for (const field of ['accountLocalId', 'toAccountLocalId', 'ledgerStatus', 'revision', 'isDeleted']) {
    assert.deepEqual(tx[field], EXPENSE_TX[field], `transaction.${field} must round-trip`);
  }

  assert.equal(models.balanceLedger.rows.length, 1);
  assert.equal(models.balanceLedger.rows[0].idempotencyKey, EXPENSE_EVENT.idempotencyKey);
  assert.equal(models.deviceSyncState.rows[0].ackSeq, 4);
  assert.equal(models.uploadReceipts.rows.length, 1);
  assert.equal(models.legacySnapshotWrites.rows.length, 1);
});

test('merge: is idempotent — a second identical restore inserts nothing and duplicates nothing', async () => {
  const { models, deps } = createHarness();
  const env = envelopeFor(validData());

  await restoreBackup({ userId: USER, envelope: env, mode: 'merge', deps });
  const outcome2 = await restoreBackup({ userId: USER, envelope: env, mode: 'merge', deps });

  assert.equal(outcome2.totals.inserted, 0);
  assert.equal(outcome2.totals.conflicts, 0);
  assert.equal(outcome2.accounts.unchanged, 1);
  assert.equal(models.accounts.rows.length, 1);
  assert.equal(models.balanceLedger.rows.length, 1);
});

test('merge: never overwrites a newer server record and preserves records absent from the backup', async () => {
  const { models, deps } = createHarness();
  // Server holds a newer revision of the account (snapshot mode) plus a
  // transaction the backup does not contain.
  await models.accounts.create([
    { ...clone(CASH_ACCOUNT), userId: USER, balanceMode: 'snapshot', balance: 5000, revision: 9 },
  ]);
  await models.transactions.create([
    { userId: USER, localId: 'tx-server-only', type: 'income', amount: 1, date: new Date(), revision: 1 },
  ]);

  const data = validData();
  data.accounts = [{ ...clone(CASH_ACCOUNT), balanceMode: 'snapshot', balance: 100, openingBalance: null, ledgerSeq: 0 }];
  data.transactions = [];
  data.balanceLedger = [];

  const outcome = await restoreBackup({ userId: USER, envelope: envelopeFor(data), mode: 'merge', deps });

  assert.equal(outcome.accounts.skippedNewer, 1);
  const account = models.accounts.rows.find((a) => a.localId === 'acc-cash');
  assert.equal(account.revision, 9, 'newer server revision is retained');
  assert.equal(account.balance, 5000, 'newer server balance is retained');
  assert.ok(
    models.transactions.rows.some((t) => t.localId === 'tx-server-only'),
    'record absent from the backup is preserved'
  );
});

test('merge: an equal-revision divergent record is reported as a conflict, never silently overwritten', async () => {
  const { models, deps } = createHarness();
  await models.accounts.create([{ ...clone(CASH_ACCOUNT), userId: USER, notes: 'server-side edit', revision: CASH_ACCOUNT.revision }]);

  const outcome = await restoreBackup({ userId: USER, envelope: envelopeFor(validData()), mode: 'merge', deps });

  assert.equal(outcome.accounts.conflicts, 1);
  assert.ok(outcome.details.conflicts.some((c) => c.collection === 'accounts' && c.localId === 'acc-cash'));
  const account = models.accounts.rows.find((a) => a.localId === 'acc-cash');
  assert.equal(account.notes, 'server-side edit', 'server copy wins — no silent overwrite');
});

test('merge: reconciles a ledger_derived balance with the combined ledger history', async () => {
  const { models, deps } = createHarness();
  // Server: a newer, in-sync revision (balance 865). The backup carries an
  // OLDER account record plus one extra ledger event, so the account document is
  // skipped but the ledger history grows — the derived balance must be repaired.
  await models.accounts.create([{ ...clone(CASH_ACCOUNT), userId: USER, balance: 865, ledgerSeq: 1, revision: 5 }]);
  await models.balanceLedger.create([{ ...clone(EXPENSE_EVENT), userId: USER }]);

  const bonusEvent = {
    eventId: 'ev-2',
    idempotencyKey: 'tx-2:rev:1:income',
    accountLocalId: 'acc-cash',
    txLocalId: null,
    txRevision: 1,
    eventType: 'income',
    delta: 135,
    seq: 2,
  };
  const data = validData();
  data.accounts = [{ ...clone(CASH_ACCOUNT), balance: 1000, ledgerSeq: 2, revision: 3 }];
  data.transactions = [];
  // No transactions in this snapshot, so the ledger events must not point at one.
  data.balanceLedger = [{ ...clone(EXPENSE_EVENT), txLocalId: null }, bonusEvent];

  const outcome = await restoreBackup({ userId: USER, envelope: envelopeFor(data), mode: 'merge', deps });

  const account = models.accounts.rows.find((a) => a.localId === 'acc-cash');
  assert.equal(account.balance, 1000, 'balance is reconciled to openingBalance + Σdelta');
  assert.equal(account.ledgerSeq, 2);
  assert.ok(outcome.reconciled.some((r) => r.accountLocalId === 'acc-cash'));
});

test('merge: preserves soft-deleted (tombstone) transactions from the backup', async () => {
  const { models, deps } = createHarness();
  const data = validData();
  data.transactions.push({
    ...clone(EXPENSE_TX),
    localId: 'tx-deleted',
    isDeleted: true,
    revision: 2,
    ledgerStatus: 'legacy',
    accountLocalId: null,
    toAccountLocalId: null,
  });

  await restoreBackup({ userId: USER, envelope: envelopeFor(data), mode: 'merge', deps });

  const stored = models.transactions.rows.find((t) => t.localId === 'tx-deleted');
  assert.ok(stored, 'tombstone is restored as data, not treated as an instruction');
  assert.equal(stored.isDeleted, true);
  assert.equal(stored.revision, 2);
});

// ---------------------------------------------------------------------------
// replace mode
// ---------------------------------------------------------------------------

test('replace: refuses to run without explicit confirmation and changes nothing', async () => {
  const { models, deps } = createHarness();
  await models.accounts.create([{ ...clone(CASH_ACCOUNT), userId: USER, localId: 'existing', revision: 1 }]);

  await expectRestoreError(
    restoreBackup({ userId: USER, envelope: envelopeFor(validData()), mode: 'replace', confirm: false, deps }),
    'REPLACE_CONFIRMATION_REQUIRED'
  );
  assert.ok(models.accounts.rows.some((a) => a.localId === 'existing'), 'nothing was deleted');
});

test('replace: with confirmation stores a verified pre-restore snapshot, then replaces the data', async () => {
  const { models, deps } = createHarness();
  await models.accounts.create([{ ...clone(CASH_ACCOUNT), userId: USER, localId: 'existing', balance: 1234, revision: 1 }]);

  const outcome = await restoreBackup({ userId: USER, envelope: envelopeFor(validData()), mode: 'replace', confirm: true, deps });

  assert.ok(outcome.preRestoreSnapshotId, 'a pre-restore snapshot id is reported');
  const snap = models.preRestoreSnapshots.rows.find((r) => r.snapshotId === outcome.preRestoreSnapshotId);
  assert.ok(snap, 'the safety snapshot is durably stored');
  assert.equal(snap.userId, USER);
  assert.ok(snap.envelope.accounts.some((a) => a.localId === 'existing'), 'the snapshot captures the pre-replace state');

  assert.equal(models.accounts.rows.length, 1);
  assert.equal(models.accounts.rows[0].localId, 'acc-cash', 'existing-only records are replaced');
});

test('replace: aborts before deleting anything when the safety snapshot cannot be created', async () => {
  const { models, deps } = createHarness();
  await models.accounts.create([{ ...clone(CASH_ACCOUNT), userId: USER, localId: 'existing', revision: 1 }]);
  deps.PreRestoreSnapshot = { modelName: 'PreRestoreSnapshot' }; // no create() → recovery not guaranteed

  await expectRestoreError(
    restoreBackup({ userId: USER, envelope: envelopeFor(validData()), mode: 'replace', confirm: true, deps }),
    'RECOVERY_NOT_GUARANTEED'
  );
  assert.equal(models.accounts.rows.length, 1);
  assert.equal(models.accounts.rows[0].localId, 'existing', 'existing data is untouched when recovery cannot be guaranteed');
});

// ---------------------------------------------------------------------------
// rollback
// ---------------------------------------------------------------------------

test('rollback: a mid-restore failure leaves the database unchanged and reports a whole rollback', async () => {
  const { models, deps } = createHarness();
  await models.accounts.create([{ ...clone(CASH_ACCOUNT), userId: USER, localId: 'pre-existing', revision: 1 }]);

  // Accounts insert first, then transactions blow up → the transaction must roll
  // the already-inserted accounts back too.
  const originalCreate = models.transactions.create.bind(models.transactions);
  models.transactions.create = async () => {
    throw new Error('boom');
  };

  await expectRestoreError(
    restoreBackup({ userId: USER, envelope: envelopeFor(validData()), mode: 'merge', deps }),
    'RESTORE_ROLLED_BACK'
  );

  models.transactions.create = originalCreate;
  assert.equal(models.accounts.rows.length, 1);
  assert.equal(models.accounts.rows[0].localId, 'pre-existing', 'no partially restored account survives');
  assert.equal(models.transactions.rows.length, 0);
});

test('transactional database connection is required — a non-transactional harness is refused', async () => {
  const { deps } = createHarness();
  const noSession = { ...deps, mongoose: { connection: { readyState: 1 } } }; // no startSession
  await expectRestoreError(
    restoreBackup({ userId: USER, envelope: envelopeFor(validData()), mode: 'merge', deps: noSession }),
    'TRANSACTION_UNAVAILABLE'
  );
});

// ---------------------------------------------------------------------------
// export → restore → export round-trip fidelity
// ---------------------------------------------------------------------------

const RESOLVE_KEY = {
  transactions: (r) => r.localId,
  accounts: (r) => r.localId,
  tools: (r) => r.localId,
  balanceLedger: (r) => r.eventId,
  deviceSyncState: (r) => r.deviceId,
  uploadReceipts: (r) => `${r.localId}:${r.txRevision}`,
  legacySnapshotWrites: (r) => r.localId,
};

test('round-trip: export → restore → export preserves every field of every record', async () => {
  const { models, deps } = createHarness();
  const original = validData();
  await restoreBackup({ userId: USER, envelope: envelopeFor(original), mode: 'merge', deps });

  for (const collection of BACKUP_COLLECTIONS) {
    const restored = await models[collection].find({ userId: USER }).lean();
    assert.equal(restored.length, original[collection].length, `${collection} count must round-trip`);

    for (const source of original[collection]) {
      const key = String(RESOLVE_KEY[collection](source));
      const match = restored.find((r) => String(RESOLVE_KEY[collection](r)) === key);
      assert.ok(match, `${collection}[${key}] must be restored`);
      assert.equal(match.userId, USER);
      for (const [field, value] of Object.entries(source)) {
        assert.deepEqual(match[field], value, `${collection}[${key}].${field} must round-trip`);
      }
    }
  }
});
