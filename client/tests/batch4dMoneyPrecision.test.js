import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
// Installs fake-indexeddb + browser-global shims and the network double for
// services/api.js BEFORE any production module is loaded.
import { setHttpHandler, clearHttpHandler } from './harness/setup.mjs';

const {
  MONEY_DECIMALS,
  addMoney,
  subMoney,
  sumMoney,
  roundMoney,
  toMoney,
  isSafeMoney,
  isValidMoneyAmount,
  nearlyEqualMoney,
  formatMoney,
} = await import('../src/utils/money.js');
const { computeBalanceSummary } = await import('../src/utils/balanceRules.js');
const { validateReconciliation } = await import('../src/services/localRestoreService.js');
const { default: db } = await import('../src/db/localDb.js');
const { setActiveUserId } = await import('../src/services/syncService.js');
const { adjustAccountBalance, recordInterAccountTransfer } = await import('../src/services/accountService.js');

/**
 * Phase 4D — Money precision & rounding (client).
 *
 * Pure coverage pins the canonical money rules (2-decimal BDT, half away from
 * zero, non-finite coerce/reject, round-once-at-boundaries). Runtime coverage
 * executes the real account/transfer service layer against fake-indexeddb to
 * verify the balance write and transfer arithmetic no longer accumulate binary
 * drift and that invalid amounts are refused.
 */

const USER = 'user-4d';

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
// 1. Canonical money rules — pure
// ---------------------------------------------------------------------------

test('4D the currency precision is 2 decimals and invalid values coerce to 0', () => {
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

  // 10 × 0.1 accumulated with a naive `+` drifts to 0.9999999999999999.
  let running = 99; // start at a clean non-zero base
  for (let i = 0; i < 10; i += 1) running = addMoney(running, 0.1);
  assert.equal(running, 100);

  // Aggregation is rounded a single time at the end (never per step).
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
  assert.equal(isSafeMoney(1e300), false); // beyond safe magnitude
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

test('4D the canonical formatter is 2-decimal and locale-consistent', () => {
  assert.equal(formatMoney(1234.5), '৳1,234.50');
  assert.equal(formatMoney(0), '৳0.00');
  assert.equal(formatMoney('not-a-number'), '৳0.00');
  assert.equal(formatMoney(9.999), '৳10.00');
});

// ---------------------------------------------------------------------------
// 2. Balance write & summary aggregation — runtime
// ---------------------------------------------------------------------------

test('4D adjustAccountBalance rounds the stored balance instead of drifting', async () => {
  await db.accounts.put(account({ localId: 'acc-1', name: 'City Bank', balance: 0.1 }));

  const updated = await adjustAccountBalance('City Bank', 0.2, 'bank', { accountLocalId: 'acc-1' });
  assert.equal(updated.balance, 0.3); // not 0.30000000000000004
  assert.equal((await db.accounts.get('acc-1')).balance, 0.3);
});

test('4D repeated balance adjustments converge exactly (10 × 0.1)', async () => {
  await db.accounts.put(account({ localId: 'acc-2', name: 'City Bank', balance: 0 }));

  for (let i = 0; i < 10; i += 1) {
    await adjustAccountBalance('City Bank', 0.1, 'bank', { accountLocalId: 'acc-2' });
  }
  assert.equal((await db.accounts.get('acc-2')).balance, 1);
});

test('4D adjustAccountBalance refuses a non-finite or sub-minor-unit delta', async () => {
  await db.accounts.put(account({ localId: 'acc-3', name: 'City Bank', balance: 500 }));

  assert.equal(await adjustAccountBalance('City Bank', Infinity, 'bank', { accountLocalId: 'acc-3' }), null);
  assert.equal(await adjustAccountBalance('City Bank', NaN, 'bank', { accountLocalId: 'acc-3' }), null);
  assert.equal(await adjustAccountBalance('City Bank', 0.001, 'bank', { accountLocalId: 'acc-3' }), null);

  assert.equal((await db.accounts.get('acc-3')).balance, 500, 'no invalid write is applied');
  assert.equal(await db.syncQueue.count(), 0, 'no invalid write is queued');
});

test('4D the balance summary aggregates decimal balances without drift', () => {
  const s = computeBalanceSummary([
    { name: 'City Bank', type: 'bank', balance: 0.1 },
    { name: 'bKash', type: 'mfs', balance: 0.2 },
    { name: 'Cash in Hand', type: 'cash', balance: 0.3 },
  ]);
  assert.equal(s.liquidBalance, 0.6);
  assert.equal(s.cashInHand, 0.3);
});

// ---------------------------------------------------------------------------
// 3. Transfers & fees — runtime
// ---------------------------------------------------------------------------

test('4D recordInterAccountTransfer computes the debit and credit at currency precision', async () => {
  await db.accounts.bulkPut([
    account({ localId: 'bank-1', name: 'City Bank', balance: 1000 }),
    account({ localId: 'cash-1', name: 'Cash in Hand', type: 'cash', balance: 0 }),
  ]);

  const tx = await recordInterAccountTransfer({
    fromAccount: 'City Bank',
    toAccount: 'Cash in Hand',
    amount: 33.33,
    fee: 0.01,
  });

  assert.equal((await db.accounts.get('bank-1')).balance, 966.66); // 1000 − 33.33 − 0.01
  assert.equal((await db.accounts.get('cash-1')).balance, 33.33); // fee is never credited
  assert.equal(tx.amount, 33.33);
  assert.equal(tx.fee, 0.01);
});

test('4D recordInterAccountTransfer rejects a non-finite amount and writes nothing', async () => {
  await db.accounts.bulkPut([
    account({ localId: 'bank-1', name: 'City Bank', balance: 1000 }),
    account({ localId: 'cash-1', name: 'Cash in Hand', type: 'cash', balance: 0 }),
  ]);

  await assert.rejects(
    () => recordInterAccountTransfer({ fromAccount: 'City Bank', toAccount: 'Cash in Hand', amount: Infinity }),
    /valid transfer amount/i
  );
  assert.equal(await db.transactions.count(), 0);
  assert.equal((await db.accounts.get('bank-1')).balance, 1000);
});

// ---------------------------------------------------------------------------
// 4. Reconciliation tolerance — pure
// ---------------------------------------------------------------------------

test('4D restore reconciliation tolerates sub-cent drift but rejects a real discrepancy', () => {
  const envelope = (balance) => ({
    accounts: [{ localId: 'acc-1', balanceMode: 'ledger_derived', openingBalance: 100, balance }],
    balanceLedger: [{ accountLocalId: 'acc-1', delta: 0.1 }, { accountLocalId: 'acc-1', delta: 0.2 }],
  });

  // 100 + 0.1 + 0.2 = 100.3; a value within half a minor unit is accepted.
  assert.deepEqual(validateReconciliation(envelope(100.3)), []);
  assert.equal(validateReconciliation(envelope(100.30000000000001)).length, 0);

  const wrong = validateReconciliation(envelope(101));
  assert.equal(wrong.length, 1);
  assert.equal(wrong[0].accountLocalId, 'acc-1');
  assert.equal(wrong[0].expectedBalance, 100.3);
});
