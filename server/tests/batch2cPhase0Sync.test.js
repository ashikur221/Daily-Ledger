const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Account = require('../models/Account');
const Transaction = require('../models/Transaction');
const Tool = require('../models/Tool');
const LegacySnapshotWrite = require('../models/LegacySnapshotWrite');
const accountController = require('../controllers/accountController');
const syncController = require('../controllers/syncController');
const { applyAtomicTransaction } = require('../services/balanceLedgerService');

/**
 * Batch 2C Phase 0 — regression coverage for the acknowledged-write contract.
 *
 * Rule under test: a write may be reported as applied ONLY if its balance effect
 * was actually applied. A write whose effect cannot be applied must be either
 * refused with a durable conflict, or durably parked and surfaced separately —
 * never acknowledged as `synced`.
 *
 * These tests run without a MongoDB replica set (in-memory model stubs only).
 */

// ---------------------------------------------------------------------------
// Server-side, model-stubbed (no database)
// ---------------------------------------------------------------------------

/**
 * Minimal in-memory harness for applyAtomicTransaction. Uses no real MongoDB.
 */
function makeLedgerHarness({ accounts = [], transactions = [] } = {}) {
  const state = {
    accounts: accounts.map((a) => ({ ledgerSeq: 0, revision: 1, isDeleted: false, ...a })),
    transactions: transactions.map((t) => ({ ...t })),
    ledger: [],
  };
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const wrap = (res) => ({ session: async () => res });

  const matchingAccounts = (q) =>
    state.accounts.filter((a) => {
      if (String(a.userId) !== String(q.userId)) return false;
      if (q.isDeleted !== undefined && a.isDeleted !== q.isDeleted) return false;
      if (q.localId !== undefined) return a.localId === q.localId;
      if (q.name instanceof RegExp) return q.name.test(a.name);
      return false;
    });

  const AccountModel = {
    findOne: (q) => {
      const hit = matchingAccounts(q);
      return wrap(hit[0] || null);
    },
    // Phase 4C: resolveAccount prefers the stable localId and resolves a
    // name-only reference ONLY when it is unambiguous, so it queries the full
    // match set with `find`.
    find: (q) => wrap(matchingAccounts(q)),
    updateOne: async (q, upd) => {
      const acc = state.accounts.find((a) => String(a._id) === String(q._id));
      if (!acc) return { modifiedCount: 0 };
      if (upd.$inc) {
        acc.balance += upd.$inc.balance || 0;
        acc.ledgerSeq += upd.$inc.ledgerSeq || 0;
        acc.revision += upd.$inc.revision || 0;
      }
      return { modifiedCount: 1 };
    },
  };

  const TransactionModel = {
    findOne: (q) =>
      wrap(
        state.transactions.find((t) => t.localId === q.localId && String(t.userId) === String(q.userId)) || null
      ),
    findOneAndUpdate: async (q, update) => {
      let doc = state.transactions.find((t) => t.localId === q.localId);
      if (!doc) {
        doc = {
          _id: `tx_${q.localId}`,
          userId: q.userId,
          localId: q.localId,
          revision: 1,
          isDeleted: false,
          ...clone(update.$set || {}),
        };
        state.transactions.push(doc);
      } else {
        Object.assign(doc, clone(update.$set || {}));
      }
      return doc;
    },
  };

  const LedgerModel = {
    find: () => wrap([]),
    findOne: () => wrap(null),
    create: async (docs) => {
      state.ledger.push(...(Array.isArray(docs) ? docs : [docs]));
      return docs;
    },
  };

  return {
    state,
    deps: {
      mongoose: {
        startSession: async () => ({
          withTransaction: async (fn) => {
            await fn();
          },
          endSession: async () => {},
        }),
      },
      Transaction: TransactionModel,
      Account: AccountModel,
      BalanceLedger: LedgerModel,
      UploadReceipt: { findOne: () => wrap(null), create: async (docs) => (Array.isArray(docs) ? docs : [docs]) },
      DeviceSyncState: { updateMany: async () => ({ modifiedCount: 0 }) },
    },
  };
}

