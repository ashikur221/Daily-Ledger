const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Account = require('../models/Account');
const Transaction = require('../models/Transaction');
const BalanceLedger = require('../models/BalanceLedger');
const DeviceSyncState = require('../models/DeviceSyncState');
const UploadReceipt = require('../models/UploadReceipt');
const { applyAtomicTransaction, ConflictError } = require('../services/balanceLedgerService');
const transactionController = require('../controllers/transactionController');

delete process.env.MONGODB_URI;
const rawUri = process.env.MONGO_REPLICA_TEST_URI || 'mongodb://127.0.0.1:27017/daily_ledger_batch2b1_test?replicaSet=rs0';
const TEST_URI = rawUri.replace(/\/[^/?]+(\?|$)/, '/daily_ledger_batch2b1_test$1');

test.describe('Batch 2B-1 — Real MongoDB 8.0 Replica Set Sync Contract Tests', () => {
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

  test('1. Existing transaction with null or missing expectedRevision under protocol v2 returns 409 REVISION_CONFLICT', async () => {
    await Account.create({
      userId: userA, localId: 'cash-2b1', name: 'Cash in Hand', type: 'cash',
      balance: 1000, openingBalance: 1000, balanceMode: 'ledger_derived',
    });

    await applyAtomicTransaction({
      userId: userA,
      txData: { localId: 'tx-2b1-1', type: 'expense', amount: 100, account: 'Cash in Hand', date: new Date() },
      operation: 'create',
      protocolVersion: 2,
    });

    // null expectedRevision under v2 -> 409
    await assert.rejects(
      () => applyAtomicTransaction({
        userId: userA,
        txData: { localId: 'tx-2b1-1', type: 'expense', amount: 200, account: 'Cash in Hand', date: new Date() },
        operation: 'upsert',
        expectedRevision: null,
        protocolVersion: 2,
      }),
      (err) => err instanceof ConflictError && err.status === 409 && err.code === 'REVISION_CONFLICT'
    );

    // missing expectedRevision under v2 -> 409
    await assert.rejects(
      () => applyAtomicTransaction({
        userId: userA,
        txData: { localId: 'tx-2b1-1', type: 'expense', amount: 200, account: 'Cash in Hand', date: new Date() },
        operation: 'upsert',
        expectedRevision: undefined,
        protocolVersion: 2,
      }),
      (err) => err instanceof ConflictError && err.status === 409 && err.code === 'REVISION_CONFLICT'
    );
  });

  test('2. syncTransactions returns syncedItems with revision, deduplicated, and canonical serverRecord', async () => {
    let body = null;
    await transactionController.syncTransactions(
      {
        user: { _id: userA },
        headers: { 'x-ledger-protocol-version': '2' },
        body: {
          records: [
            { localId: 'tx-2b1-new', type: 'expense', amount: 50, account: 'Cash in Hand', date: new Date(), expectedRevision: null },
          ],
        },
      },
      { status: () => ({ json: () => {} }), json: (b) => { body = b; } }
    );

    assert.deepEqual(body.synced, ['tx-2b1-new']);
    assert.equal(body.syncedItems.length, 1);
    assert.equal(body.syncedItems[0].localId, 'tx-2b1-new');
    assert.equal(body.syncedItems[0].revision, 1);
    assert.equal(body.syncedItems[0].deduplicated, false);
    assert.equal(body.syncedItems[0].ledgerStatus, 'ledger_applied');
    assert.equal(body.syncedItems[0].serverRecord.amount, 50);

    // Cross-user isolation
    const accB = await Account.findOne({ userId: userB, localId: 'cash-2b1' });
    assert.equal(accB, null);
  });
});
