const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Account = require('../models/Account');
const Transaction = require('../models/Transaction');
const Tool = require('../models/Tool');
const BalanceLedger = require('../models/BalanceLedger');
const DeviceSyncState = require('../models/DeviceSyncState');
const UploadReceipt = require('../models/UploadReceipt');
const LegacySnapshotWrite = require('../models/LegacySnapshotWrite');
const PreRestoreSnapshot = require('../models/PreRestoreSnapshot');
const adminController = require('../controllers/adminController');
const { buildBackupEnvelope, verifyBackupEnvelope, BACKUP_COLLECTIONS } = require('../services/backupFormat');

/**
 * Phase 3B — Restore data integrity against a REAL MongoDB replica set.
 *
 * These are the tests that actually prove atomicity and round-trip fidelity:
 * every restore runs through `session.withTransaction` on a real replica set, so
 * a mid-restore failure genuinely rolls back and a successful restore genuinely
 * commits. The model-stubbed suite (`restoreBatch3B.test.js`) covers the rules
 * cheaply; this suite covers the guarantees.
 *
 * CI-only: it refuses to run against `MONGODB_URI` and only ever connects to a
 * local replica set (`MONGO_REPLICA_TEST_URI`, default rs0 on 127.0.0.1).
 */

// Safety: never touch production data.
delete process.env.MONGODB_URI;

const rawUri = process.env.MONGO_REPLICA_TEST_URI || 'mongodb://127.0.0.1:27017/daily_ledger_ci_test?replicaSet=rs0';
const TEST_URI = rawUri.replace(/\/[^/?]+(\?|$)/, '/daily_ledger_batch3b_restore_test$1');

const OWNED_MODELS = [Account, Transaction, Tool, BalanceLedger, DeviceSyncState, UploadReceipt, LegacySnapshotWrite];

// Minimal express response double that resolves with whatever the handler sends.
function invoke(handler, req) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      _headers: {},
      status(code) {
        this.statusCode = code;
        return this;
      },
      setHeader(key, value) {
        this._headers[key] = value;
      },
      json(body) {
        resolve({ status: this.statusCode, headers: this._headers, body });
      },
      send() {},
    };
    try {
      const result = handler(req, res);
      if (result && typeof result.then === 'function') result.catch(reject);
    } catch (err) {
      reject(err);
    }
  });
}

const exportFor = (userId, email = 'owner@example.com') =>
  invoke(adminController.exportBackup, { user: { _id: userId, email } });

const importFor = (userId, envelope, { mode = 'merge', confirm = false } = {}) =>
  invoke(adminController.importBackup, {
    user: { _id: userId },
    body: { backup: envelope, mode, confirm },
  });

async function clearUser(userId) {
  await Promise.all(OWNED_MODELS.map((Model) => Model.deleteMany({ userId })));
}

// A self-consistent ledger_derived account: balance = openingBalance + Σ(delta).
async function seedLedger(userId) {
  await Account.create({
    userId,
    localId: 'acc-cash',
    name: 'Cash in Hand',
    type: 'cash',
    balance: 865,
    openingBalance: 1000,
    balanceMode: 'ledger_derived',
    ledgerCutoverAt: new Date('2026-01-01T00:00:00.000Z'),
    ledgerSeq: 1,
    revision: 3,
    isDeleted: false,
    clientUpdatedAt: new Date('2026-02-02T00:00:00.000Z'),
    notes: 'household cash',
  });
  await Transaction.create({
    userId,
    localId: 'tx-1',
    type: 'expense',
    amount: 135,
    category: 'Food',
    account: 'Cash in Hand',
    accountLocalId: 'acc-cash',
    toAccountLocalId: null,
    date: new Date('2026-02-01T00:00:00.000Z'),
    note: 'groceries',
    isDeleted: false,
    revision: 1,
    ledgerStatus: 'ledger_applied',
    clientUpdatedAt: new Date('2026-02-01T00:00:00.000Z'),
  });
  await BalanceLedger.create({
    userId,
    eventId: 'ev-1',
    idempotencyKey: 'tx-1:rev:1:expense',
    accountLocalId: 'acc-cash',
    txLocalId: 'tx-1',
    txRevision: 1,
    eventType: 'expense',
    delta: -135,
    seq: 1,
  });
  await Tool.create({ userId, localId: 'tool-1', toolType: 'debt', data: { amount: 500 }, isDeleted: false });
  await DeviceSyncState.create({ userId, deviceId: 'device-1', ackSeq: 4, protocolVersion: 2 });
  await UploadReceipt.create({ userId, localId: 'tx-1', txRevision: 1, deviceId: 'device-1' });
  await LegacySnapshotWrite.create({ userId, localId: 'acc-old', state: 'pending_review', reason: 'PROTOCOL_UPGRADE_REQUIRED' });
}

