const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');

const LegacySnapshotWrite = require('../models/LegacySnapshotWrite');
const Transaction = require('../models/Transaction');
const Account = require('../models/Account');
const recoveryController = require('../controllers/recoveryController');

/**
 * Batch 4 (F5) — operator recovery surface for parked writes.
 *
 * Rule under test: the recovery surface may ONLY do what the existing financial
 * integrity rules allow. A refused balance snapshot may be acknowledged
 * (idempotently) without touching any balance; a parked transaction must be
 * reported as blocked and preserved. No endpoint may apply a balance, create a
 * ledger event, or delete a record.
 *
 * Runs without a MongoDB replica set (in-memory model stubs only).
 */

// Minimal chainable query double: find(...).sort(...).lean().
const chain = (rows) => {
  const q = { sort: () => q, lean: async () => rows };
  return q;
};

const makeRes = () => {
  const out = { statusCode: 200, body: null };
  out.res = {
    status(code) {
      out.statusCode = code;
      return { json: (b) => { out.body = b; return out.res; } };
    },
    json(b) { out.body = b; return out.res; },
  };
  return out;
};

const oid = () => new mongoose.Types.ObjectId().toString();

// Strip comments so structural safety assertions inspect executable code only.
// The controller's own doc-comment naming `Account.balance`/`BalanceLedger` is
// the very rule it must obey, so it must not be mistaken for a mutation.
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

// ---------------------------------------------------------------------------
// Listing — categorisation, user scoping, blocked/safe classification
// ---------------------------------------------------------------------------

test('list: distinguishes refused balance snapshots (v1/v2) from parked transactions', async () => {
  const origSnapshotFind = LegacySnapshotWrite.find;
  const origTxFind = Transaction.find;

  const refusals = [
    {
      _id: oid(), userId: 'u1', localId: 'acc-v1', reason: 'PROTOCOL_UPGRADE_REQUIRED',
      protocolVersion: 1, deviceId: 'dev-1', serverBalanceMode: 'ledger_derived', serverRevision: 3,
      payload: { localId: 'acc-v1', balance: 12345 }, state: 'pending_review', receivedAt: new Date('2026-01-01'),
    },
    {
      _id: oid(), userId: 'u1', localId: 'acc-v2', reason: 'BALANCE_NOT_CLIENT_AUTHORITATIVE',
      protocolVersion: 2, deviceId: 'dev-2', serverBalanceMode: 'quarantined', serverRevision: 7,
      payload: { localId: 'acc-v2', balance: 999999 }, state: 'pending_review', receivedAt: new Date('2026-01-03'),
    },
  ];
  const parked = [
    {
      _id: oid(), userId: 'u1', localId: 'tx-parked-1', type: 'expense', amount: 100, account: 'Bank',
      ledgerStatus: 'pre_cutover_pending_review', revision: 2, isDeleted: false, updatedAt: new Date('2026-01-02'),
    },
  ];

  LegacySnapshotWrite.find = () => chain(refusals);
  Transaction.find = () => chain(parked);

  try {
    const out = makeRes();
    await recoveryController.listParkedWrites({ user: { _id: 'u1' } }, out.res);

    assert.equal(out.statusCode, 200);
    const body = out.body;

    assert.equal(body.summary.refusedBalanceSnapshots, 2);
    assert.equal(body.summary.parkedTransactions, 1);
    assert.equal(body.summary.blocked, 1);
    assert.equal(body.summary.total, 3);

    const byId = Object.fromEntries(body.items.map((i) => [i.localId, i]));

    // v1 refusal — a safe acknowledgement is available.
    assert.equal(byId['acc-v1'].kind, 'refused_balance_snapshot');
    assert.equal(byId['acc-v1'].reason, 'PROTOCOL_UPGRADE_REQUIRED');
    assert.equal(byId['acc-v1'].protocolVersion, 1);
    assert.equal(byId['acc-v1'].resolution.safe, true);
    assert.equal(byId['acc-v1'].resolution.action, 'acknowledge');
    assert.equal(byId['acc-v1'].resolution.blocked, false);
    assert.equal(byId['acc-v1'].clientValue.balance, 12345);

    // v2 refusal — distinguished by reason, still safely acknowledgeable.
    assert.equal(byId['acc-v2'].reason, 'BALANCE_NOT_CLIENT_AUTHORITATIVE');
    assert.equal(byId['acc-v2'].resolution.safe, true);
    assert.equal(byId['acc-v2'].serverBalanceMode, 'quarantined');

    // parked transaction — clearly a different family and blocked.
    assert.equal(byId['tx-parked-1'].kind, 'parked_transaction');
    assert.equal(byId['tx-parked-1'].resolution.safe, false);
    assert.equal(byId['tx-parked-1'].resolution.blocked, true);
    assert.equal(byId['tx-parked-1'].resolution.blockedReason, 'OFFLINE_DEVICE_POLICY_DECISION_REQUIRED');
    assert.equal(byId['tx-parked-1'].resolution.action, null);
    assert.equal(byId['tx-parked-1'].ledgerStatus, 'pre_cutover_pending_review');
  } finally {
    LegacySnapshotWrite.find = origSnapshotFind;
    Transaction.find = origTxFind;
  }
});

