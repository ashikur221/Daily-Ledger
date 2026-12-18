import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
// Installs fake-indexeddb + browser-global shims and the network double for
// services/api.js BEFORE any production module is loaded.
import { setHttpHandler, clearHttpHandler } from './harness/setup.mjs';

const {
  computeBalanceSummary,
  isCashAccount,
  isLiquidAccount,
  isServerDerivedAccount,
  toBalance,
  mergeServerAccountRecord,
} = await import('../src/utils/balanceRules.js');
const { default: db } = await import('../src/db/localDb.js');
const { reconcileServerAccounts, pullDeltaChanges, setActiveUserId } = await import('../src/services/syncService.js');
const { adjustAccountBalance } = await import('../src/services/accountService.js');

/**
 * Phase 4B — Authoritative account balances & Cash in Hand.
 *
 * Pure coverage pins the money rules (Cash in Hand is the actual balance of the
 * Money Bag / Cash account; Liquid Balance is the sum of liquid accounts; a
 * client-written balance is never trusted for a ledger_derived account).
 * Runtime coverage executes the real sync/service layer against fake-indexeddb
 * and the harness network double.
 */

after(async () => {
  clearHttpHandler();
  setActiveUserId(null);
  try {
    localStorage.clear();
  } catch {}
  await db.delete();
});

beforeEach(async () => {
  clearHttpHandler();
  await db.accounts.clear();
  await db.syncQueue.clear();
});

// ---------------------------------------------------------------------------
// 1. Balance summary — Cash in Hand / Liquid Balance (pure)
// ---------------------------------------------------------------------------

test('4B income recorded into the Money Bag raises Cash in Hand', () => {
  // Opening 1000 + income 500 recorded directly into the Money Bag.
  const s = computeBalanceSummary([{ localId: 'c', name: 'Money Bag', type: 'cash', balance: 1500 }]);
  assert.equal(s.cashInHand, 1500);
  assert.equal(s.liquidBalance, 1500);
  assert.equal(s.hasCashAccount, true);
});

test('4B a transfer from a bank into the Money Bag raises Cash in Hand but not Liquid Balance', () => {
  const s = computeBalanceSummary([
    { name: 'City Bank', type: 'bank', balance: 3000 }, // 5000 − 2000 transferred out
    { name: 'Cash in Hand', type: 'cash', balance: 2000 }, // 0 + 2000 transferred in
  ]);
  assert.equal(s.cashInHand, 2000);
  assert.equal(s.liquidBalance, 5000); // an internal transfer never changes the total
});

test('4B an expense or a transfer out of the Money Bag lowers Cash in Hand', () => {
  const s = computeBalanceSummary([
    { name: 'Cash in Hand', type: 'cash', balance: 300 }, // 2500 − 2000 (expense + transfer out)
    { name: 'City Bank', type: 'bank', balance: 3000 }, // 1000 + 2000 received
  ]);
  assert.equal(s.cashInHand, 300);
  assert.equal(s.liquidBalance, 3300);
});

test('4B bank balance is separate from Cash in Hand but counted in Liquid Balance', () => {
  const s = computeBalanceSummary([{ name: 'City Bank', type: 'bank', balance: 9000 }]);
  assert.equal(s.cashInHand, 0);
  assert.equal(s.hasCashAccount, false);
  assert.equal(s.liquidBalance, 9000);
});

test('4B a missing Cash/Money-Bag account yields Cash in Hand 0 — never inferred from income minus expenses', () => {
  // Cumulative income 5000 − expenses 4800 would "infer" a 200 cash position;
  // with no Cash account registered the answer must be exactly 0.
  const s = computeBalanceSummary([{ name: 'City Bank', type: 'bank', balance: 9000 }]);
  assert.equal(s.cashInHand, 0);
  assert.equal(computeBalanceSummary([]).cashInHand, 0);
  assert.equal(computeBalanceSummary([]).liquidBalance, 0);
  assert.equal(computeBalanceSummary(undefined).liquidBalance, 0);
});

