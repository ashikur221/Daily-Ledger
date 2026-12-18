const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MONEY_DECIMALS,
  toMoney,
  roundMoney,
  addMoney,
  subMoney,
  sumMoney,
  isSafeMoney,
  isValidMoneyAmount,
  nearlyEqualMoney,
} = require('../services/money');
const { applyAtomicTransaction, computeTxEffects } = require('../services/balanceLedgerService');
const { auditUserBalances } = require('../services/balanceAuditService');
const { validateReconciliation } = require('../services/restoreService');
const transactionController = require('../controllers/transactionController');

/**
 * Phase 4D — Money precision & rounding (server).
 *
 * Pure coverage pins the canonical money rules (2-decimal BDT, half away from
 * zero, non-finite coerce/reject, round-once-at-boundaries). Runtime coverage
 * executes the REAL ledger/audit services against the isolated in-memory
 * Mongoose-compatible harness so the persisted amount, the ledger delta and the
 * derived account balance are verified to stay at currency precision when money
 * is written, aggregated and reconciled. Never touches a real MongoDB.
 */

// ---------------------------------------------------------------------------
// isolated in-memory Mongoose-compatible harness (mirrors balanceIntegrityBatch1)
// ---------------------------------------------------------------------------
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
      const idx = state[collectionName].findIndex((d) => match(d, q));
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
    deps: {
      mongoose: mockMongoose,
      Account: makeModel('accounts', ['localId']),
      Transaction: makeModel('transactions', ['localId']),
      BalanceLedger: makeModel('ledger', ['idempotencyKey', 'eventId']),
      UploadReceipt: makeModel('receipts', []),
      DeviceSyncState: { ...makeModel('devices', ['deviceId']), updateMany: async () => ({ modifiedCount: 0 }) },
    },
  };
}

const ledgerAccount = (over) => ({
  userId: 'u1',
  type: 'bank',
  balance: 0,
  openingBalance: 0,
  balanceMode: 'ledger_derived',
  revision: 1,
  ledgerSeq: 0,
  isDeleted: false,
  ...over,
});

// ---------------------------------------------------------------------------
// 1. Canonical money rules — pure
// ---------------------------------------------------------------------------

test('4D the currency precision is 2 decimals and non-finite values coerce to 0', () => {
  assert.equal(MONEY_DECIMALS, 2);
  assert.equal(toMoney('12.5'), 12.5);
  assert.equal(toMoney(NaN), 0);
  assert.equal(toMoney(Infinity), 0);
  assert.equal(toMoney(-Infinity), 0);
  assert.equal(toMoney(undefined), 0);
  assert.equal(toMoney(null), 0);
});

test('4D currency rounding is 2-decimal, half away from zero, and binary-safe', () => {
  assert.equal(roundMoney(0.1 + 0.2), 0.3); // 0.30000000000000004 → 0.3
  assert.equal(roundMoney(1.005), 1.01); // exact .5 boundary
  assert.equal(roundMoney(2.675), 2.68); // toFixed would wrongly give 2.67
  assert.equal(roundMoney(-1.005), -1.01); // symmetric for debits
  assert.equal(roundMoney(-0.004), 0); // no -0
  assert.equal(Object.is(roundMoney(-0.004), 0), true);
  assert.equal(roundMoney(NaN), 0);
  assert.equal(roundMoney(Infinity), 0);
});

test('4D arithmetic rounds once, so repeated operations never drift', () => {
  assert.equal(addMoney(0.1, 0.2), 0.3);
  assert.equal(subMoney(1, 0.9), 0.1);

  let running = 99;
  for (let i = 0; i < 10; i += 1) running = addMoney(running, 0.1);
  assert.equal(running, 100);

  assert.equal(sumMoney([0.1, 0.2, 0.3]), 0.6);
  assert.equal(sumMoney(new Array(10).fill(0.1)), 1);
  assert.equal(sumMoney([]), 0);
  assert.equal(sumMoney(null), 0);
  assert.equal(sumMoney(['1.25', '2.75', 'bad']), 4);
});

test('4D invalid / unsafe monetary values are distinguished from valid ones', () => {
  assert.equal(isSafeMoney('100'), true);
  assert.equal(isSafeMoney(Infinity), false);
  assert.equal(isSafeMoney(NaN), false);
  assert.equal(isSafeMoney(1e300), false);
  assert.equal(isValidMoneyAmount(100), true);
  assert.equal(isValidMoneyAmount(0), false);
  assert.equal(isValidMoneyAmount(-5), false);
  assert.equal(isValidMoneyAmount(Infinity), false);
  assert.equal(isValidMoneyAmount(NaN), false);
});

test('4D comparison tolerates sub-cent drift but not a real discrepancy', () => {
  assert.equal(nearlyEqualMoney(1.0000000000000002, 1), true);
  assert.equal(nearlyEqualMoney(1.01, 1), false);
});

// ---------------------------------------------------------------------------
// 2. computeTxEffects — the ledger boundary
// ---------------------------------------------------------------------------

test('4D computeTxEffects rounds each amount to currency precision', () => {
  const eff = computeTxEffects({ type: 'expense', amount: 0.1 + 0.2, account: 'Bank' });
  assert.deepEqual(eff.map((e) => [e.eventType, e.delta]), [['expense', -0.3]]);
});

test('4D computeTxEffects yields no balance effect for a non-finite or non-positive amount', () => {
  assert.deepEqual(computeTxEffects({ type: 'income', amount: NaN, account: 'Bank' }), []);
  assert.deepEqual(computeTxEffects({ type: 'income', amount: Infinity, account: 'Bank' }), []);
  assert.deepEqual(computeTxEffects({ type: 'expense', amount: 0, account: 'Bank' }), []);
  assert.deepEqual(computeTxEffects({ type: 'expense', amount: -5, account: 'Bank' }), []);
});

