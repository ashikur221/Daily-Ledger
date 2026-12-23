import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
// Installs fake-indexeddb + browser-global shims and the network double for
// services/api.js BEFORE any production module is loaded.
import { setHttpHandler, clearHttpHandler } from './harness/setup.mjs';

const { resolveAccountRef } = await import('../src/utils/accountResolution.js');
const { default: db } = await import('../src/db/localDb.js');
const { setActiveUserId, pullDeltaChanges } = await import('../src/services/syncService.js');
const { adjustAccountBalance, recordInterAccountTransfer } = await import('../src/services/accountService.js');

/**
 * Phase 4C — Ledger completeness & account linkage (client).
 *
 * Pure coverage pins the account-resolution rules (a stable localId beats a
 * name; an ambiguous name is rejected rather than guessed). Runtime coverage
 * executes the real account/transfer service layer against fake-indexeddb and
 * the harness network double, verifying transfer-fee accounting, stable account
 * linkage across renames, phantom-account prevention while reverting, and
 * idempotent (replayed) sync.
 */

const USER = 'user-4c';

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
  await db.transactions.clear();
  await db.syncQueue.clear();
  setActiveUserId(USER);
});

const account = (over) => ({
  userId: USER,
  type: 'bank',
  balanceMode: 'snapshot',
  revision: 1,
  baseRevision: 1,
  synced: true,
  isDeleted: 0,
  ...over,
});

// ---------------------------------------------------------------------------
// 1. resolveAccountRef — pure
// ---------------------------------------------------------------------------

test('4C resolveAccountRef prefers the stable localId over a renamed name', () => {
  const accounts = [account({ localId: 'acc-1', name: 'Renamed Bank', balance: 100 })];
  const { account: resolved, reason } = resolveAccountRef(accounts, {
    accountLocalId: 'acc-1',
    name: 'City Bank',
  });
  assert.equal(reason, 'localId');
  assert.equal(resolved.localId, 'acc-1');
});

test('4C resolveAccountRef resolves a unique legacy name but rejects an ambiguous one', () => {
  const accounts = [
    account({ localId: 'acc-1', name: 'City Bank' }),
    account({ localId: 'w-1', name: 'Wallet' }),
    account({ localId: 'w-2', name: 'Wallet' }),
  ];
  assert.equal(resolveAccountRef(accounts, { name: 'City Bank' }).reason, 'name');

  const ambiguous = resolveAccountRef(accounts, { name: 'Wallet' });
  assert.equal(ambiguous.account, null);
  assert.equal(ambiguous.reason, 'ambiguous');
});

test('4C resolveAccountRef reports a deleted/tombstoned account as missing, never falling back to a name', () => {
  const accounts = [
    account({ localId: 'acc-1', name: 'City Bank', isDeleted: 1 }), // renamed/deleted
    account({ localId: 'acc-2', name: 'City Bank' }), // a different live account reusing the name
  ];
  const { account: resolved, reason } = resolveAccountRef(accounts, { accountLocalId: 'acc-1' });
  assert.equal(resolved, null);
  assert.equal(reason, 'missing');
});

test('4C resolveAccountRef reports a blank reference as missing', () => {
  const accounts = [account({ localId: 'acc-1', name: 'City Bank' })];
  assert.equal(resolveAccountRef(accounts, { name: '' }).reason, 'missing');
  assert.equal(resolveAccountRef(accounts, {}).reason, 'missing');
});

// ---------------------------------------------------------------------------
// 2. adjustAccountBalance — stable linkage & phantom prevention (runtime)
// ---------------------------------------------------------------------------

test('4C adjustAccountBalance writes to the account resolved by its stable localId even after a rename', async () => {
  await db.accounts.put(account({ localId: 'acc-1', name: 'Renamed Bank', balance: 500 }));

  const updated = await adjustAccountBalance('City Bank', -100, 'bank', {
    accountLocalId: 'acc-1',
    allowCreate: false,
  });
  assert.equal(updated.balance, 400);
  assert.equal(updated.localId, 'acc-1');

  const stored = await db.accounts.get('acc-1');
  assert.equal(stored.balance, 400);
});

test('4C adjustAccountBalance refuses an ambiguous name instead of guessing (no phantom, no write)', async () => {
  await db.accounts.bulkPut([
    account({ localId: 'w-1', name: 'Wallet', balance: 100 }),
    account({ localId: 'w-2', name: 'Wallet', balance: 200 }),
  ]);

  const result = await adjustAccountBalance('Wallet', 50, 'bank', { allowCreate: false });
  assert.equal(result, null);
  assert.equal(await db.accounts.count(), 2, 'no account is created for an ambiguous name');
  assert.equal((await db.accounts.get('w-1')).balance, 100, 'neither same-named account is touched');
  assert.equal((await db.accounts.get('w-2')).balance, 200);
});

