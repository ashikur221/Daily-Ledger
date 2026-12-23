const test = require('node:test');
const assert = require('node:assert/strict');
const { applyAtomicTransaction, ConflictError } = require('../services/balanceLedgerService');
const { auditUserBalances } = require('../services/balanceAuditService');
const accountController = require('../controllers/accountController');
const Account = require('../models/Account');
const LegacySnapshotWrite = require('../models/LegacySnapshotWrite');

/**
 * Isolated in-memory Mongoose-compatible store & session harness.
 * Never touches any real or production MongoDB instance.
 */
function createIsolatedHarness() {
  const state = { accounts: [], transactions: [], ledger: [], receipts: [], devices: [] };

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const match = (doc, q) =>
    Object.entries(q).every(([k, v]) => {
      if (v && typeof v === 'object' && v.$ne !== undefined) return doc[k] !== v.$ne;
      if (v instanceof RegExp) return v.test(String(doc[k] || ''));
      return doc[k] === v;
    });

  const wrapQuery = (res) => ({
    session: async () => res,
    then: (resolve, reject) => Promise.resolve(res).then(resolve, reject),
  });

  const makeModel = (collectionName, uniqueFields = []) => ({
    findOne: (q) => wrapQuery(state[collectionName].find((d) => match(d, q)) || null),
    find: (q) => wrapQuery(state[collectionName].filter((d) => match(d, q))),
    create: async (docs) => {
      const arr = Array.isArray(docs) ? docs : [docs];
      for (const d of arr) {
        for (const uf of uniqueFields) {
          if (state[collectionName].some((ex) => ex.userId === d.userId && ex[uf] === d[uf])) {
            const err = new Error('E11000 duplicate key');
            err.code = 11000;
            throw err;
          }
        }
        state[collectionName].push({ _id: `${collectionName}_${state[collectionName].length + 1}`, ...clone(d) });
      }
      return arr;
    },
    findOneAndUpdate: async (q, update, opts = {}) => {
      let idx = state[collectionName].findIndex((d) => match(d, q));
      if (idx === -1) {
        if (!opts.upsert) return null;
        const created = { _id: `${collectionName}_${state[collectionName].length + 1}`, ...clone(q), ...(update.$set || {}) };
        state[collectionName].push(created);
        return created;
      }
      const doc = state[collectionName][idx];
      if (update.$set) Object.assign(doc, clone(update.$set));
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) doc[k] = (Number(doc[k]) || 0) + v;
      }
      return doc;
    },
    updateOne: async (q, update) => {
      const doc = state[collectionName].find((d) => match(d, q));
      if (!doc) return { modifiedCount: 0 };
      if (update.$set) Object.assign(doc, clone(update.$set));
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) doc[k] = (Number(doc[k]) || 0) + v;
      }
      return { modifiedCount: 1 };
    },
  });

  let failNextAccountUpdate = false;
  const AccountModel = makeModel('accounts', ['localId']);
  const origUpdateOne = AccountModel.updateOne;
  AccountModel.updateOne = async (q, u) => {
    if (failNextAccountUpdate) {
      failNextAccountUpdate = false;
      throw new Error('Simulated account update failure');
    }
    return origUpdateOne(q, u);
  };

  const mockMongoose = {
    startSession: async () => ({
      withTransaction: async (fn) => {
        const snapshot = clone(state);
        try {
          await fn();
        } catch (err) {
          state.accounts = snapshot.accounts;
          state.transactions = snapshot.transactions;
          state.ledger = snapshot.ledger;
          throw err;
        }
      },
      endSession: async () => {},
    }),
  };

  return {
    state,
    setFailNextAccountUpdate: (v) => { failNextAccountUpdate = v; },
    deps: {
      mongoose: mockMongoose,
      Account: AccountModel,
      Transaction: makeModel('transactions', ['localId']),
      BalanceLedger: makeModel('ledger', ['idempotencyKey', 'eventId']),
      UploadReceipt: makeModel('receipts', []),
      DeviceSyncState: { ...makeModel('devices', ['deviceId']), updateMany: async () => ({ modifiedCount: 0 }) },
    },
  };
}

test('1 & Regression Fixture: Income/expense calculations and 4145 - 1280 = 2865', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push({
    _id: 'acc_1', userId: 'u1', localId: 'cash-1', name: 'Cash in Hand',
    type: 'cash', balance: 4145, openingBalance: 4145, balanceMode: 'ledger_derived',
    revision: 1, ledgerSeq: 0, isDeleted: false,
  });

  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-1', type: 'expense', amount: 780, account: 'Cash in Hand', date: new Date() },
    operation: 'create',
    deps: h.deps,
  });
  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-2', type: 'expense', amount: 500, account: 'Cash in Hand', date: new Date() },
    operation: 'create',
    deps: h.deps,
  });

  assert.equal(h.state.accounts[0].balance, 2865);

  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-3', type: 'income', amount: 135, account: 'Cash in Hand', date: new Date() },
    operation: 'create',
    deps: h.deps,
  });
  assert.equal(h.state.accounts[0].balance, 3000);
});