test('4D computeTxEffects rounds a transfer fee and never lets a negative fee credit the source', () => {
  const eff = computeTxEffects({ type: 'transfer', amount: 100, fee: 0.005, account: 'Bank', toAccount: 'Cash' });
  assert.deepEqual(
    eff.map((e) => [e.eventType, e.delta]),
    [['transfer_debit', -100], ['fee', -0.01], ['transfer_credit', 100]]
  );

  const negative = computeTxEffects({ type: 'transfer', amount: 100, fee: -5, account: 'Bank', toAccount: 'Cash' });
  assert.deepEqual(negative.map((e) => e.eventType), ['transfer_debit', 'transfer_credit']);
});

// ---------------------------------------------------------------------------
// 3. Persist & aggregate — runtime
// ---------------------------------------------------------------------------

test('4D applyAtomicTransaction persists a currency-precise amount and ledger delta', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push(ledgerAccount({ _id: 'a1', localId: 'bank-1', name: 'Bank' }));

  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-a', type: 'income', amount: 0.1 + 0.2, account: 'bank-1', date: new Date() },
    operation: 'create',
    protocolVersion: 2,
    deps: h.deps,
  });

  assert.equal(h.state.transactions[0].amount, 0.3);
  assert.equal(h.state.ledger[0].delta, 0.3);
  assert.equal(h.state.accounts[0].balance, 0.3);
});

test('4D repeated ledger deltas stay currency-precise and the derived balance rounds cleanly at the boundary', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push(ledgerAccount({ _id: 'a1', localId: 'bank-1', name: 'Bank' }));

  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-1', type: 'income', amount: 0.1, account: 'bank-1', date: new Date() },
    operation: 'create',
    protocolVersion: 2,
    deps: h.deps,
  });
  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-2', type: 'income', amount: 0.2, account: 'bank-1', date: new Date() },
    operation: 'create',
    protocolVersion: 2,
    deps: h.deps,
  });

  // Every persisted delta is exactly a currency minor unit, so the accumulator
  // never diverges by more than the tolerance and normalises exactly.
  assert.deepEqual(h.state.ledger.map((e) => e.delta), [0.1, 0.2]);
  assert.equal(nearlyEqualMoney(h.state.accounts[0].balance, 0.3), true);
  assert.equal(roundMoney(h.state.accounts[0].balance), 0.3);
});

test('4D the audit tolerates sub-cent ledger drift but flags a real discrepancy', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push(ledgerAccount({
    _id: 'a1', localId: 'cash-1', name: 'Cash in Hand', type: 'cash',
    balance: 100.30000000000001, openingBalance: 100,
  }));
  h.state.ledger.push(
    { userId: 'u1', accountLocalId: 'cash-1', eventId: 'ev-1', txLocalId: 't1', txRevision: 1, eventType: 'income', delta: 0.1, seq: 1, idempotencyKey: 't1:rev:1:income' },
    { userId: 'u1', accountLocalId: 'cash-1', eventId: 'ev-2', txLocalId: 't2', txRevision: 1, eventType: 'income', delta: 0.2, seq: 2, idempotencyKey: 't2:rev:1:income' }
  );

  const clean = await auditUserBalances('u1', h.deps);
  assert.equal(clean.discrepancies.length, 0);

  h.state.accounts[0].balance = 101;
  const dirty = await auditUserBalances('u1', h.deps);
  assert.equal(dirty.discrepancies.length, 1);
  assert.equal(dirty.discrepancies[0].expectedBalance, 100.3);
});

// ---------------------------------------------------------------------------
// 4. Restore reconciliation — pure
// ---------------------------------------------------------------------------

test('4D restore reconciliation tolerates sub-cent drift but rejects a real discrepancy', () => {
  const envelope = (balance) => ({
    accounts: [{ localId: 'acc-1', balanceMode: 'ledger_derived', openingBalance: 100, balance }],
    balanceLedger: [
      { accountLocalId: 'acc-1', delta: 0.1 },
      { accountLocalId: 'acc-1', delta: 0.2 },
    ],
  });

  assert.equal(validateReconciliation(envelope(100.3)).length, 0);
  assert.equal(validateReconciliation(envelope(100.30000000000001)).length, 0);

  const wrong = validateReconciliation(envelope(101));
  assert.equal(wrong.length, 1);
  assert.equal(wrong[0].accountLocalId, 'acc-1');
  assert.equal(wrong[0].expectedBalance, 100.3);
});

// ---------------------------------------------------------------------------
// 5. HTTP boundary — invalid amounts are refused before any write
// ---------------------------------------------------------------------------

test('4D the transaction controller rejects a non-finite amount before any write', async () => {
  let statusCode = 200;
  let body = null;
  const res = { status: (c) => { statusCode = c; return { json: (b) => { body = b; } }; }, json: (b) => { body = b; } };

  await transactionController.createTransaction(
    { body: { localId: 'tx-1', type: 'expense', amount: Infinity, date: new Date() }, user: { _id: 'u1' }, headers: {}, query: {} },
    res
  );
  assert.equal(statusCode, 400);
  assert.match(body.message, /finite, non-negative/);

  statusCode = 200;
  await transactionController.updateTransaction(
    { params: { localId: 'tx-1' }, body: { amount: NaN }, user: { _id: 'u1' }, headers: {}, query: {} },
    res
  );
  assert.equal(statusCode, 400);
  assert.match(body.message, /finite, non-negative/);
});