const ledgerAccount = (overrides = {}) => ({
  _id: 'acc-led-1',
  userId: 'u1',
  localId: 'acc-led-1',
  name: 'Bank',
  balance: 1000,
  balanceMode: 'ledger_derived',
  revision: 1,
  ledgerSeq: 0,
  isDeleted: false,
  ...overrides,
});

test('L3: a legacy (v1) transaction that cannot be applied is parked, not reported as applied', async () => {
  const h = makeLedgerHarness({ accounts: [ledgerAccount()] });

  const res = await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-legacy-1', type: 'expense', amount: 100, account: 'Bank', date: new Date() },
    operation: 'create',
    protocolVersion: 1,
    deps: h.deps,
  });

  assert.equal(res.pendingReview, true, 'parked writes must be flagged');
  assert.equal(res.transaction.ledgerStatus, 'pre_cutover_pending_review');
  assert.equal(h.state.ledger.length, 0, 'no ledger effect may be created');
  assert.equal(h.state.accounts[0].balance, 1000, 'balance must be untouched');
});

test('L3: a v2 transaction on a ledger_derived account is applied and NOT flagged as parked', async () => {
  const h = makeLedgerHarness({ accounts: [ledgerAccount()] });

  const res = await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-v2-1', type: 'expense', amount: 100, account: 'Bank', date: new Date() },
    operation: 'create',
    protocolVersion: 2,
    deps: h.deps,
  });

  assert.equal(Boolean(res.pendingReview), false);
  assert.equal(h.state.ledger.length, 1);
  assert.equal(h.state.accounts[0].balance, 900);
});

test('L3: a v2 transaction on a quarantined account is parked instead of silently dropping its effect', async () => {
  const h = makeLedgerHarness({ accounts: [ledgerAccount({ balanceMode: 'quarantined' })] });

  const res = await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-q-1', type: 'expense', amount: 250, account: 'Bank', date: new Date() },
    operation: 'create',
    protocolVersion: 2,
    deps: h.deps,
  });

  assert.equal(res.pendingReview, true, 'quarantined accounts accept no deltas from any client');
  assert.equal(res.transaction.ledgerStatus, 'pre_cutover_pending_review');
  assert.equal(h.state.ledger.length, 0);
  assert.equal(h.state.accounts[0].balance, 1000);
});

test('L3: a quarantined target parks even for a legacy client (regression guard)', async () => {
  const h = makeLedgerHarness({ accounts: [ledgerAccount({ balanceMode: 'quarantined' })] });

  const res = await applyAtomicTransaction({
    userId: 'u1',
    txData: { localId: 'tx-q-2', type: 'income', amount: 50, account: 'Bank', date: new Date() },
    operation: 'create',
    protocolVersion: 1,
    deps: h.deps,
  });

  assert.equal(res.pendingReview, true);
  assert.equal(h.state.ledger.length, 0);
});

