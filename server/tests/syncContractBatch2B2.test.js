const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Transaction = require('../models/Transaction');
const Account = require('../models/Account');
const Tool = require('../models/Tool');
const syncController = require('../controllers/syncController');
const { applyAtomicTransaction, ConflictError } = require('../services/balanceLedgerService');

/**
 * Minimal isolated in-memory harness for applyAtomicTransaction.
 * Never touches any real or production MongoDB instance.
 */
function makeTxHarness() {
  const state = { transactions: [] };
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const match = (doc, q) => Object.entries(q).every(([k, v]) => doc[k] === v);
  const wrapQuery = (res) => ({
    session: async () => res,
    then: (resolve, reject) => Promise.resolve(res).then(resolve, reject),
  });
  const emptyModel = {
    findOne: () => wrapQuery(null),
    find: () => wrapQuery([]),
    create: async (docs) => (Array.isArray(docs) ? docs : [docs]),
    updateOne: async () => ({ modifiedCount: 0 }),
    findOneAndUpdate: async () => null,
  };
  const TransactionModel = {
    findOne: (q) => wrapQuery(state.transactions.find((d) => match(d, q)) || null),
    find: () => wrapQuery([]),
    create: async (docs) => (Array.isArray(docs) ? docs : [docs]),
    findOneAndUpdate: async (q, update) => {
      let doc = state.transactions.find((d) => match(d, q));
      if (!doc) {
        doc = { _id: 'tx_new', ...clone(q), ...(update.$set || {}) };
        state.transactions.push(doc);
      } else if (update.$set) {
        Object.assign(doc, clone(update.$set));
      }
      return doc;
    },
  };
  const mockMongoose = {
    startSession: async () => ({
      withTransaction: async (fn) => { await fn(); },
      endSession: async () => {},
    }),
  };
  return {
    state,
    deps: {
      mongoose: mockMongoose,
      Transaction: TransactionModel,
      Account: emptyModel,
      BalanceLedger: { ...emptyModel },
      UploadReceipt: { ...emptyModel },
      DeviceSyncState: { updateMany: async () => ({ modifiedCount: 0 }) },
    },
  };
}

test('C3: /sync/pull returns the authoritative server revision for transactions and accounts', async () => {
  const origTxFind = Transaction.find;
  const origAccFind = Account.find;
  const origToolFind = Tool.find;
  try {
    Transaction.find = () => ({
      lean: async () => ([
        { localId: 'tx-1', type: 'expense', amount: 10, revision: 7, isDeleted: false, updatedAt: new Date() },
      ]),
    });
    Account.find = () => ({
      lean: async () => ([
        { localId: 'acc-1', name: 'Cash in Hand', revision: 3, isDeleted: false, updatedAt: new Date() },
      ]),
    });
    Tool.find = () => ({ lean: async () => ([]) });

    let payload = null;
    await syncController.pullDeltas(
      { user: { _id: 'u1' }, query: {} },
      { json: (b) => { payload = b; }, status: () => ({ json: () => {} }) }
    );

    assert.equal(payload.transactions.length, 1);
    assert.equal(payload.transactions[0].revision, 7);
    assert.equal(payload.accounts.length, 1);
    assert.equal(payload.accounts[0].revision, 3);
  } finally {
    Transaction.find = origTxFind;
    Account.find = origAccFind;
    Tool.find = origToolFind;
  }
});

test('C7: protocol v1 update without expectedRevision succeeds (legacy compatibility)', async () => {
  const h = makeTxHarness();
  h.state.transactions.push({
    _id: 'tx_1', userId: 'u1', localId: 'tx-legacy', type: 'expense',
    amount: 100, account: 'Ghost', revision: 1, isDeleted: false,
  });

  const res = await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-legacy', type: 'expense', amount: 250, account: 'Ghost', date: new Date() },
    operation: 'update',
    expectedRevision: undefined,
    protocolVersion: 1,
    deps: h.deps,
  });

  assert.equal(res.revision, 2);
  assert.equal(h.state.transactions[0].amount, 250);
});

test('C7: protocol v2 update without expectedRevision is still rejected with 409', async () => {
  const h = makeTxHarness();
  h.state.transactions.push({
    _id: 'tx_1', userId: 'u1', localId: 'tx-v2', type: 'expense',
    amount: 100, account: 'Ghost', revision: 1, isDeleted: false,
  });

  await assert.rejects(
    () => applyAtomicTransaction({
      userId: 'u1',
      txData: { localId: 'tx-v2', type: 'expense', amount: 250, account: 'Ghost', date: new Date() },
      operation: 'update',
      expectedRevision: undefined,
      protocolVersion: 2,
      deps: h.deps,
    }),
    (err) => err instanceof ConflictError && err.status === 409 && err.code === 'REVISION_CONFLICT'
  );
});

test('C7: v1 clients that DO send a stale expectedRevision are still protected', async () => {
  const h = makeTxHarness();
  h.state.transactions.push({
    _id: 'tx_1', userId: 'u1', localId: 'tx-stale', type: 'expense',
    amount: 100, account: 'Ghost', revision: 5, isDeleted: false,
  });

  await assert.rejects(
    () => applyAtomicTransaction({
      userId: 'u1',
      txData: { localId: 'tx-stale', type: 'expense', amount: 250, account: 'Ghost', date: new Date() },
      operation: 'update',
      expectedRevision: 1,
      protocolVersion: 1,
      deps: h.deps,
    }),
    (err) => err instanceof ConflictError && err.status === 409 && err.code === 'REVISION_CONFLICT'
  );
});

test('C7: transactionController forwards the negotiated protocolVersion to PUT and DELETE', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../controllers/transactionController.js'), 'utf8');
  const forwarded = src.match(/protocolVersion: parseProtocolVersion\(req\)/g) || [];
  assert.equal(forwarded.length >= 2, true, 'update and delete must forward protocolVersion');
  assert.match(src, /require\('\.\.\/middleware\/ledgerWriteMode'\)/);
});