test('4B fixed deposits and physical assets are excluded from Liquid Balance', () => {
  const s = computeBalanceSummary([
    { name: 'Cash', type: 'cash', balance: 500 },
    { name: 'FDR', type: 'fdr', balance: 100000 },
    { name: 'Land', type: 'asset', balance: 5000000 },
    { name: 'City Bank', type: 'bank', balance: 1500 },
  ]);
  assert.equal(s.liquidBalance, 2000);
  assert.equal(s.cashInHand, 500);
});

test('4B non-numeric / missing balances count as 0 and never poison the summary', () => {
  const s = computeBalanceSummary([
    { name: 'Cash', type: 'cash', balance: 'not-a-number' },
    { name: 'City Bank', type: 'bank' },
    { name: 'bKash', type: 'mfs', balance: NaN },
    { name: 'Nagad', type: 'mfs', balance: '250' },
  ]);
  assert.equal(s.liquidBalance, 250);
  assert.equal(s.cashInHand, 0);
  assert.equal(toBalance('12.5'), 12.5);
  assert.equal(toBalance(null), 0);
  assert.equal(toBalance(undefined), 0);
});

test('4B account classification follows the designated money-bag / liquid rules', () => {
  assert.equal(isCashAccount({ name: 'Cash in Hand', type: 'bank' }), true); // name match
  assert.equal(isCashAccount({ name: 'Money Bag', type: 'cash' }), true); // type match
  assert.equal(isCashAccount({ name: 'City Bank', type: 'bank' }), false);
  assert.equal(isLiquidAccount({ type: 'fdr' }), false);
  assert.equal(isLiquidAccount({ type: 'asset' }), false);
  assert.equal(isLiquidAccount({ type: 'other' }), true);
  assert.equal(isServerDerivedAccount({ balanceMode: 'ledger_derived' }), true);
  assert.equal(isServerDerivedAccount({ balanceMode: 'quarantined' }), true);
  assert.equal(isServerDerivedAccount({ balanceMode: 'snapshot' }), false);
  assert.equal(isServerDerivedAccount({}), false);
});

// ---------------------------------------------------------------------------
// 2. Authoritative reconciliation merge (pure)
// ---------------------------------------------------------------------------

test('4B a stale snapshot is corrected from the authoritative server record', () => {
  const local = {
    localId: 'a', userId: 'u', name: 'City Bank', type: 'bank', balance: 9999,
    balanceMode: 'snapshot', revision: 2, baseRevision: 2, synced: false, isDeleted: 0,
  };
  const server = { localId: 'a', name: 'City Bank', type: 'bank', balance: 1200, balanceMode: 'snapshot', revision: 5, isDeleted: false };
  const merged = mergeServerAccountRecord(local, server, { hasQueuedWrite: false });
  assert.equal(merged.balance, 1200);
  assert.equal(merged.revision, 5);
  assert.equal(merged.baseRevision, 5);
  assert.equal(merged.synced, true);
  assert.equal(merged.userId, 'u'); // ownership / local-only fields preserved
});

test('4B a queued local edit on a snapshot account is not clobbered', () => {
  const local = {
    localId: 'b', userId: 'u', name: 'City Bank', type: 'bank', balance: 7777,
    balanceMode: 'snapshot', revision: 2, baseRevision: 2, synced: false,
  };
  const server = { localId: 'b', name: 'City Bank', type: 'bank', balance: 100, balanceMode: 'snapshot', revision: 9, isDeleted: false };
  const merged = mergeServerAccountRecord(local, server, { hasQueuedWrite: true });
  assert.equal(merged.balance, 7777); // the unpushed edit is authoritative until it syncs
  assert.equal(merged.revision, 2); // the pending push baseline is left untouched
  assert.equal(merged.baseRevision, 2);
});

test('4B a client-written balance is never trusted for a ledger_derived account (even while queued)', () => {
  const local = {
    localId: 'c', userId: 'u', name: 'Cash', type: 'cash', balance: 0,
    balanceMode: 'ledger_derived', openingBalance: 500, ledgerSeq: 7, revision: 3, baseRevision: 3,
  };
  const server = {
    localId: 'c', name: 'Cash', type: 'cash', balance: 1250,
    balanceMode: 'ledger_derived', openingBalance: 500, ledgerSeq: 11, revision: 4, isDeleted: false,
  };
  const merged = mergeServerAccountRecord(local, server, { hasQueuedWrite: true });
  assert.equal(merged.balance, 1250); // authoritative server ledger balance
  assert.equal(merged.ledgerSeq, 11); // ledger metadata adopted
  assert.equal(merged.openingBalance, 500);
  assert.equal(merged.baseRevision, 3); // pending push baseline untouched
});