test('L2: legacy account snapshot on a non-snapshot account is refused, persisted, and never reported as synced', async () => {
  const origFindOne = Account.findOne;
  const origFindOneAndUpdate = Account.findOneAndUpdate;
  const origUpsert = LegacySnapshotWrite.findOneAndUpdate;
  const persisted = [];
  let metadataWrites = 0;

  Account.findOne = async () => ({
    userId: 'u1',
    localId: 'acc-led-1',
    name: 'Bank',
    balance: 1000,
    balanceMode: 'ledger_derived',
    revision: 3,
    isDeleted: false,
  });
  // F3: the server applies the safe metadata first, then refuses only the balance.
  Account.findOneAndUpdate = async (q, upd) => {
    metadataWrites++;
    return { userId: 'u1', localId: 'acc-led-1', revision: 4, balance: 1000, balanceMode: 'ledger_derived' };
  };
  LegacySnapshotWrite.findOneAndUpdate = async (q, upd, opts) => {
    persisted.push({ q, upd, opts });
    return { ...q, ...upd.$set };
  };

  try {
    let body = null;
    await accountController.syncAccounts(
      {
        user: { _id: 'u1' },
        headers: {},
        body: { records: [{ localId: 'acc-led-1', name: 'Bank', type: 'bank', balance: 999999 }] },
      },
      { status: () => ({ json: () => {} }), json: (b) => { body = b; } }
    );

    assert.deepEqual(body.synced, [], 'a refused record must never be reported as synced');
    assert.equal(body.failed, 1);
    assert.equal(body.conflicts.length, 1);
    assert.equal(body.conflicts[0].localId, 'acc-led-1');
    assert.equal(body.conflicts[0].code, 'PROTOCOL_UPGRADE_REQUIRED');
    assert.equal(body.conflicts[0].serverRecord.balance, 1000);
    assert.equal(body.upgradeRequired, true);
    assert.equal(body.minProtocolVersion, 2);

    assert.equal(metadataWrites, 1, 'safe metadata must still be applied even when the balance is refused');
    assert.equal(persisted.length, 1, 'the rejected snapshot must be persisted durably');
    assert.equal(persisted[0].q.localId, 'acc-led-1');
    assert.equal(persisted[0].upd.$set.payload.balance, 999999);
    assert.equal(persisted[0].upd.$set.serverBalanceMode, 'ledger_derived');
    assert.equal(persisted[0].upd.$set.state, 'pending_review');
    assert.equal(persisted[0].opts.upsert, true);
  } finally {
    Account.findOne = origFindOne;
    Account.findOneAndUpdate = origFindOneAndUpdate;
    LegacySnapshotWrite.findOneAndUpdate = origUpsert;
  }
});

test('L2: an account write that loses the concurrent revision race is counted as failed, never synced (runtime)', async () => {
  const origFindOne = Account.findOne;
  const origFindOneAndUpdate = Account.findOneAndUpdate;

  // The account exists and is snapshot-authoritative, so the balance-refusal
  // path is not involved — this isolates the revision-race classification.
  Account.findOne = async () => ({
    userId: 'u1',
    localId: 'acc-race',
    name: 'Bank',
    balance: 500,
    balanceMode: 'snapshot',
    revision: 7,
    isDeleted: false,
  });
  // A concurrent writer bumped the revision between the read and the guarded
  // write, so the revision-guarded update matches nothing and returns null.
  Account.findOneAndUpdate = async () => null;

  try {
    let body = null;
    await accountController.syncAccounts(
      {
        user: { _id: 'u1' },
        headers: {},
        body: {
          records: [{ localId: 'acc-race', name: 'Bank', type: 'bank', balance: 500, expectedRevision: 7 }],
        },
      },
      { status: () => ({ json: () => {} }), json: (b) => { body = b; } }
    );

    assert.deepEqual(body.synced, [], 'a write that lost the revision race must never be reported as synced');
    assert.equal(body.failed, 1, 'the lost race is reported accurately as a failure');
    assert.equal(
      body.conflicts.length,
      0,
      'a transient revision race leaves the write queued for retry — it is not surfaced as a durable conflict'
    );
  } finally {
    Account.findOne = origFindOne;
    Account.findOneAndUpdate = origFindOneAndUpdate;
  }
});

// ---------------------------------------------------------------------------
// F2 — parked transactions must not look applied on other devices (/sync/pull)
// ---------------------------------------------------------------------------

