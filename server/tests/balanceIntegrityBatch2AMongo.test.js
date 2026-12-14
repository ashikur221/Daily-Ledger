const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Account = require('../models/Account');
const Transaction = require('../models/Transaction');
const BalanceLedger = require('../models/BalanceLedger');
const DeviceSyncState = require('../models/DeviceSyncState');
const UploadReceipt = require('../models/UploadReceipt');
const { applyAtomicTransaction } = require('../services/balanceLedgerService');
const { recordDeviceAck, DeviceAckError } = require('../services/deviceSyncService');
const { enforceLedgerWriteMode, parseProtocolVersion } = require('../middleware/ledgerWriteMode');
const accountController = require('../controllers/accountController');

delete process.env.MONGODB_URI;
// Each integration suite MUST use its own database name: node --test runs test
// files in parallel, so a shared DB lets one suite's dropDatabase() race another
// suite's syncIndexes() ("database is in the process of being dropped").
const rawUri = process.env.MONGO_REPLICA_TEST_URI || 'mongodb://127.0.0.1:27017/daily_ledger_batch2a_test?replicaSet=rs0';
const TEST_URI = rawUri.replace(/\/[^/?]+(\?|$)/, '/daily_ledger_batch2a_test$1');

test.describe('Batch 2A — Real MongoDB 8.0 Replica Set Integration Tests', () => {
  let userA;
  let userB;

  test.before(async () => {
    assert.match(TEST_URI, /^mongodb:\/\/(127\.0\.0\.1|localhost):/, 'Test URI must be local only');
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 10000 });
    await mongoose.connection.db.dropDatabase();
    await Promise.all([
      Account.syncIndexes(),
      Transaction.syncIndexes(),
      BalanceLedger.syncIndexes(),
      DeviceSyncState.syncIndexes(),
      UploadReceipt.syncIndexes(),
    ]);
    userA = new mongoose.Types.ObjectId();
    userB = new mongoose.Types.ObjectId();
  });

  test.after(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.db.dropDatabase();
      await mongoose.disconnect();
    }
  });

  test('1 & 2 & 3. Device registration, user isolation, stale/duplicate acks, and pending ref retention', async () => {
    const r1 = await recordDeviceAck({
      userId: userA,
      deviceId: 'dev-a1',
      protocolVersion: 2,
      ackSeq: 1,
      pendingCount: 1,
      pendingTxRefs: [{ localId: 'tx-pend-1', entity: 'transactions' }],
    });
    assert.equal(r1.device.cutoverEligible, false);
    assert.equal(r1.device.unresolvedRefCount, 1);

    // Stale ackSeq rejected
    await assert.rejects(
      () => recordDeviceAck({ userId: userA, deviceId: 'dev-a1', protocolVersion: 2, ackSeq: 1, pendingCount: 0 }),
      (e) => e instanceof DeviceAckError && e.status === 409 && e.code === 'STALE_DEVICE_ACK'
    );

    // Subsequent manifest without pendingTxRefs retains previously reported ref and marks missing_on_server
    const r2 = await recordDeviceAck({
      userId: userA,
      deviceId: 'dev-a1',
      protocolVersion: 2,
      ackSeq: 2,
      pendingCount: 0,
      pendingTxRefs: [],
    });
    assert.equal(r2.device.cutoverEligible, false);
    assert.equal(r2.device.unresolvedRefCount, 1);

    // Cross-user isolation: userB cannot see or affect userA's device
    const rB = await recordDeviceAck({
      userId: userB,
      deviceId: 'dev-a1',
      protocolVersion: 2,
      ackSeq: 1,
      pendingCount: 0,
    });
    assert.equal(rB.device.cutoverEligible, true);
  });

  test('4 & 5 & 6. Atomic transaction + UploadReceipt + DeviceSyncState transition, rollback, and idempotency', async () => {
    await Account.create({
      userId: userA, localId: 'cash-2a', name: 'Cash in Hand', type: 'cash',
      balance: 2000, openingBalance: 2000, balanceMode: 'ledger_derived',
    });

    await applyAtomicTransaction({
      userId: userA,
      txData: { localId: 'tx-pend-1', type: 'expense', amount: 250, account: 'Cash in Hand', date: new Date() },
      operation: 'create',
      protocolVersion: 2,
      deviceId: 'dev-a1',
    });

    const receipt = await UploadReceipt.findOne({ userId: userA, localId: 'tx-pend-1', txRevision: 1 });
    assert.ok(receipt);

    const dev = await DeviceSyncState.findOne({ userId: userA, deviceId: 'dev-a1' });
    const ref = dev.reportedPendingRefs.find((r) => r.localId === 'tx-pend-1');
    assert.equal(ref.state, 'uploaded');

    // Rollback on failure leaves no false UploadReceipt
    const origCreate = UploadReceipt.create.bind(UploadReceipt);
    UploadReceipt.create = async () => { throw new Error('Simulated receipt failure'); };
    try {
      await assert.rejects(() =>
        applyAtomicTransaction({
          userId: userA,
          txData: { localId: 'tx-fail-2a', type: 'expense', amount: 100, account: 'Cash in Hand', date: new Date() },
          operation: 'create',
          protocolVersion: 2,
          deviceId: 'dev-a1',
        })
      );
    } finally {
      UploadReceipt.create = origCreate;
    }
    assert.equal(await Transaction.findOne({ userId: userA, localId: 'tx-fail-2a' }), null);
    assert.equal(await UploadReceipt.findOne({ userId: userA, localId: 'tx-fail-2a' }), null);
  });

  test('7 & 8. Legacy v1 client blocked from overwriting ledger_derived balance and preserved as pre_cutover_pending_review', async () => {
    let jsonBody = null;
    await accountController.syncAccounts(
      {
        user: { _id: userA },
        headers: {},
        body: { records: [{ localId: 'cash-2a', name: 'Cash in Hand', type: 'cash', balance: 999999 }] },
      },
      { status: () => ({ json: () => {} }), json: (b) => { jsonBody = b; } }
    );
    assert.equal(jsonBody.upgradeRequired, true);
    assert.equal(jsonBody.minProtocolVersion, 2);
    assert.equal((await Account.findOne({ userId: userA, localId: 'cash-2a' })).balance, 1750);

    // Long-offline v1 transaction upload -> pre_cutover_pending_review, balance untouched
    const res = await applyAtomicTransaction({
      userId: userA,
      txData: { localId: 'tx-legacy-1', type: 'expense', amount: 500, account: 'Cash in Hand', date: new Date() },
      operation: 'create',
      protocolVersion: 1,
    });
    assert.equal(res.transaction.ledgerStatus, 'pre_cutover_pending_review');
    assert.equal((await Account.findOne({ userId: userA, localId: 'cash-2a' })).balance, 1750);
  });

  test('9. READ_ONLY route matrix returns 503 MAINTENANCE_READ_ONLY with retryable: true', () => {
    const prev = process.env.LEDGER_WRITE_MODE;
    process.env.LEDGER_WRITE_MODE = 'READ_ONLY';
    try {
      let statusCode = null;
      let body = null;
      enforceLedgerWriteMode(
        {},
        { status: (c) => { statusCode = c; return { json: (b) => { body = b; } }; } },
        () => { throw new Error('Should not call next()'); }
      );
      assert.equal(statusCode, 503);
      assert.equal(body.code, 'MAINTENANCE_READ_ONLY');
      assert.equal(body.retryable, true);
      assert.equal(parseProtocolVersion({ headers: {} }), 1);
      assert.equal(parseProtocolVersion({ headers: { 'x-ledger-protocol-version': '2' } }), 2);
    } finally {
      if (prev === undefined) delete process.env.LEDGER_WRITE_MODE;
      else process.env.LEDGER_WRITE_MODE = prev;
    }
  });

  test('10. Revoked device acknowledgement returns 403 DEVICE_REVOKED', async () => {
    await DeviceSyncState.updateOne({ userId: userA, deviceId: 'dev-a1' }, { $set: { status: 'revoked' } });
    await assert.rejects(
      () => recordDeviceAck({ userId: userA, deviceId: 'dev-a1', protocolVersion: 2, ackSeq: 99, pendingCount: 0 }),
      (e) => e instanceof DeviceAckError && e.status === 403 && e.code === 'DEVICE_REVOKED'
    );
  });

  test('11. Browser storage reset creates new deviceId without resolving old device pending refs; unknown device ineligible', async () => {
    // Unknown device has no persisted DeviceSyncState
    const unknown = await DeviceSyncState.findOne({ userId: userA, deviceId: 'unknown-dev' });
    assert.equal(unknown, null);

    // Old device registers with an unresolved pending ref
    await recordDeviceAck({
      userId: userA,
      deviceId: 'dev-old',
      protocolVersion: 2,
      ackSeq: 1,
      pendingCount: 1,
      pendingTxRefs: [{ localId: 'tx-old-pending', entity: 'transactions' }],
    });

    // Browser storage reset -> new deviceId reports pendingCount: 0
    const newDevRes = await recordDeviceAck({
      userId: userA,
      deviceId: 'dev-new-after-reset',
      protocolVersion: 2,
      ackSeq: 1,
      pendingCount: 0,
      pendingTxRefs: [],
    });
    assert.equal(newDevRes.device.cutoverEligible, true);

    // Old device's pending ref must remain unresolved in DB
    const oldDev = await DeviceSyncState.findOne({ userId: userA, deviceId: 'dev-old' });
    const oldRef = oldDev.reportedPendingRefs.find((r) => r.localId === 'tx-old-pending');
    assert.equal(oldRef.state, 'reported');
  });

  test('12. Duplicate receipt creation does not duplicate transaction or ledger effects', async () => {
    const beforeBal = (await Account.findOne({ userId: userA, localId: 'cash-2a' })).balance;
    const r1 = await applyAtomicTransaction({
      userId: userA,
      txData: { localId: 'tx-dup-rec', type: 'expense', amount: 100, account: 'Cash in Hand', date: new Date() },
      operation: 'create',
      protocolVersion: 2,
      deviceId: 'dev-new-after-reset',
    });
    assert.equal(r1.transaction.revision, 1);

    // Duplicate UploadReceipt insert for same (userId, localId, txRevision) hits E11000
    await assert.rejects(
      () => UploadReceipt.create({ userId: userA, localId: 'tx-dup-rec', deviceId: 'dev-new-after-reset', txRevision: 1 }),
      { code: 11000 }
    );

    const ledgerCount = await BalanceLedger.countDocuments({ userId: userA, txLocalId: 'tx-dup-rec' });
    assert.equal(ledgerCount, 1);
    const afterBal = (await Account.findOne({ userId: userA, localId: 'cash-2a' })).balance;
    assert.equal(afterBal, beforeBal - 100);
  });
});