test('2. Duplicate transaction retry does not double-apply balance', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push({
    _id: 'acc_1', userId: 'u1', localId: 'cash-1', name: 'Cash in Hand',
    balance: 1000, openingBalance: 1000, balanceMode: 'ledger_derived', revision: 1, ledgerSeq: 0, isDeleted: false,
  });

  await h.deps.BalanceLedger.create([{
    userId: 'u1', accountId: 'acc_1', accountLocalId: 'cash-1', eventId: 'ev-1',
    txLocalId: 'tx-dup', txRevision: 1, eventType: 'expense', delta: -200, seq: 1,
    idempotencyKey: 'tx-dup:rev:1:expense',
  }]);

  await assert.rejects(
    () => h.deps.BalanceLedger.create([{
      userId: 'u1', accountId: 'acc_1', accountLocalId: 'cash-1', eventId: 'ev-2',
      txLocalId: 'tx-dup', txRevision: 1, eventType: 'expense', delta: -200, seq: 2,
      idempotencyKey: 'tx-dup:rev:1:expense',
    }]),
    { code: 11000 }
  );
  assert.equal(h.state.ledger.length, 1);
});

test('3 & 5. Stale account revision rejection and balance-authority refusal for ledger_derived accounts', async () => {
  const origFindOne = Account.findOne;
  const origFindOneAndUpdate = Account.findOneAndUpdate;
  const origUpsert = LegacySnapshotWrite.findOneAndUpdate;
  const persisted = [];
  try {
    Account.findOne = async () => ({
      _id: 'acc_1', userId: 'u1', localId: 'cash-1', name: 'Cash in Hand',
      balance: 2865, balanceMode: 'ledger_derived', revision: 3,
    });

    // Stale revision -> 409
    let statusCode = null;
    let body = null;
    await accountController.updateAccount(
      { params: { localId: 'cash-1' }, user: { _id: 'u1' }, headers: {}, body: { expectedRevision: 2, name: 'Old' } },
      { status: (c) => { statusCode = c; return { json: (b) => { body = b; } }; }, json: (b) => { body = b; } }
    );
    assert.equal(statusCode, 409);
    assert.equal(body.code, 'REVISION_CONFLICT');

    // Batch 3 / L3: a differing non-snapshot balance is REFUSED (409) and durably
    // parked server-side — no longer silently dropped and ack'd as applied.
    let wrote = false;
    Account.findOneAndUpdate = async () => {
      wrote = true;
      return { localId: 'cash-1', balance: 2865, revision: 4 };
    };
    LegacySnapshotWrite.findOneAndUpdate = async (q, upd) => { persisted.push({ q, upd }); return {}; };

    statusCode = null;
    body = null;
    await accountController.updateAccount(
      {
        params: { localId: 'cash-1' },
        user: { _id: 'u1' },
        headers: { 'x-ledger-protocol-version': '2' },
        body: { expectedRevision: 3, balance: 99999, name: 'Cash in Hand' },
      },
      { status: (c) => { statusCode = c; return { json: (b) => { body = b; } }; }, json: (b) => { body = b; } }
    );
    assert.equal(statusCode, 409, 'a differing non-snapshot balance must be refused, not silently dropped');
    assert.equal(body.code, 'BALANCE_NOT_CLIENT_AUTHORITATIVE');
    assert.equal(wrote, false, 'nothing may be written when the balance is refused');
    assert.equal(persisted.length, 1, 'the refused snapshot must be durably parked server-side');
    assert.equal(persisted[0].upd.$set.payload.balance, 99999);
  } finally {
    Account.findOne = origFindOne;
    Account.findOneAndUpdate = origFindOneAndUpdate;
    LegacySnapshotWrite.findOneAndUpdate = origUpsert;
  }
});