test('F2: /sync/pull marks a parked transaction synced:false and preserves its ledgerStatus (runtime)', async () => {
  const origTxFind = Transaction.find;
  const origAccFind = Account.find;
  const origToolFind = Tool.find;

  const parkedTx = {
    userId: 'u1', localId: 'tx-parked', type: 'expense', amount: 100, category: '',
    account: 'Bank', toAccount: '', date: new Date('2026-01-01'), note: '', receiptImage: null,
    isDeleted: false, ledgerStatus: 'pre_cutover_pending_review', revision: 2,
    clientUpdatedAt: new Date('2026-01-02'), updatedAt: new Date('2026-01-02'),
  };
  const appliedTx = {
    userId: 'u1', localId: 'tx-applied', type: 'income', amount: 50, category: '',
    account: 'Bank', toAccount: '', date: new Date('2026-01-03'), note: '', receiptImage: null,
    isDeleted: false, ledgerStatus: 'ledger_applied', revision: 1,
    clientUpdatedAt: new Date('2026-01-04'), updatedAt: new Date('2026-01-04'),
  };
  const legacyTx = {
    userId: 'u1', localId: 'tx-legacy', type: 'expense', amount: 5, category: '',
    account: 'Bank', toAccount: '', date: new Date('2026-01-05'), note: '', receiptImage: null,
    isDeleted: false, revision: 1,
    clientUpdatedAt: new Date('2026-01-05'), updatedAt: new Date('2026-01-05'),
  };

  Transaction.find = () => ({ lean: async () => [parkedTx, appliedTx, legacyTx] });
  Account.find = () => ({ lean: async () => [] });
  Tool.find = () => ({ lean: async () => [] });

  try {
    let body = null;
    await syncController.pullDeltas(
      { user: { _id: 'u1' }, query: {} },
      { status: () => ({ json: () => {} }), json: (b) => { body = b; } }
    );

    const byId = Object.fromEntries(body.transactions.map((t) => [t.localId, t]));

    assert.equal(byId['tx-parked'].synced, false, 'a parked write must never be advertised as synced');
    assert.equal(byId['tx-parked'].ledgerStatus, 'pre_cutover_pending_review');
    assert.equal(byId['tx-applied'].synced, true);
    assert.equal(byId['tx-applied'].ledgerStatus, 'ledger_applied');
    assert.equal(byId['tx-legacy'].synced, true);
    assert.equal(byId['tx-legacy'].ledgerStatus, 'legacy', 'a missing ledgerStatus defaults to legacy, never parked');
  } finally {
    Transaction.find = origTxFind;
    Account.find = origAccFind;
    Tool.find = origToolFind;
  }
});

// ---------------------------------------------------------------------------
// F4 — v2 snapshot balance on a non-snapshot account is refused, not silently dropped
// ---------------------------------------------------------------------------

test('F4: a v2 snapshot balance against a non-snapshot account is refused (runtime), metadata preserved', async () => {
  const origFindOne = Account.findOne;
  const origFindOneAndUpdate = Account.findOneAndUpdate;
  const origUpsert = LegacySnapshotWrite.findOneAndUpdate;
  const persisted = [];
  let captured = null;

  Account.findOne = async () => ({
    userId: 'u1', localId: 'acc-led-2', name: 'Bank', balance: 1000,
    balanceMode: 'ledger_derived', revision: 5, isDeleted: false,
  });
  Account.findOneAndUpdate = async (q, upd) => {
    captured = upd;
    return { userId: 'u1', localId: 'acc-led-2', revision: 6, balance: 1000, balanceMode: 'ledger_derived' };
  };
  LegacySnapshotWrite.findOneAndUpdate = async (q, upd, opts) => { persisted.push({ q, upd, opts }); return {}; };

  try {
    let body = null;
    await accountController.syncAccounts(
      {
        user: { _id: 'u1' },
        headers: { 'x-ledger-protocol-version': '2' },
        body: { records: [{ localId: 'acc-led-2', name: 'Renamed Bank', type: 'bank', balance: 999999, expectedRevision: 5 }] },
      },
      { status: () => ({ json: () => {} }), json: (b) => { body = b; } }
    );

    assert.deepEqual(body.synced, [], 'the refused balance must not be acknowledged as synced');
    assert.equal(body.conflicts.length, 1);
    assert.equal(body.conflicts[0].localId, 'acc-led-2');
    assert.equal(body.conflicts[0].code, 'BALANCE_NOT_CLIENT_AUTHORITATIVE');
    assert.equal(body.conflicts[0].serverRecord.balance, 1000);
    assert.equal(body.upgradeRequired, undefined, 'v2 clients do not trigger an upgrade prompt');

    // Safe metadata is applied; the refused balance is not written on a v2 path either.
    assert.equal(captured.$set.name, 'Renamed Bank');
    assert.equal(captured.$set.balance, undefined, 'a non-snapshot balance is never written');

    // L1: a v2 refusal is now durably parked server-side too (previously v2 had
    // no server-side record — only the pushing device's local syncConflicts).
    assert.equal(persisted.length, 1, 'a v2 refusal must be durably parked server-side');
    assert.equal(persisted[0].q.localId, 'acc-led-2');
    assert.equal(persisted[0].upd.$set.reason, 'BALANCE_NOT_CLIENT_AUTHORITATIVE');
    assert.equal(persisted[0].upd.$set.protocolVersion, 2);
    assert.equal(persisted[0].upd.$set.payload.balance, 999999);
    assert.equal(persisted[0].upd.$set.state, 'pending_review');
    assert.equal(persisted[0].opts.upsert, true);
  } finally {
    Account.findOne = origFindOne;
    Account.findOneAndUpdate = origFindOneAndUpdate;
    LegacySnapshotWrite.findOneAndUpdate = origUpsert;
  }
});

