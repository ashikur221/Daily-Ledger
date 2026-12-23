const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Account = require('../models/Account');
const Transaction = require('../models/Transaction');
const BalanceLedger = require('../models/BalanceLedger');
const { applyAtomicTransaction, ConflictError } = require('../services/balanceLedgerService');
const { auditUserBalances } = require('../services/balanceAuditService');
const accountController = require('../controllers/accountController');

// Safety: never use production MONGODB_URI
delete process.env.MONGODB_URI;

const rawUri = process.env.MONGO_REPLICA_TEST_URI || 'mongodb://127.0.0.1:27017/daily_ledger_ci_test?replicaSet=rs0';
const TEST_URI = rawUri.replace(/\/[^/?]+(\?|$)/, '/daily_ledger_batch1_replica_test$1');

test.describe('Batch 1 — Real MongoDB Replica Set Integration Tests', () => {
  let userA;
  let userB;

  test.before(async () => {
    assert.match(TEST_URI, /^mongodb:\/\/(127\.0\.0\.1|localhost):/, 'Test URI must be local only');
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 10000 });
    await mongoose.connection.db.dropDatabase();
    await Promise.all([Account.syncIndexes(), Transaction.syncIndexes(), BalanceLedger.syncIndexes()]);
    userA = new mongoose.Types.ObjectId();
    userB = new mongoose.Types.ObjectId();
  });

  test.after(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.db.dropDatabase();
      await mongoose.disconnect();
    }
  });

  test('1. Income and expense ledger application', async () => {
    await Account.create({
      userId: userA, localId: 'cash-a1', name: 'Cash in Hand', type: 'cash',
      balance: 4145, openingBalance: 4145, balanceMode: 'ledger_derived',
    });

    await applyAtomicTransaction({
      userId: userA,
      txData: { localId: 'tx-1', type: 'expense', amount: 780, account: 'Cash in Hand', date: new Date() },
      operation: 'create',
    });
    await applyAtomicTransaction({
      userId: userA,
      txData: { localId: 'tx-2', type: 'expense', amount: 500, account: 'Cash in Hand', date: new Date() },
      operation: 'create',
    });

    const acc = await Account.findOne({ userId: userA, localId: 'cash-a1' });
    assert.equal(acc.balance, 2865);

    await applyAtomicTransaction({
      userId: userA,
      txData: { localId: 'tx-3', type: 'income', amount: 135, account: 'Cash in Hand', date: new Date() },
      operation: 'create',
    });
    const accAfter = await Account.findOne({ userId: userA, localId: 'cash-a1' });
    assert.equal(accAfter.balance, 3000);
  });

  test('2 & 3. Duplicate idempotency key and concurrent duplicate requests', async () => {
    const [r1, r2] = await Promise.all([
      applyAtomicTransaction({
        userId: userA,
        txData: { localId: 'tx-conc-1', type: 'expense', amount: 100, account: 'Cash in Hand', date: new Date() },
        operation: 'create',
      }),
      applyAtomicTransaction({
        userId: userA,
        txData: { localId: 'tx-conc-1', type: 'expense', amount: 100, account: 'Cash in Hand', date: new Date() },
        operation: 'create',
      }),
    ]);

    assert.ok(r1.transaction);
    assert.ok(r2.transaction);
    const acc = await Account.findOne({ userId: userA, localId: 'cash-a1' });
    assert.equal(acc.balance, 2900);
  });

  test('4. Transaction rollback after account update failure', async () => {
    const origUpdateOne = Account.updateOne.bind(Account);
    Account.updateOne = async () => { throw new Error('Simulated DB failure'); };
    try {
      await assert.rejects(() =>
        applyAtomicTransaction({
          userId: userA,
          txData: { localId: 'tx-rb-1', type: 'expense', amount: 500, account: 'Cash in Hand', date: new Date() },
          operation: 'create',
        })
      );
    } finally {
      Account.updateOne = origUpdateOne;
    }
    const tx = await Transaction.findOne({ userId: userA, localId: 'tx-rb-1' });
    assert.equal(tx, null);
    const acc = await Account.findOne({ userId: userA, localId: 'cash-a1' });
    assert.equal(acc.balance, 2900);
  });

  test('5 & 6. Atomic transfer debit/credit and rollback when destination update fails', async () => {
    await Account.create({
      userId: userA, localId: 'bank-a1', name: 'Bank', type: 'bank',
      balance: 5000, openingBalance: 5000, balanceMode: 'ledger_derived',
    });

    await applyAtomicTransaction({
      userId: userA,
      txData: { localId: 'tx-tr-1', type: 'transfer', amount: 1000, account: 'Bank', toAccount: 'Cash in Hand', date: new Date() },
      operation: 'create',
    });

    const bank = await Account.findOne({ userId: userA, localId: 'bank-a1' });
    const cash = await Account.findOne({ userId: userA, localId: 'cash-a1' });
    assert.equal(bank.balance, 4000);
    assert.equal(cash.balance, 3900);

    // Fail on second updateOne (destination credit) -> full rollback
    const origUpdateOne = Account.updateOne.bind(Account);
    let calls = 0;
    Account.updateOne = async (...args) => {
      calls += 1;
      if (calls === 2) throw new Error('Destination credit failed');
      return origUpdateOne(...args);
    };
    try {
      await assert.rejects(() =>
        applyAtomicTransaction({
          userId: userA,
          txData: { localId: 'tx-tr-fail', type: 'transfer', amount: 500, account: 'Bank', toAccount: 'Cash in Hand', date: new Date() },
          operation: 'create',
        })
      );
    } finally {
      Account.updateOne = origUpdateOne;
    }
    const bankAfter = await Account.findOne({ userId: userA, localId: 'bank-a1' });
    const cashAfter = await Account.findOne({ userId: userA, localId: 'cash-a1' });
    assert.equal(bankAfter.balance, 4000);
    assert.equal(cashAfter.balance, 3900);
  });

  test('7 & 10. Concurrent account revision conflicts and legacy snapshot protection', async () => {
    const acc = await Account.findOne({ userId: userA, localId: 'cash-a1' });
    let statusCode = 200;
    let body = null;
    await accountController.updateAccount(
      { params: { localId: 'cash-a1' }, user: { _id: userA }, body: { expectedRevision: acc.revision - 1, name: 'Stale' } },
      { status: (c) => { statusCode = c; return { json: (b) => { body = b; } }; }, json: (b) => { body = b; } }
    );
    assert.equal(statusCode, 409);
    assert.equal(body.code, 'REVISION_CONFLICT');

    // Attempt legacy snapshot balance overwrite
    await accountController.updateAccount(
      { params: { localId: 'cash-a1' }, user: { _id: userA }, body: { expectedRevision: acc.revision, balance: 999999, name: 'Cash in Hand' } },
      { status: () => ({ json: () => {} }), json: () => {} }
    );
    const after = await Account.findOne({ userId: userA, localId: 'cash-a1' });
    assert.equal(after.balance, 3900);
  });

  test('8 & 9. Transaction edit/reversal and deletion tombstone finality', async () => {
    await applyAtomicTransaction({
      userId: userA,
      txData: { localId: 'tx-edit-1', type: 'expense', amount: 200, account: 'Cash in Hand', date: new Date() },
      operation: 'create',
    });
    assert.equal((await Account.findOne({ userId: userA, localId: 'cash-a1' })).balance, 3700);

    await applyAtomicTransaction({
      userId: userA,
      txData: { localId: 'tx-edit-1', type: 'expense', amount: 50, account: 'Cash in Hand', date: new Date() },
      operation: 'update',
      expectedRevision: 1,
    });
    assert.equal((await Account.findOne({ userId: userA, localId: 'cash-a1' })).balance, 3850);

    await applyAtomicTransaction({
      userId: userA,
      txData: { localId: 'tx-edit-1' },
      operation: 'delete',
      expectedRevision: 2,
    });
    assert.equal((await Account.findOne({ userId: userA, localId: 'cash-a1' })).balance, 3900);

    await assert.rejects(
      () =>
        applyAtomicTransaction({
          userId: userA,
          txData: { localId: 'tx-edit-1', type: 'expense', amount: 10, account: 'Cash in Hand', date: new Date() },
          operation: 'update',
          expectedRevision: 3,
        }),
      (err) => err instanceof ConflictError && err.code === 'TOMBSTONE_FINAL'
    );
  });

  test('11 & 12. Cross-user isolation and read-only audit without mutation', async () => {
    await Account.create({
      userId: userB, localId: 'cash-b1', name: 'Cash in Hand', type: 'cash',
      balance: 2000, openingBalance: 2000, balanceMode: 'ledger_derived',
    });

    const auditA = await auditUserBalances(userA);
    assert.equal(auditA.ok, true);

    const accB = await Account.findOne({ userId: userB, localId: 'cash-b1' });
    assert.equal(accB.balance, 2000);
  });
});