test('4B reconciliation adopts the tombstone and preserves ledger metadata', () => {
  const local = {
    localId: 'd', userId: 'u', name: 'FDR', type: 'fdr', balance: 100000,
    balanceMode: 'ledger_derived', openingBalance: 100000, ledgerSeq: 1, isDeleted: 0, revision: 1, baseRevision: 1,
  };
  const server = {
    localId: 'd', name: 'FDR', type: 'fdr', balance: 100000,
    balanceMode: 'ledger_derived', openingBalance: 100000, ledgerSeq: 1, isDeleted: true, revision: 2,
  };
  const merged = mergeServerAccountRecord(local, server, { hasQueuedWrite: false });
  assert.equal(merged.isDeleted, 1);
  assert.equal(merged.balanceMode, 'ledger_derived');
  assert.equal(merged.ledgerSeq, 1);
  assert.equal(merged.openingBalance, 100000);
});

// ---------------------------------------------------------------------------
// 3. Reconciliation / pull — runtime
// ---------------------------------------------------------------------------

test('4B reconcileServerAccounts corrects a stale snapshot and defers a queued edit (runtime)', async () => {
  setActiveUserId('user-4b');
  await db.accounts.bulkPut([
    { localId: 'acc-cash', userId: 'user-4b', name: 'Cash in Hand', type: 'cash', balance: 500, balanceMode: 'snapshot', revision: 1, baseRevision: 1, synced: true, isDeleted: 0 },
    { localId: 'acc-bank', userId: 'user-4b', name: 'City Bank', type: 'bank', balance: 9999, balanceMode: 'snapshot', revision: 1, baseRevision: 1, synced: false, isDeleted: 0 },
  ]);
  await db.syncQueue.add({ userId: 'user-4b', entity: 'accounts', localId: 'acc-bank', operation: 'update', retries: 0, createdAt: new Date() });

  setHttpHandler(async ({ method, url }) => {
    if (method === 'get' && url === '/accounts') {
      return {
        accounts: [
          { localId: 'acc-cash', userId: 'user-4b', name: 'Cash in Hand', type: 'cash', balance: 1200, balanceMode: 'snapshot', revision: 3, isDeleted: false },
          { localId: 'acc-bank', userId: 'user-4b', name: 'City Bank', type: 'bank', balance: 100, balanceMode: 'snapshot', revision: 5, isDeleted: false },
        ],
      };
    }
    throw new Error(`unexpected ${method} ${url}`);
  });

  const res = await reconcileServerAccounts();
  assert.equal(res.reconciled, 1);
  assert.equal(res.deferred, 1);

  const cash = await db.accounts.get('acc-cash');
  assert.equal(cash.balance, 1200, 'stale snapshot corrected from the authoritative balance');
  assert.equal(cash.revision, 3);
  assert.equal(cash.baseRevision, 3);

  const bank = await db.accounts.get('acc-bank');
  assert.equal(bank.balance, 9999, 'the queued local edit is not clobbered');
});

test('4B reconcileServerAccounts adopts the server balance for a queued ledger_derived account (runtime)', async () => {
  setActiveUserId('user-4b');
  await db.accounts.put({
    localId: 'acc-ld', userId: 'user-4b', name: 'Cash in Hand', type: 'cash', balance: 0,
    balanceMode: 'ledger_derived', openingBalance: 500, ledgerSeq: 3, revision: 2, baseRevision: 2, synced: false, isDeleted: 0,
  });
  await db.syncQueue.add({ userId: 'user-4b', entity: 'accounts', localId: 'acc-ld', operation: 'update', retries: 0, createdAt: new Date() });

  setHttpHandler(async ({ method, url }) => {
    if (method === 'get' && url === '/accounts') {
      return {
        accounts: [
          { localId: 'acc-ld', userId: 'user-4b', name: 'Cash in Hand', type: 'cash', balance: 750, balanceMode: 'ledger_derived', openingBalance: 500, ledgerSeq: 5, revision: 6, isDeleted: false },
        ],
      };
    }
    throw new Error(`unexpected ${method} ${url}`);
  });

  const res = await reconcileServerAccounts();
  assert.equal(res.deferred, 1);

  const acc = await db.accounts.get('acc-ld');
  assert.equal(acc.balance, 750, 'a client-written balance is never trusted');
  assert.equal(acc.ledgerSeq, 5);
  assert.equal(acc.openingBalance, 500);
});