// ---------------------------------------------------------------------------
// F3 — a legacy metadata-only edit to a non-snapshot account is preserved
// ---------------------------------------------------------------------------

test('F3: a legacy metadata-only edit to a non-snapshot account is applied, not refused (runtime)', async () => {
  const origFindOne = Account.findOne;
  const origFindOneAndUpdate = Account.findOneAndUpdate;
  const origUpsert = LegacySnapshotWrite.findOneAndUpdate;
  const persisted = [];

  Account.findOne = async () => ({
    userId: 'u1', localId: 'acc-led-3', name: 'Bank', balance: 1000,
    balanceMode: 'ledger_derived', revision: 3, isDeleted: false,
  });
  Account.findOneAndUpdate = async (q, upd) => ({
    userId: 'u1', localId: 'acc-led-3', revision: 4, balance: 1000, name: upd.$set.name,
  });
  LegacySnapshotWrite.findOneAndUpdate = async () => { persisted.push(1); return {}; };

  try {
    let body = null;
    await accountController.syncAccounts(
      {
        user: { _id: 'u1' },
        headers: {}, // legacy (v1)
        // No `balance` at all — a legitimate metadata rename from an old client.
        body: { records: [{ localId: 'acc-led-3', name: 'Renamed', type: 'bank' }] },
      },
      { status: () => ({ json: () => {} }), json: (b) => { body = b; } }
    );

    assert.deepEqual(body.synced, ['acc-led-3'], 'a metadata-only legacy edit must still sync');
    assert.equal(body.conflicts.length, 0);
    assert.equal(body.upgradeRequired, undefined);
    assert.equal(persisted.length, 0);
  } finally {
    Account.findOne = origFindOne;
    Account.findOneAndUpdate = origFindOneAndUpdate;
    LegacySnapshotWrite.findOneAndUpdate = origUpsert;
  }
});

test('F3: a legacy balance that matches the server value is NOT refused (no needless refusal)', async () => {
  const origFindOne = Account.findOne;
  const origFindOneAndUpdate = Account.findOneAndUpdate;

  Account.findOne = async () => ({
    userId: 'u1', localId: 'acc-led-4', name: 'Bank', balance: 1000,
    balanceMode: 'ledger_derived', revision: 2, isDeleted: false,
  });
  Account.findOneAndUpdate = async () => ({ userId: 'u1', localId: 'acc-led-4', revision: 3, balance: 1000 });

  try {
    let body = null;
    await accountController.syncAccounts(
      {
        user: { _id: 'u1' },
        headers: {}, // legacy (v1)
        // balance equals the authoritative value -> harmless, must not be refused.
        body: { records: [{ localId: 'acc-led-4', name: 'Bank', type: 'bank', balance: 1000 }] },
      },
      { status: () => ({ json: () => {} }), json: (b) => { body = b; } }
    );

    assert.deepEqual(body.synced, ['acc-led-4']);
    assert.equal(body.conflicts.length, 0);
    assert.equal(body.upgradeRequired, undefined);
  } finally {
    Account.findOne = origFindOne;
    Account.findOneAndUpdate = origFindOneAndUpdate;
  }
});

// ---------------------------------------------------------------------------
// F6 — duplicate records produce a single conflict
// ---------------------------------------------------------------------------