test('list: query is scoped to the authenticated user and to pending rows only', async () => {
  const origSnapshotFind = LegacySnapshotWrite.find;
  const origTxFind = Transaction.find;

  let snapshotQuery = null;
  let txQuery = null;
  LegacySnapshotWrite.find = (q) => { snapshotQuery = q; return chain([]); };
  Transaction.find = (q) => { txQuery = q; return chain([]); };

  try {
    const out = makeRes();
    await recoveryController.listParkedWrites({ user: { _id: 'user-42' } }, out.res);

    assert.deepEqual(snapshotQuery, { userId: 'user-42', state: 'pending_review' });
    assert.deepEqual(txQuery, { userId: 'user-42', ledgerStatus: 'pre_cutover_pending_review', isDeleted: false });
    assert.equal(out.body.summary.total, 0);
  } finally {
    LegacySnapshotWrite.find = origSnapshotFind;
    Transaction.find = origTxFind;
  }
});

// ---------------------------------------------------------------------------
// Resolve — refused snapshot: safe, idempotent, never touches a balance
// ---------------------------------------------------------------------------

test('resolve: acknowledging a refused snapshot closes it without touching any balance', async () => {
  const origFindOne = LegacySnapshotWrite.findOne;
  const origAccUpdateOne = Account.updateOne;
  const origAccFindOneAndUpdate = Account.findOneAndUpdate;

  const id = oid();
  const saved = [];
  const row = {
    _id: id, userId: 'u1', state: 'pending_review', resolvedAt: null, resolvedBy: null,
    save: async function () { saved.push({ state: this.state, resolvedAt: this.resolvedAt, resolvedBy: this.resolvedBy, resolutionAction: this.resolutionAction }); },
  };
  LegacySnapshotWrite.findOne = async (q) => (String(q._id) === id && q.userId === 'u1' ? row : null);

  // A balance write on this path would be a hard failure.
  let touchedBalance = false;
  Account.updateOne = async () => { touchedBalance = true; return {}; };
  Account.findOneAndUpdate = async () => { touchedBalance = true; return {}; };

  try {
    const out = makeRes();
    await recoveryController.resolveParkedWrite(
      { user: { _id: 'u1' }, params: { id }, body: { kind: 'refused_balance_snapshot', action: 'acknowledge', note: 'reviewed' } },
      out.res
    );

    assert.equal(out.statusCode, 200);
    assert.equal(out.body.resolved, true);
    assert.equal(out.body.idempotent, false);
    assert.equal(row.state, 'resolved');
    assert.ok(row.resolvedAt instanceof Date, 'resolution time is recorded');
    assert.equal(row.resolvedBy, 'u1');
    assert.equal(row.resolutionAction, 'acknowledged');
    assert.equal(saved.length, 1, 'the resolution audit is persisted');
    assert.equal(touchedBalance, false, 'a refused snapshot must never write a balance');
  } finally {
    LegacySnapshotWrite.findOne = origFindOne;
    Account.updateOne = origAccUpdateOne;
    Account.findOneAndUpdate = origAccFindOneAndUpdate;
  }
});

test('resolve: a second acknowledgement is idempotent and preserves the original audit record', async () => {
  const origFindOne = LegacySnapshotWrite.findOne;
  const id = oid();
  let saveCalls = 0;
  const resolvedAt = new Date('2026-02-01');
  const row = {
    _id: id, userId: 'u1', state: 'resolved', resolvedAt, resolvedBy: 'u1',
    save: async () => { saveCalls++; },
  };
  LegacySnapshotWrite.findOne = async () => row;

  try {
    const out = makeRes();
    await recoveryController.resolveParkedWrite(
      { user: { _id: 'u1' }, params: { id }, body: { kind: 'refused_balance_snapshot', action: 'acknowledge' } },
      out.res
    );

    assert.equal(out.statusCode, 200);
    assert.equal(out.body.resolved, true);
    assert.equal(out.body.idempotent, true);
    assert.equal(out.body.resolvedAt, resolvedAt, 'the original resolution time is preserved');
    assert.equal(saveCalls, 0, 'a repeat resolve does not rewrite the audit record');
  } finally {
    LegacySnapshotWrite.findOne = origFindOne;
  }
});

// ---------------------------------------------------------------------------
// Resolve — parked transaction: blocked, preserved
// ---------------------------------------------------------------------------

