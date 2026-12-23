import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addMoney,
  isSafeMoney,
  roundMoney,
  subMoney,
  sumMoney,
  toMoney,
} from '../src/utils/money.js';

/**
 * Phase 5B — Money Precision & Arithmetic Consistency.
 *
 * Targeted regressions covering:
 *   1. toMoney / isSafeMoney validation replacing parseFloat in ToolsPage
 *   2. sumMoney replacing raw reduce on repayment/debt lists
 *   3. subMoney replacing raw subtraction on remaining/repaid stored fields
 *   4. sumMoney for display totals (filteredTotal, group.total, etc.)
 *   5. Edge cases: empty arrays, NaN inputs, zero values, negative-prevention
 */

// ---------------------------------------------------------------------------
// 1. Input coercion — toMoney / isSafeMoney
// ---------------------------------------------------------------------------

test('5B toMoney coerces valid string and numeric inputs', () => {
  assert.equal(toMoney('100.50'), 100.5);
  assert.equal(toMoney('0'), 0);
  assert.equal(toMoney(0), 0);
  assert.equal(toMoney(1500), 1500);
});

test('5B toMoney returns 0 for unsafe / non-numeric inputs', () => {
  assert.equal(toMoney(''), 0);
  assert.equal(toMoney(NaN), 0);
  assert.equal(toMoney(Infinity), 0);
  assert.equal(toMoney(-Infinity), 0);
  assert.equal(toMoney(null), 0);
  assert.equal(toMoney(undefined), 0);
});

test('5B isSafeMoney accepts finite values within safe magnitude', () => {
  assert.equal(isSafeMoney(100.5), true);
  assert.equal(isSafeMoney(0), true);
  assert.equal(isSafeMoney(-0.01), true);
});

test('5B isSafeMoney rejects non-finite and unsafe-magnitude values', () => {
  assert.equal(isSafeMoney(Infinity), false);
  assert.equal(isSafeMoney(NaN), false);
  assert.equal(isSafeMoney(1e300), false);
});

// ---------------------------------------------------------------------------
// 2. roundMoney — half away from zero, no -0
// ---------------------------------------------------------------------------

test('5B roundMoney rounds half away from zero symmetrically', () => {
  assert.equal(roundMoney(1.005), 1.01);
  assert.equal(roundMoney(-1.005), -1.01);
  assert.equal(roundMoney(100.4), 100.4);
  assert.equal(roundMoney(100.56789), 100.57);
});

test('5B roundMoney never returns -0', () => {
  assert.equal(Object.is(roundMoney(-0.004), 0), true, 'should be +0 not -0');
  assert.equal(Object.is(roundMoney(0), 0), true);
});

test('5B roundMoney on a clean whole number is a no-op', () => {
  assert.equal(roundMoney(5000), 5000);
  assert.equal(roundMoney(1500.00), 1500);
});

// ---------------------------------------------------------------------------
// 3. subMoney — stored remaining/repaid field calculations
// ---------------------------------------------------------------------------

test('5B subMoney: standard debt remaining after partial repayment', () => {
  // origAmount − repaid → remaining
  assert.equal(subMoney(1500.00, 450.75), 1049.25);
  assert.equal(subMoney(100.00, 33.33), 66.67);
});

test('5B subMoney: fully repaid debt produces exactly 0', () => {
  assert.equal(subMoney(500.00, 500.00), 0);
  assert.equal(Object.is(subMoney(500.00, 500.00), 0), true, 'no -0');
});

test('5B Math.max(0, subMoney) prevents negative remaining', () => {
  // A repayment greater than the debt amount must not produce a negative remaining.
  const remaining = Math.max(0, subMoney(100.00, 150.00));
  assert.equal(remaining, 0);
});

// ---------------------------------------------------------------------------
// 4. sumMoney — repayment aggregation (mirrors debtsList useMemo + handlers)
// ---------------------------------------------------------------------------

test('5B sumMoney: aggregate repayments from derived list .amount field', () => {
  // repaymentsList items have shape { amount: number, ... } — the .amount
  // field is already a number (from useMemo), not nested under .data.
  const repayments = [
    { amount: 450.50 },
    { amount: 200.25 },
  ];
  const total = sumMoney(repayments.map((r) => r.amount));
  assert.equal(total, 650.75);
});

test('5B sumMoney: handles empty repayment array (new debt, no repayments)', () => {
  assert.equal(sumMoney([]), 0);
  assert.equal(sumMoney(null), 0);
});

test('5B sumMoney: rounds once at the boundary (not per-step)', () => {
  // 10 × 0.1 would drift to 0.9999... with per-step addition.
  assert.equal(sumMoney(new Array(10).fill(0.1)), 1.0);
  // Three thirds should sum to 1.00.
  assert.equal(sumMoney([33.33, 33.33, 33.34]), 100.0);
});