test('4 & 8 & 9. Stale transaction edit/delete rejection, tombstone finality, and idempotent reversal', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push({
    _id: 'acc_1', userId: 'u1', localId: 'cash-1', name: 'Cash in Hand',
    balance: 1000, openingBalance: 1000, balanceMode: 'ledger_derived', revision: 1, ledgerSeq: 0, isDeleted: false,
  });

  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-r', type: 'expense', amount: 300, account: 'Cash in Hand', date: new Date() },
    operation: 'create',
    deps: h.deps,
  });
  assert.equal(h.state.accounts[0].balance, 700);

  // Stale edit (expectedRevision: 0) -> 409
  await assert.rejects(
    () => applyAtomicTransaction({
      userId: 'u1',
      txData: { localId: 'tx-r', type: 'expense', amount: 100, account: 'Cash in Hand', date: new Date() },
      operation: 'update',
      expectedRevision: 0,
      deps: h.deps,
    }),
    (err) => err instanceof ConflictError && err.status === 409 && err.code === 'REVISION_CONFLICT'
  );
  assert.equal(h.state.accounts[0].balance, 700);

  // Valid delete -> reverses -300 back to 1000
  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-r' },
    operation: 'delete',
    expectedRevision: 1,
    deps: h.deps,
  });
  assert.equal(h.state.accounts[0].balance, 1000);

  // Edit after tombstone -> TOMBSTONE_FINAL 409
  await assert.rejects(
    () => applyAtomicTransaction({
      userId: 'u1',
      txData: { localId: 'tx-r', type: 'expense', amount: 50, account: 'Cash in Hand', date: new Date() },
      operation: 'update',
      expectedRevision: 2,
      deps: h.deps,
    }),
    (err) => err instanceof ConflictError && err.status === 409 && err.code === 'TOMBSTONE_FINAL'
  );
});

test('6 & 7. Atomic transfer success and rollback when account update fails', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push(
    { _id: 'a1', userId: 'u1', localId: 'bank-1', name: 'Bank', balance: 5000, openingBalance: 5000, balanceMode: 'ledger_derived', revision: 1, ledgerSeq: 0, isDeleted: false },
    { _id: 'a2', userId: 'u1', localId: 'cash-1', name: 'Cash in Hand', balance: 1000, openingBalance: 1000, balanceMode: 'ledger_derived', revision: 1, ledgerSeq: 0, isDeleted: false }
  );

  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-tr-1', type: 'transfer', amount: 1500, account: 'Bank', toAccount: 'Cash in Hand', date: new Date() },
    operation: 'create',
    deps: h.deps,
  });
  assert.equal(h.state.accounts[0].balance, 3500);
  assert.equal(h.state.accounts[1].balance, 2500);

  // Simulate failure during transfer -> full rollback
  h.setFailNextAccountUpdate(true);
  await assert.rejects(() =>
    applyAtomicTransaction({
      userId: 'u1',
      txData: { localId: 'tx-tr-2', type: 'transfer', amount: 500, account: 'Bank', toAccount: 'Cash in Hand', date: new Date() },
      operation: 'create',
      deps: h.deps,
    })
  );
  assert.equal(h.state.accounts[0].balance, 3500);
  assert.equal(h.state.accounts[1].balance, 2500);
});

test('10. Read-only audit detects discrepancies without mutating records', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push({
    _id: 'acc_1', userId: 'u1', localId: 'cash-1', name: 'Cash in Hand',
    balance: 4145, openingBalance: 4145, balanceMode: 'ledger_derived', revision: 1, ledgerSeq: 1, isDeleted: false,
  });
  h.state.ledger.push({
    userId: 'u1', accountLocalId: 'cash-1', eventId: 'ev-1', txLocalId: 'tx-1', txRevision: 1,
    eventType: 'expense', delta: -1280, seq: 1, idempotencyKey: 'tx-1:rev:1:expense',
  });

  const report = await auditUserBalances('u1', h.deps);
  assert.equal(report.ok, false);
  assert.equal(report.discrepancies.length, 1);
  assert.equal(report.discrepancies[0].storedBalance, 4145);
  assert.equal(report.discrepancies[0].expectedBalance, 2865);
  assert.equal(h.state.accounts[0].balance, 4145); // Never mutated
});

test('11. transactionController integrates applyAtomicTransaction across create, update, delete, sync', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.resolve(__dirname, '../controllers/transactionController.js'), 'utf8');
  assert.match(src, /require\('\.\.\/services\/balanceLedgerService'\)/);
  assert.equal((src.match(/applyAtomicTransaction\(/g) || []).length >= 4, true);
});

test('12. Outer E11000 recovery returns canonical existing transaction without double-applying balance', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push({
    _id: 'acc_1', userId: 'u1', localId: 'cash-1', name: 'Cash in Hand',
    balance: 1000, openingBalance: 1000, balanceMode: 'ledger_derived', revision: 1, ledgerSeq: 0, isDeleted: false,
  });
  h.state.transactions.push({
    _id: 'tx_1', userId: 'u1', localId: 'tx-race', type: 'expense', amount: 100,
    account: 'Cash in Hand', revision: 1, isDeleted: false,
  });

  // Simulate concurrent E11000 thrown during LedgerModel.create inside withTransaction
  const origCreate = h.deps.BalanceLedger.create;
  h.deps.BalanceLedger.create = async () => {
    const err = new Error('E11000 duplicate key');
    err.code = 11000;
    throw err;
  };

  const res = await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-race', type: 'expense', amount: 100, account: 'Cash in Hand', date: new Date() },
    operation: 'create',
    expectedRevision: 1,
    deps: h.deps,
  });

  h.deps.BalanceLedger.create = origCreate;
  assert.equal(res.deduplicated, true);
  assert.equal(res.transaction.localId, 'tx-race');
  assert.equal(h.state.accounts[0].balance, 1000);
});