test('4B reconcileServerAccounts is a no-op offline (network failure is contained)', async () => {
  setActiveUserId('user-4b');
  await db.accounts.put({ localId: 'acc-x', userId: 'user-4b', name: 'Cash', type: 'cash', balance: 42, revision: 1, baseRevision: 1, synced: true, isDeleted: 0 });
  setHttpHandler(async () => {
    throw new Error('offline');
  });
  const res = await reconcileServerAccounts();
  assert.equal(res.reconciled, 0);
  const acc = await db.accounts.get('acc-x');
  assert.equal(acc.balance, 42, 'local data is untouched when reconciliation cannot run');
});

test('4B pullDeltaChanges preserves server-owned ledger metadata on the account merge (runtime)', async () => {
  setActiveUserId('user-4b');
  await db.accounts.put({
    localId: 'acc-meta', userId: 'user-4b', name: 'City Bank', type: 'bank', balance: 1000,
    balanceMode: 'ledger_derived', openingBalance: 1000, ledgerCutoverAt: '2026-01-01T00:00:00.000Z',
    ledgerSeq: 4, revision: 1, baseRevision: 1, synced: true, isDeleted: 0,
  });

  setHttpHandler(async ({ method, url }) => {
    if (method === 'get' && url.startsWith('/sync/pull')) {
      return {
        serverTime: '2026-12-19T00:00:00.000Z',
        transactions: [],
        tools: [],
        accounts: [
          { localId: 'acc-meta', name: 'City Bank', type: 'bank', balance: 1500, isDeleted: 0, synced: true, revision: 6, clientUpdatedAt: '2026-12-19T00:00:00.000Z' },
        ],
      };
    }
    throw new Error(`unexpected ${method} ${url}`);
  });

  const res = await pullDeltaChanges(true);
  assert.equal(res.pulled, 1);

  const acc = await db.accounts.get('acc-meta');
  assert.equal(acc.balance, 1500, 'the authoritative balance is applied');
  assert.equal(acc.revision, 6);
  assert.equal(acc.balanceMode, 'ledger_derived', 'ledger metadata is preserved, not wiped');
  assert.equal(acc.openingBalance, 1000);
  assert.equal(acc.ledgerSeq, 4);
});

// ---------------------------------------------------------------------------
// 4. accountService — client balance authority (runtime)
// ---------------------------------------------------------------------------

test('4B adjustAccountBalance ignores a ledger_derived account (server owns the balance)', async () => {
  setActiveUserId('user-4b');
  await db.accounts.put({
    localId: 'acc-ld2', userId: 'user-4b', name: 'Cash', type: 'cash', balance: 800,
    balanceMode: 'ledger_derived', revision: 2, baseRevision: 2, synced: true, isDeleted: 0,
  });

  const result = await adjustAccountBalance('Cash', -300);
  assert.equal(result.balance, 800, 'the returned record keeps the authoritative balance');

  const stored = await db.accounts.get('acc-ld2');
  assert.equal(stored.balance, 800, 'no client balance is written');
  assert.equal(await db.syncQueue.count(), 0, 'no client balance write is queued');
});

test('4B adjustAccountBalance still moves a snapshot account balance', async () => {
  setActiveUserId('user-4b');
  await db.accounts.put({
    localId: 'acc-snap', userId: 'user-4b', name: 'City Bank', type: 'bank', balance: 500,
    balanceMode: 'snapshot', revision: 1, baseRevision: 1, synced: true, isDeleted: 0,
  });

  const result = await adjustAccountBalance('City Bank', -100);
  assert.equal(result.balance, 400);

  const stored = await db.accounts.get('acc-snap');
  assert.equal(stored.balance, 400);
  assert.equal(await db.syncQueue.count(), 1, 'the snapshot write is queued for sync');
});