test('F6: duplicate conflicting records are deduplicated to one conflict per localId (runtime)', async () => {
  const origFindOne = Account.findOne;
  const origFindOneAndUpdate = Account.findOneAndUpdate;
  const origUpsert = LegacySnapshotWrite.findOneAndUpdate;

  Account.findOne = async () => ({
    userId: 'u1', localId: 'acc-dup', name: 'Bank', balance: 1000,
    balanceMode: 'ledger_derived', revision: 1, isDeleted: false,
  });
  Account.findOneAndUpdate = async () => ({ userId: 'u1', localId: 'acc-dup', revision: 2, balance: 1000 });
  LegacySnapshotWrite.findOneAndUpdate = async () => ({});

  try {
    let body = null;
    await accountController.syncAccounts(
      {
        user: { _id: 'u1' },
        headers: {}, // legacy (v1)
        body: {
          records: [
            { localId: 'acc-dup', name: 'Bank', type: 'bank', balance: 111 },
            { localId: 'acc-dup', name: 'Bank', type: 'bank', balance: 222 },
          ],
        },
      },
      { status: () => ({ json: () => {} }), json: (b) => { body = b; } }
    );

    assert.equal(body.conflicts.length, 1, 'a duplicated record must not be reported twice');
    assert.equal(body.conflicts[0].localId, 'acc-dup');
    assert.deepEqual(body.synced, [], 'deduplicated conflicts must not leak into synced');
  } finally {
    Account.findOne = origFindOne;
    Account.findOneAndUpdate = origFindOneAndUpdate;
    LegacySnapshotWrite.findOneAndUpdate = origUpsert;
  }
});

test('L2 control: a v2 metadata-only edit to a non-snapshot account is NOT refused (no false positives)', async () => {
  const origFindOne = Account.findOne;
  const origFindOneAndUpdate = Account.findOneAndUpdate;
  const origUpsert = LegacySnapshotWrite.findOneAndUpdate;
  const persisted = [];

  Account.findOne = async () => ({
    userId: 'u1',
    localId: 'acc-led-1',
    name: 'Bank',
    balance: 1000,
    balanceMode: 'ledger_derived',
    revision: 3,
    isDeleted: false,
  });
  Account.findOneAndUpdate = async (q, upd) => ({ userId: 'u1', localId: 'acc-led-1', revision: 4, name: upd.$set.name });
  LegacySnapshotWrite.findOneAndUpdate = async () => {
    persisted.push(1);
    return {};
  };

  try {
    let body = null;
    await accountController.syncAccounts(
      {
        user: { _id: 'u1' },
        headers: { 'x-ledger-protocol-version': '2' },
        // Metadata-only edit (no balance at all) from a v2 client: nothing to refuse.
        body: { records: [{ localId: 'acc-led-1', name: 'Bank Renamed', type: 'bank', expectedRevision: 3 }] },
      },
      { status: () => ({ json: () => {} }), json: (b) => { body = b; } }
    );

    assert.deepEqual(body.synced, ['acc-led-1']);
    assert.equal(body.conflicts.length, 0);
    assert.equal(body.failed, 0);
    assert.equal(body.upgradeRequired, undefined);
    assert.equal(persisted.length, 0, 'a v2 client must not create legacy-snapshot records');
  } finally {
    Account.findOne = origFindOne;
    Account.findOneAndUpdate = origFindOneAndUpdate;
    LegacySnapshotWrite.findOneAndUpdate = origUpsert;
  }
});

test('L2: a snapshot account upload is unaffected (balance is still written)', async () => {
  const origFindOne = Account.findOne;
  const origFindOneAndUpdate = Account.findOneAndUpdate;
  let captured = null;

  Account.findOne = async () => ({
    userId: 'u1',
    localId: 'acc-snap',
    name: 'Cash',
    balance: 10,
    balanceMode: 'snapshot',
    revision: 1,
    isDeleted: false,
  });
  Account.findOneAndUpdate = async (q, upd) => {
    captured = upd;
    return { userId: 'u1', localId: 'acc-snap', revision: 2, balance: upd.$set?.balance };
  };

  try {
    let body = null;
    await accountController.syncAccounts(
      {
        user: { _id: 'u1' },
        headers: {},
        body: { records: [{ localId: 'acc-snap', name: 'Cash', type: 'cash', balance: 777 }] },
      },
      { status: () => ({ json: () => {} }), json: (b) => { body = b; } }
    );

    assert.deepEqual(body.synced, ['acc-snap']);
    assert.equal(captured.$set.balance, 777, 'snapshot accounts stay client-authoritative');
    assert.equal(body.conflicts.length, 0);
  } finally {
    Account.findOne = origFindOne;
    Account.findOneAndUpdate = origFindOneAndUpdate;
  }
});