// ---------------------------------------------------------------------------
// 5. Full debt lifecycle — mirrors handleSaveDebt + handleRecordRepayment
// ---------------------------------------------------------------------------

test('5B handleSaveDebt (new): remaining equals roundMoney(num) on creation', () => {
  const amountInput = '5000.00';
  const num = toMoney(amountInput);
  assert.equal(isSafeMoney(num), true);
  assert.ok(num > 0);
  // New record: repaid: 0, remaining: roundMoney(num)
  const remaining = roundMoney(num);
  assert.equal(remaining, 5000.0);
});

test('5B handleSaveDebt (edit): actualRepaid from sumMoney, newRemaining via subMoney', () => {
  // repaymentsList items for the edited debt
  const repayments = [{ amount: 250.00 }, { amount: 100.75 }];
  const actualRepaid = sumMoney(repayments.map((r) => r.amount));
  assert.equal(actualRepaid, 350.75);

  const num = toMoney('1000.00');
  const newRemaining = Math.max(0, subMoney(num, actualRepaid));
  assert.equal(newRemaining, 649.25);
});

test('5B handleRecordRepayment: addMoney(existingRepaid, num), subMoney(amount, newRepaid)', () => {
  const existingRepaid = 250.00;
  const paymentAmount = toMoney('150.75');
  const newRepaid = addMoney(existingRepaid, paymentAmount);
  assert.equal(newRepaid, 400.75);

  const debtAmount = toMoney('1000.00');
  const newRemaining = Math.max(0, subMoney(debtAmount, newRepaid));
  assert.equal(newRemaining, 599.25);
});

test('5B handleDeleteRepayment: sumMoney of remaining repayments from derived .amount', () => {
  // repaymentsList (derived list) items have .amount directly — not .data.amount.
  const allRepayments = [
    { localId: 'r1', debtId: 'd1', amount: 150.00 },
    { localId: 'r2', debtId: 'd1', amount: 200.50 },
    { localId: 'r3', debtId: 'd1', amount: 100.25 },
  ];
  const deletedId = 'r2';

  // After deleting r2, sum the remaining repayments
  const remaining = allRepayments.filter(
    (r) => r.localId !== deletedId && r.debtId === 'd1'
  );
  const newRepaid = sumMoney(remaining.map((r) => r.amount));
  assert.equal(newRepaid, 250.25); // 150.00 + 100.25

  const origAmount = toMoney('500.00') || 0;
  const newRemaining = Math.max(0, subMoney(origAmount, newRepaid));
  assert.equal(newRemaining, 249.75);
});

// ---------------------------------------------------------------------------
// 6. Display-total sumMoney (filteredTotal, group.total, etc.)
// ---------------------------------------------------------------------------

test('5B sumMoney for filteredTotal: 0.1 + 0.2 + 0.3 equals 0.6 exactly', () => {
  const transactions = [
    { amount: 0.1 },
    { amount: 0.2 },
    { amount: 0.3 },
  ];
  const total = sumMoney(transactions.map((tx) => tx.amount));
  assert.equal(total, 0.6, 'no floating-point drift in filtered total');
});

test('5B sumMoney for group.total: 100 items of 0.01 equals 1.00 exactly', () => {
  const items = new Array(100).fill({ amount: 0.01 });
  assert.equal(sumMoney(items.map((tx) => tx.amount)), 1.0);
});

test('5B sumMoney handles mixed valid and coercible inputs without crash', () => {
  // Some stored amounts may be strings (legacy serialization edge case)
  const amounts = [100, '50.25', 25.75, null, undefined];
  const total = sumMoney(amounts);
  // null and undefined coerce to 0 via toMoney inside sumMoney
  assert.equal(total, 176.0);
});

// ---------------------------------------------------------------------------
// 7. moneyToReceive / moneyToPay / netPosition (mirrors useMemo aggregates)
// ---------------------------------------------------------------------------

test('5B moneyToReceive and moneyToPay via sumMoney, netPosition via subMoney', () => {
  const debts = [
    { type: 'owe',  remaining: 850.50 },
    { type: 'owe',  remaining: 200.25 },
    { type: 'owed', remaining: 300.00 },
    { type: 'owed', remaining: 150.00 },
  ];

  const moneyToReceive = sumMoney(debts.filter((d) => d.type === 'owe').map((d) => d.remaining));
  const moneyToPay     = sumMoney(debts.filter((d) => d.type === 'owed').map((d) => d.remaining));
  const netPosition    = subMoney(moneyToReceive, moneyToPay);

  assert.equal(moneyToReceive, 1050.75);
  assert.equal(moneyToPay, 450.00);
  assert.equal(netPosition, 600.75);
});

test('5B netPosition is 0 when balanced, not -0', () => {
  const net = subMoney(500.00, 500.00);
  assert.equal(net, 0);
  assert.equal(Object.is(net, 0), true);
});