test.describe('Phase 3B — Real MongoDB Replica Set Restore Integration', () => {
  test.before(async () => {
    assert.match(TEST_URI, /^mongodb:\/\/(127\.0\.0\.1|localhost):/, 'Test URI must be local only');
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 10000 });
    await mongoose.connection.db.dropDatabase();
    await Promise.all([
      Account.syncIndexes(),
      Transaction.syncIndexes(),
      Tool.syncIndexes(),
      BalanceLedger.syncIndexes(),
      DeviceSyncState.syncIndexes(),
      UploadReceipt.syncIndexes(),
      LegacySnapshotWrite.syncIndexes(),
      PreRestoreSnapshot.syncIndexes(),
    ]);
  });

  test.after(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.db.dropDatabase();
      await mongoose.disconnect();
    }
  });

  test('1. export → wipe → restore → export round-trips every financial field', async () => {
    const user = new mongoose.Types.ObjectId();
    await seedLedger(user);

    const exported = await exportFor(user);
    assert.equal(exported.status, 200);
    assert.equal(verifyBackupEnvelope(exported.body).valid, true, 'the export must be a valid envelope');

    await clearUser(user);
    assert.equal(await Account.countDocuments({ userId: user }), 0, 'precondition: data was wiped');

    const restored = await importFor(user, exported.body, { mode: 'merge' });
    assert.equal(restored.status, 200);
    const total = BACKUP_COLLECTIONS.reduce((n, c) => n + exported.body.counts[c], 0);
    assert.equal(restored.body.outcome.totals.inserted, total);

    const account = await Account.findOne({ userId: user, localId: 'acc-cash' }).lean();
    assert.equal(account.balance, 865);
    assert.equal(account.balanceMode, 'ledger_derived');
    assert.equal(account.openingBalance, 1000);
    assert.equal(account.ledgerSeq, 1);
    assert.equal(account.revision, 3);
    assert.equal(account.ledgerCutoverAt.toISOString(), '2026-01-01T00:00:00.000Z');
    assert.equal(account.isDeleted, false);

    const tx = await Transaction.findOne({ userId: user, localId: 'tx-1' }).lean();
    assert.equal(tx.accountLocalId, 'acc-cash');
    assert.equal(tx.toAccountLocalId, null);
    assert.equal(tx.ledgerStatus, 'ledger_applied');
    assert.equal(tx.revision, 1);
    assert.equal(tx.isDeleted, false);

    const events = await BalanceLedger.find({ userId: user }).lean();
    assert.equal(events.length, 1);
    assert.equal(events[0].idempotencyKey, 'tx-1:rev:1:expense');
    assert.equal(events[0].delta, -135);
    assert.equal(events[0].seq, 1);

    // The restored derived balance must equal openingBalance + Σ(delta).
    const ledgerSum = events.reduce((s, e) => s + e.delta, 0);
    assert.equal(account.balance, account.openingBalance + ledgerSum, 'ledger reconciliation holds');

    assert.equal(await DeviceSyncState.countDocuments({ userId: user }), 1);
    assert.equal(await UploadReceipt.countDocuments({ userId: user }), 1);
    assert.equal(await LegacySnapshotWrite.countDocuments({ userId: user }), 1);
  });

  test('2. a second merge restore is idempotent — nothing is duplicated', async () => {
    const user = new mongoose.Types.ObjectId();
    await seedLedger(user);
    const exported = await exportFor(user);

    await importFor(user, exported.body, { mode: 'merge' });
    const second = await importFor(user, exported.body, { mode: 'merge' });

    assert.equal(second.status, 200);
    assert.equal(second.body.outcome.totals.inserted, 0);
    assert.equal(second.body.outcome.totals.conflicts, 0);
    assert.equal(second.body.outcome.accounts.unchanged, 1);
    assert.equal(await Account.countDocuments({ userId: user }), 1);
    assert.equal(await BalanceLedger.countDocuments({ userId: user }), 1);
  });

  test('3. merge never overwrites a newer server revision', async () => {
    const user = new mongoose.Types.ObjectId();
    await seedLedger(user);
    const exported = await exportFor(user);

    // Server moves ahead: snapshot mode, higher revision, different balance.
    await Account.updateOne(
      { userId: user, localId: 'acc-cash' },
      { $set: { balanceMode: 'snapshot', balance: 5000, revision: 9 } }
    );

    const outcome = await importFor(user, exported.body, { mode: 'merge' });
    assert.equal(outcome.status, 200);
    assert.equal(outcome.body.outcome.accounts.skippedNewer, 1);

    const account = await Account.findOne({ userId: user, localId: 'acc-cash' }).lean();
    assert.equal(account.revision, 9);
    assert.equal(account.balance, 5000);
    assert.equal(account.balanceMode, 'snapshot');
  });

  test('4. a mid-restore failure rolls the whole transaction back (no partial state)', async () => {
    const user = new mongoose.Types.ObjectId();
    await seedLedger(user);
    const exported = await exportFor(user);

    // Remove the user's records so a "successful" restore would insert them; if
    // rollback is real, the accounts inserted before the transaction failure
    // must not survive.
    await clearUser(user);

    const originalCreate = Transaction.create.bind(Transaction);
    Transaction.create = async () => {
      throw new Error('Simulated mid-restore failure');
    };
    let response;
    try {
      response = await importFor(user, exported.body, { mode: 'merge' });
    } finally {
      Transaction.create = originalCreate;
    }

    assert.equal(response.status, 500);
    assert.equal(response.body.code, 'RESTORE_ROLLED_BACK');
    assert.equal(await Account.countDocuments({ userId: user }), 0, 'accounts inserted before the failure were rolled back');
    assert.equal(await BalanceLedger.countDocuments({ userId: user }), 0);
    assert.equal(await Transaction.countDocuments({ userId: user }), 0);
  });

  test('5. replace requires explicit confirmation and deletes nothing without it', async () => {
    const user = new mongoose.Types.ObjectId();
    await seedLedger(user);
    const exported = await exportFor(user);

    const refused = await importFor(user, exported.body, { mode: 'replace', confirm: false });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, 'REPLACE_CONFIRMATION_REQUIRED');
    assert.equal(await Account.countDocuments({ userId: user }), 1, 'existing data is untouched');
  });

  test('6. replace stores a verifiable pre-restore snapshot before destroying anything', async () => {
    const user = new mongoose.Types.ObjectId();
    await seedLedger(user);

    // An otherwise-valid backup that carries no records.
    const empty = buildBackupEnvelope({ source: 'server', userId: user.toString(), userEmail: null, data: {} });

    const outcome = await importFor(user, empty, { mode: 'replace', confirm: true });
    assert.equal(outcome.status, 200);
    const snapshotId = outcome.body.outcome.preRestoreSnapshotId;
    assert.ok(snapshotId, 'a pre-restore snapshot id is reported');

    // The destructive part actually happened…
    assert.equal(await Account.countDocuments({ userId: user }), 0);
    assert.equal(await BalanceLedger.countDocuments({ userId: user }), 0);

    // …and the safety copy holds the pre-replace state and verifies.
    const snapshot = await PreRestoreSnapshot.findOne({ userId: user, snapshotId }).lean();
    assert.ok(snapshot, 'the safety snapshot is durably stored');
    assert.equal(verifyBackupEnvelope(snapshot.envelope).valid, true);
    assert.ok(
      snapshot.envelope.accounts.some((a) => a.localId === 'acc-cash'),
      'the snapshot captured the pre-replace data'
    );

    // Recovery is an ordinary restore of the stored envelope.
    const recovered = await importFor(user, snapshot.envelope, { mode: 'merge' });
    assert.equal(recovered.status, 200);
    assert.equal(await Account.countDocuments({ userId: user, localId: 'acc-cash' }), 1);
  });

  test('7. restoring another user\'s backup is refused and changes nothing', async () => {
    const owner = new mongoose.Types.ObjectId();
    const attacker = new mongoose.Types.ObjectId();
    await seedLedger(owner);
    const exported = await exportFor(owner);

    const rejected = await importFor(attacker, exported.body, { mode: 'merge' });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.body.code, 'OWNERSHIP_MISMATCH');
    assert.equal(await Account.countDocuments({ userId: attacker }), 0, 'the attacker gains no records');
    assert.equal(await Account.countDocuments({ userId: owner }), 1, "the owner's data is untouched");
  });

  test('8. a tampered payload is rejected before any write', async () => {
    const user = new mongoose.Types.ObjectId();
    await seedLedger(user);
    const exported = await exportFor(user);
    await clearUser(user);

    const tampered = JSON.parse(JSON.stringify(exported.body));
    tampered.accounts[0].balance = 999999; // checksum no longer matches

    const rejected = await importFor(user, tampered, { mode: 'merge' });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, 'INVALID_BACKUP');
    assert.equal(await Account.countDocuments({ userId: user }), 0, 'a tampered backup writes nothing');
  });
});