// ---------------------------------------------------------------------------
// Batch 3 / L3 — the direct PUT /accounts/:localId path must not silently drop
// a non-snapshot (ledger_derived/quarantined) balance
// ---------------------------------------------------------------------------

test('L3: a direct PUT of a differing non-snapshot balance is refused, not silently dropped (runtime)', async () => {
  const origFindOne = Account.findOne;
  const origFindOneAndUpdate = Account.findOneAndUpdate;
  const origUpsert = LegacySnapshotWrite.findOneAndUpdate;
  const persisted = [];
  let wrote = false;

  Account.findOne = async () => ({
    userId: 'u1', localId: 'acc-put-refuse', name: 'Bank', balance: 1000,
    balanceMode: 'ledger_derived', revision: 3, isDeleted: false,
  });
  Account.findOneAndUpdate = async () => { wrote = true; return { userId: 'u1', localId: 'acc-put-refuse', revision: 4 }; };
  LegacySnapshotWrite.findOneAndUpdate = async (q, upd, opts) => { persisted.push({ q, upd, opts }); return {}; };

  try {
    let status = 200;
    let body = null;
    await accountController.updateAccount(
      {
        user: { _id: 'u1' },
        params: { localId: 'acc-put-refuse' },
        headers: { 'x-ledger-protocol-version': '2' },
        body: { name: 'Bank', balance: 999999 },
      },
      { status: (s) => { status = s; return { json: (b) => { body = b; } }; }, json: (b) => { body = b; } }
    );

    assert.equal(status, 409, 'a differing non-snapshot balance must be refused, not ack\'d as 200');
    assert.equal(body.code, 'BALANCE_NOT_CLIENT_AUTHORITATIVE');
    assert.equal(body.serverRecord.balance, 1000);
    assert.equal(wrote, false, 'nothing may be written when the balance is refused');
    assert.equal(persisted.length, 1, 'the refused snapshot must be durably parked server-side');
    assert.equal(persisted[0].q.localId, 'acc-put-refuse');
    assert.equal(persisted[0].upd.$set.payload.balance, 999999);
    assert.equal(persisted[0].upd.$set.reason, 'BALANCE_NOT_CLIENT_AUTHORITATIVE');
    assert.equal(persisted[0].upd.$set.state, 'pending_review');
    assert.equal(persisted[0].opts.upsert, true);
  } finally {
    Account.findOne = origFindOne;
    Account.findOneAndUpdate = origFindOneAndUpdate;
    LegacySnapshotWrite.findOneAndUpdate = origUpsert;
  }
});

test('L3: a direct PUT with an equal non-snapshot balance is applied with the balance stripped (runtime)', async () => {
  const origFindOne = Account.findOne;
  const origFindOneAndUpdate = Account.findOneAndUpdate;
  const origUpsert = LegacySnapshotWrite.findOneAndUpdate;
  let captured = null;
  let persisted = 0;

  Account.findOne = async () => ({
    userId: 'u1', localId: 'acc-put-equal', name: 'Bank', balance: 1000,
    balanceMode: 'ledger_derived', revision: 3, isDeleted: false,
  });
  Account.findOneAndUpdate = async (q, upd) => {
    captured = upd;
    return { userId: 'u1', localId: 'acc-put-equal', revision: 4, name: upd.$set.name, balance: 1000 };
  };
  LegacySnapshotWrite.findOneAndUpdate = async () => { persisted++; return {}; };

  try {
    let status = 200;
    let body = null;
    await accountController.updateAccount(
      {
        user: { _id: 'u1' },
        params: { localId: 'acc-put-equal' },
        headers: { 'x-ledger-protocol-version': '2' },
        body: { name: 'Renamed', balance: 1000 },
      },
      { status: (s) => { status = s; return { json: (b) => { body = b; } }; }, json: (b) => { body = b; } }
    );

    assert.equal(status, 200);
    assert.equal(body.account.revision, 4);
    assert.equal(captured.$set.name, 'Renamed');
    assert.equal(captured.$set.balance, undefined, 'an equal non-snapshot balance is stripped, not written');
    assert.equal(persisted, 0, 'an equal balance is not a refusal');
  } finally {
    Account.findOne = origFindOne;
    Account.findOneAndUpdate = origFindOneAndUpdate;
    LegacySnapshotWrite.findOneAndUpdate = origUpsert;
  }
});