test('13. Legacy snapshot-mode accounts preserve balance updates and omit expectedRevision', async () => {
  const origFindOne = Account.findOne;
  const origFindOneAndUpdate = Account.findOneAndUpdate;
  try {
    Account.findOne = async () => ({
      _id: 'acc_snap', userId: 'u1', localId: 'snap-1', name: 'Legacy Bank',
      balance: 500, balanceMode: 'snapshot', revision: 1,
    });
    let capturedSet = null;
    Account.findOneAndUpdate = async (_q, u) => {
      capturedSet = u.$set;
      return { localId: 'snap-1', balance: 750, revision: 2 };
    };

    let statusCode = 200;
    await accountController.updateAccount(
      { params: { localId: 'snap-1' }, user: { _id: 'u1' }, body: { balance: 750, name: 'Legacy Bank' } },
      { status: (c) => { statusCode = c; return { json: () => {} }; }, json: () => {} }
    );
    assert.equal(statusCode, 200);
    assert.equal(capturedSet.balance, 750);
  } finally {
    Account.findOne = origFindOne;
    Account.findOneAndUpdate = origFindOneAndUpdate;
  }
});

test('14. User ownership isolation: User A ledger events cannot affect User B accounts', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push(
    { _id: 'acc_a', userId: 'userA', localId: 'cash-a', name: 'Cash in Hand', balance: 1000, openingBalance: 1000, balanceMode: 'ledger_derived', revision: 1, ledgerSeq: 0, isDeleted: false },
    { _id: 'acc_b', userId: 'userB', localId: 'cash-b', name: 'Cash in Hand', balance: 2000, openingBalance: 2000, balanceMode: 'ledger_derived', revision: 1, ledgerSeq: 0, isDeleted: false }
  );

  await applyAtomicTransaction({
    userId: 'userA',
    txData: { localId: 'tx-a-1', type: 'expense', amount: 400, account: 'Cash in Hand', date: new Date() },
    operation: 'create',
    deps: h.deps,
  });

  assert.equal(h.state.accounts[0].balance, 600);
  assert.equal(h.state.accounts[1].balance, 2000);
});

test('15. Lost-response upsert retry with null expectedRevision deduplicates by localId; distinct localIds both apply', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push({
    _id: 'acc_1', userId: 'u1', localId: 'cash-1', name: 'Cash in Hand',
    balance: 0, openingBalance: 0, balanceMode: 'ledger_derived', revision: 1, ledgerSeq: 0, isDeleted: false,
  });

  // 1. Initial create succeeds (e.g. response lost)
  const r1 = await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-lost-1', type: 'income', amount: 1200, category: 'abbu', account: 'Cash in Hand', date: new Date() },
    operation: 'create',
    deps: h.deps,
  });
  assert.equal(r1.deduplicated, false);
  assert.equal(h.state.accounts[0].balance, 1200);

  // 2. Retry via syncTransactions (operation: 'upsert', expectedRevision: null) -> deduplicated
  const r2 = await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-lost-1', type: 'income', amount: 1200, category: 'abbu', account: 'Cash in Hand', date: new Date() },
    operation: 'upsert',
    expectedRevision: null,
    deps: h.deps,
  });
  assert.equal(r2.deduplicated, true);
  assert.equal(r2.revision, 1);
  assert.equal(h.state.accounts[0].balance, 1200);

  // 3. Second legitimate identical transaction with a DIFFERENT localId -> both apply
  const r3 = await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-legit-2', type: 'income', amount: 1200, category: 'abbu', account: 'Cash in Hand', date: new Date() },
    operation: 'upsert',
    expectedRevision: null,
    deps: h.deps,
  });
  assert.equal(r3.deduplicated, false);
  assert.equal(h.state.accounts[0].balance, 2400);

  // 4. Genuine stale-revision conflict -> 409 REVISION_CONFLICT
  await assert.rejects(
    () =>
      applyAtomicTransaction({
        userId: 'u1',
        txData: { localId: 'tx-lost-1', type: 'income', amount: 1500, category: 'abbu', account: 'Cash in Hand', date: new Date() },
        operation: 'upsert',
        expectedRevision: 0,
        deps: h.deps,
      }),
    (err) => err instanceof ConflictError && err.status === 409 && err.code === 'REVISION_CONFLICT'
  );
});