test('resolve: a parked transaction is reported blocked and left untouched', async () => {
  const origTxFindOne = Transaction.findOne;
  const id = oid();
  let mutated = false;
  const tx = {
    _id: id, userId: 'u1', localId: 'tx-blocked', ledgerStatus: 'pre_cutover_pending_review',
    save: async () => { mutated = true; },
  };
  Transaction.findOne = async () => tx;

  try {
    const out = makeRes();
    await recoveryController.resolveParkedWrite(
      { user: { _id: 'u1' }, params: { id }, body: { kind: 'parked_transaction', action: 'acknowledge' } },
      out.res
    );

    assert.equal(out.statusCode, 409, 'a parked transaction cannot be resolved here');
    assert.equal(out.body.code, 'RESOLUTION_BLOCKED');
    assert.equal(out.body.blockedReason, 'OFFLINE_DEVICE_POLICY_DECISION_REQUIRED');
    assert.equal(mutated, false, 'the parked record must be preserved untouched');
  } finally {
    Transaction.findOne = origTxFindOne;
  }
});

// ---------------------------------------------------------------------------
// Resolve — scoping & input validation
// ---------------------------------------------------------------------------

test('resolve: a parked write owned by another user is not found (404)', async () => {
  const origFindOne = LegacySnapshotWrite.findOne;
  LegacySnapshotWrite.findOne = async () => null;
  try {
    const out = makeRes();
    await recoveryController.resolveParkedWrite(
      { user: { _id: 'attacker' }, params: { id: oid() }, body: { kind: 'refused_balance_snapshot', action: 'acknowledge' } },
      out.res
    );
    assert.equal(out.statusCode, 404);
  } finally {
    LegacySnapshotWrite.findOne = origFindOne;
  }
});

test('resolve: an unsupported action and an unknown kind are both rejected', async () => {
  const out1 = makeRes();
  await recoveryController.resolveParkedWrite(
    { user: { _id: 'u1' }, params: { id: oid() }, body: { kind: 'refused_balance_snapshot', action: 'apply_balance' } },
    out1.res
  );
  assert.equal(out1.statusCode, 400);
  assert.equal(out1.body.code, 'UNSUPPORTED_RESOLUTION_ACTION');

  const out2 = makeRes();
  await recoveryController.resolveParkedWrite(
    { user: { _id: 'u1' }, params: { id: oid() }, body: { kind: 'nonsense' } },
    out2.res
  );
  assert.equal(out2.statusCode, 400);
});

test('resolve: a malformed id is not found rather than a 500', async () => {
  const out = makeRes();
  await recoveryController.resolveParkedWrite(
    { user: { _id: 'u1' }, params: { id: 'not-an-object-id' }, body: { kind: 'refused_balance_snapshot' } },
    out.res
  );
  assert.equal(out.statusCode, 404);
});

// ---------------------------------------------------------------------------
// Structural / wiring contracts
// ---------------------------------------------------------------------------

test('wiring: the recovery route is authenticated and mounted under /api/recovery', () => {
  const routeSrc = fs.readFileSync(path.resolve(__dirname, '../routes/recovery.js'), 'utf8');
  assert.match(routeSrc, /router\.use\(protect\)/);
  assert.match(routeSrc, /router\.get\('\/pending', listParkedWrites\)/);
  assert.match(routeSrc, /router\.post\('\/pending\/:id\/resolve', resolveParkedWrite\)/);

  const serverSrc = fs.readFileSync(path.resolve(__dirname, '../server.js'), 'utf8');
  assert.match(serverSrc, /app\.use\('\/api\/recovery', recoveryRoutes\)/);
});

test('safety: the recovery controller never writes a balance or deletes a record', () => {
  const src = stripComments(
    fs.readFileSync(path.resolve(__dirname, '../controllers/recoveryController.js'), 'utf8')
  );
  // No financial mutation of any kind.
  assert.doesNotMatch(src, /Account\./);
  assert.doesNotMatch(src, /BalanceLedger/);
  assert.doesNotMatch(src, /\.deleteOne\(|\.deleteMany\(|\.findOneAndDelete\(|\.remove\(/);
  // The only persistence is a review-state acknowledgement.
  assert.match(src, /row\.state = 'resolved'/);
});

test('safety: a refused snapshot is never applied to the account by the resolve path', () => {
  const src = stripComments(
    fs.readFileSync(path.resolve(__dirname, '../controllers/recoveryController.js'), 'utf8')
  );
  // Resolution must not re-run the balance-authority decision or write a balance:
  // the resolve path performs no account update at all.
  assert.doesNotMatch(src, /updateOne|findOneAndUpdate/);
  assert.doesNotMatch(src, /\.balance\s*=/);
  // The account is never loaded on the resolve path (only the parked row is).
  assert.doesNotMatch(src, /require\('\.\.\/models\/Account'\)/);
});