// ---------------------------------------------------------------------------
// Controller / wiring contracts (source assertions)
// ---------------------------------------------------------------------------

test('L3: syncTransactions surfaces parked writes in `pendingReview`, never in `synced`', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../controllers/transactionController.js'), 'utf8');
  assert.match(src, /const pendingReview = \[\];/);
  assert.match(src, /pendingReview\.push\(\{[\s\S]{0,120}?code: 'PENDING_LEDGER_REVIEW'/);
  // The push must be the mutually-exclusive branch of the synced push.
  assert.match(src, /if \(isParked\) \{[\s\S]{0,80}?pendingReview\.push\(/);
  assert.match(src, /res\.json\(\{ synced, syncedItems, failed, conflicts, pendingReview \}\)/);
});

test('L3: the immediate create POST reports the parked state instead of a bare success', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../controllers/transactionController.js'), 'utf8');
  assert.match(src, /const \{ transaction, pendingReview \} = await applyAtomicTransaction\(/);
  assert.match(src, /pendingReview: Boolean\(pendingReview\)/);
});

test('L2/F3: syncAccounts applies metadata, then refuses only the balance (structural contract)', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../controllers/accountController.js'), 'utf8');

  // The authority decision is derived from the account's balanceMode.
  assert.match(src, /const nonSnapshot = Boolean\(existing\) && existing\.balanceMode !== 'snapshot';/);
  assert.match(src, /const balanceRefused =/);

  // F3: the balance is only written for new/snapshot accounts; otherwise the
  // safe metadata is written first and the balance is refused afterwards.
  assert.match(src, /if \(!nonSnapshot\) \{[\s\S]{0,80}?setFields\.balance = Number\(balance\) \|\| 0;/);
  const writeIdx = src.indexOf('await Account.findOneAndUpdate(');
  const refuseIdx = src.indexOf('if (balanceRefused) {');
  assert.ok(writeIdx !== -1 && refuseIdx !== -1, 'both the metadata write and the refusal must exist');
  assert.ok(writeIdx < refuseIdx, 'metadata must be applied before the balance refusal is raised');

  // The refusal code is derived per protocol version (upgrade vs authority).
  assert.match(src, /const code = protocolVersion < 2 \? 'PROTOCOL_UPGRADE_REQUIRED' : 'BALANCE_NOT_CLIENT_AUTHORITATIVE';/);
  assert.match(src, /throw new Error\(code\);/);

  // The old silent path (acknowledge the record after dropping the balance) is gone.
  assert.doesNotMatch(src, /else if \(protocolVersion < 2\) \{[\s\S]{0,40}?upgradeRequired = true/);
  assert.doesNotMatch(src, /synced\.push\(localId\)[\s\S]{0,80}?balanceMode === 'ledger_derived'/);
});

test('L4: rejections that persist a value require a durable model, not just a response field', () => {
  const model = fs.readFileSync(path.resolve(__dirname, '../models/LegacySnapshotWrite.js'), 'utf8');
  assert.match(model, /mongoose\.model\('LegacySnapshotWrite'/);
  assert.match(model, /payload: \{/);
  assert.match(model, /\{ userId: 1, localId: 1 \}, \{ unique: true \}/);
});