test('4C adjustAccountBalance never creates a phantom account while reverting a missing/renamed account', async () => {
  await db.accounts.put(account({ localId: 'acc-1', name: 'Renamed Bank', balance: 500 }));

  // Reverting a transaction that referenced a since-deleted account localId.
  const result = await adjustAccountBalance('City Bank', 100, 'bank', {
    accountLocalId: 'acc-gone',
    allowCreate: false,
  });
  assert.equal(result, null);
  assert.equal(await db.accounts.count(), 1, 'no phantom account is created');
  assert.equal((await db.accounts.get('acc-1')).balance, 500);
});

// ---------------------------------------------------------------------------
// 3. Transfer fee accounting & stable linkage (runtime)
// ---------------------------------------------------------------------------

test('4C recordInterAccountTransfer debits the source by amount + fee, credits the destination by amount only', async () => {
  await db.accounts.bulkPut([
    account({ localId: 'bank-1', name: 'City Bank', balance: 5000 }),
    account({ localId: 'cash-1', name: 'Cash in Hand', type: 'cash', balance: 1000 }),
  ]);

  const tx = await recordInterAccountTransfer({
    fromAccount: 'City Bank',
    toAccount: 'Cash in Hand',
    amount: 1500,
    fee: 25,
  });

  assert.equal((await db.accounts.get('bank-1')).balance, 3475); // 5000 − 1500 − 25
  assert.equal((await db.accounts.get('cash-1')).balance, 2500); // 1000 + 1500 (fee not credited)

  // The fee is persisted on the transfer record and both ends carry stable localIds.
  const stored = await db.transactions.get(tx.localId);
  assert.equal(stored.type, 'transfer');
  assert.equal(stored.amount, 1500);
  assert.equal(stored.fee, 25);
  assert.equal(stored.accountLocalId, 'bank-1');
  assert.equal(stored.toAccountLocalId, 'cash-1');
});

test('4C recordInterAccountTransfer rejects an ambiguous source account and writes nothing', async () => {
  await db.accounts.bulkPut([
    account({ localId: 'w-1', name: 'Wallet', balance: 100 }),
    account({ localId: 'w-2', name: 'Wallet', balance: 200 }),
    account({ localId: 'cash-1', name: 'Cash in Hand', type: 'cash', balance: 1000 }),
  ]);

  await assert.rejects(
    () => recordInterAccountTransfer({ fromAccount: 'Wallet', toAccount: 'Cash in Hand', amount: 50 }),
    /ambiguous/i
  );
  assert.equal(await db.transactions.count(), 0, 'no transfer is recorded');
  assert.equal((await db.accounts.get('w-1')).balance, 100);
  assert.equal((await db.accounts.get('w-2')).balance, 200);
});

// ---------------------------------------------------------------------------
// 4. Duplicate / replayed sync (runtime)
// ---------------------------------------------------------------------------

test('4C a replayed pull of the same transfer is idempotent (one local row, no double effect)', async () => {
  const serverTx = {
    localId: 'tr-replay',
    type: 'transfer',
    amount: 1500,
    fee: 25,
    account: 'City Bank',
    toAccount: 'Cash in Hand',
    accountLocalId: 'bank-1',
    toAccountLocalId: 'cash-1',
    revision: 3,
    isDeleted: false,
    clientUpdatedAt: '2026-12-19T00:00:00.000Z',
  };
  setHttpHandler(async ({ method, url }) => {
    if (method === 'get' && url.startsWith('/sync/pull')) {
      return {
        serverTime: '2026-12-19T00:00:00.000Z',
        transactions: [serverTx],
        accounts: [],
        tools: [],
      };
    }
    throw new Error(`unexpected ${method} ${url}`);
  });

  await pullDeltaChanges(true);
  await pullDeltaChanges(true); // a replayed/duplicate pull must not duplicate the row

  assert.equal(await db.transactions.count(), 1, 'the transaction is stored exactly once');
  const stored = await db.transactions.get('tr-replay');
  assert.equal(stored.revision, 3);
  assert.equal(stored.baseRevision, 3);
});

test('4C a pull never clobbers a locally queued (unpushed) transaction', async () => {
  await db.transactions.put({
    localId: 'tr-local',
    userId: USER,
    type: 'transfer',
    amount: 900,
    fee: 10,
    revision: 1,
    baseRevision: 1,
    synced: false,
    isDeleted: 0,
  });
  await db.syncQueue.add({ userId: USER, entity: 'transactions', localId: 'tr-local', operation: 'create', retries: 0, createdAt: new Date() });

  setHttpHandler(async ({ method, url }) => {
    if (method === 'get' && url.startsWith('/sync/pull')) {
      return {
        serverTime: '2026-12-19T00:00:00.000Z',
        transactions: [{ localId: 'tr-local', type: 'transfer', amount: 1, fee: 0, revision: 9, isDeleted: false }],
        accounts: [],
        tools: [],
      };
    }
    throw new Error(`unexpected ${method} ${url}`);
  });

  await pullDeltaChanges(true);

  const stored = await db.transactions.get('tr-local');
  assert.equal(stored.amount, 900, 'the unpushed local edit is preserved');
  assert.equal(stored.fee, 10);
});
