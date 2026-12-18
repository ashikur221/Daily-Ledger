const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applyAtomicTransaction,
  computeTxEffects,
  resolveAccount,
} = require('../services/balanceLedgerService');

/**
 * Phase 4C — Ledger completeness & account linkage.
 *
 * Isolated in-memory Mongoose-compatible store & session harness (mirrors the
 * Pattern used by balanceIntegrityBatch1). Never touches a real MongoDB.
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
  userId: 'u1', balanceMode: 'ledger_derived', revision: 1, ledgerSeq: 0, isDeleted: false, ...over,
});

// ---------------------------------------------------------------------------
// 1. computeTxEffects — pure
// ---------------------------------------------------------------------------

test('4C computeTxEffects records a transfer fee as its own source-account event', () => {
  const eff = computeTxEffects({ type: 'transfer', amount: 100, fee: 5, account: 'Bank', toAccount: 'Cash' });
  assert.deepEqual(
    eff.map((e) => [e.eventType, e.delta, e.accountRef]),
    [
      ['transfer_debit', -100, 'Bank'],
      ['fee', -5, 'Bank'],
      ['transfer_credit', 100, 'Cash'],
    ]
  );
});

test('4C computeTxEffects leaves a legacy fee-less transfer unchanged (no fee event)', () => {
  const eff = computeTxEffects({ type: 'transfer', amount: 100, account: 'Bank', toAccount: 'Cash' });
  assert.equal(eff.length, 2);
  assert.deepEqual(eff.map((e) => e.eventType), ['transfer_debit', 'transfer_credit']);
});

// ---------------------------------------------------------------------------
// 2. Transfer fee accounting — source includes the fee exactly once
// ---------------------------------------------------------------------------

test('4C a transfer fee is applied to the source exactly once; the destination credit is the amount only', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push(
    ledgerAccount({ _id: 'a1', localId: 'bank-1', name: 'Bank', balance: 5000, openingBalance: 5000 }),
    ledgerAccount({ _id: 'a2', localId: 'cash-1', name: 'Cash in Hand', balance: 1000, openingBalance: 1000 })
  );

  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tr-fee', type: 'transfer', amount: 1500, fee: 25, account: 'Bank', toAccount: 'Cash in Hand', date: new Date() },
    operation: 'create',
    deps: h.deps,
  });

  assert.equal(h.state.accounts[0].balance, 3475); // 5000 − 1500 − 25
  assert.equal(h.state.accounts[1].balance, 2500); // 1000 + 1500 (fee not credited)

  const feeEvents = h.state.ledger.filter((e) => e.eventType === 'fee');
  assert.equal(feeEvents.length, 1, 'the fee is recorded exactly once');
  assert.equal(feeEvents[0].delta, -25);
  assert.equal(feeEvents[0].accountLocalId, 'bank-1');
});

test('4C a replayed transfer create is de-duplicated and never applies the fee a second time', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push(
    ledgerAccount({ _id: 'a1', localId: 'bank-1', name: 'Bank', balance: 5000, openingBalance: 5000 }),
    ledgerAccount({ _id: 'a2', localId: 'cash-1', name: 'Cash in Hand', balance: 1000, openingBalance: 1000 })
  );
  const payload = { localId: 'tr-fee', type: 'transfer', amount: 1500, fee: 25, account: 'Bank', toAccount: 'Cash in Hand', date: new Date() };

  await applyAtomicTransaction({ userId: 'u1', txData: payload, operation: 'create', deps: h.deps });
  const replay = await applyAtomicTransaction({ userId: 'u1', txData: payload, operation: 'create', deps: h.deps });

  assert.equal(replay.deduplicated, true);
  assert.equal(h.state.accounts[0].balance, 3475, 'the balance is unchanged on replay');
  assert.equal(h.state.accounts[1].balance, 2500);
  assert.equal(h.state.ledger.filter((e) => e.eventType === 'fee').length, 1);
});

test('4C deleting a transfer reverses the debit, the credit and the fee', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push(
    ledgerAccount({ _id: 'a1', localId: 'bank-1', name: 'Bank', balance: 5000, openingBalance: 5000 }),
    ledgerAccount({ _id: 'a2', localId: 'cash-1', name: 'Cash in Hand', balance: 1000, openingBalance: 1000 })
  );

  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tr-fee', type: 'transfer', amount: 1500, fee: 25, account: 'Bank', toAccount: 'Cash in Hand', date: new Date() },
    operation: 'create',
    deps: h.deps,
  });
  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tr-fee' },
    operation: 'delete',
    expectedRevision: 1,
    deps: h.deps,
  });

  assert.equal(h.state.accounts[0].balance, 5000, 'source restored (fee reversed too)');
  assert.equal(h.state.accounts[1].balance, 1000, 'destination restored');
  assert.equal(h.state.ledger.filter((e) => e.eventType === 'reversal').length, 3);
});

// ---------------------------------------------------------------------------
// 3. Account resolution — prefer localId, reject ambiguity
// ---------------------------------------------------------------------------

test('4C resolveAccount prefers the stable localId over a (renamed) name', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push(ledgerAccount({ _id: 'a1', localId: 'bank-1', name: 'Renamed Bank', balance: 100, openingBalance: 100 }));

  const acc = await resolveAccount({ userId: 'u1', accountRef: 'bank-1', session: null, AccountModel: h.deps.Account });
  assert.equal(acc.localId, 'bank-1');
});

test('4C resolveAccount resolves a unique legacy name but rejects an ambiguous one', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push(
    ledgerAccount({ _id: 'a1', localId: 'bank-1', name: 'Bank', balance: 100, openingBalance: 100 }),
    ledgerAccount({ _id: 'w1', localId: 'w-1', name: 'Wallet', balance: 100, openingBalance: 100 }),
    ledgerAccount({ _id: 'w2', localId: 'w-2', name: 'Wallet', balance: 200, openingBalance: 200 })
  );

  const unique = await resolveAccount({ userId: 'u1', accountRef: 'Bank', session: null, AccountModel: h.deps.Account });
  assert.equal(unique.localId, 'bank-1');

  const ambiguous = await resolveAccount({ userId: 'u1', accountRef: 'Wallet', session: null, AccountModel: h.deps.Account });
  assert.equal(ambiguous, null, 'an ambiguous name must not be guessed');
});

test('4C an ambiguous name-only transaction posts no balance effect', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push(
    ledgerAccount({ _id: 'w1', localId: 'w-1', name: 'Wallet', balance: 100, openingBalance: 100 }),
    ledgerAccount({ _id: 'w2', localId: 'w-2', name: 'Wallet', balance: 200, openingBalance: 200 })
  );

  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-amb', type: 'expense', amount: 50, account: 'Wallet', date: new Date() },
    operation: 'create',
    deps: h.deps,
  });

  assert.equal(h.state.accounts[0].balance, 100, 'neither same-named account is touched');
  assert.equal(h.state.accounts[1].balance, 200);
  assert.equal(h.state.ledger.length, 0);
});

test('4C a transaction that references a missing account posts no balance effect (no phantom)', async () => {
  const h = createIsolatedHarness();
  h.state.accounts.push(ledgerAccount({ _id: 'a1', localId: 'bank-1', name: 'Bank', balance: 100, openingBalance: 100 }));

  await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-miss', type: 'expense', amount: 50, account: 'Ghost', date: new Date() },
    operation: 'create',
    deps: h.deps,
  });

  assert.equal(h.state.accounts.length, 1, 'no account is created server-side');
  assert.equal(h.state.accounts[0].balance, 100);
  assert.equal(h.state.ledger.length, 0);
});
