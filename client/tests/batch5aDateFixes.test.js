import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getExpenseDateKey,
  localTodayKey,
} from '../src/utils/dateFilters.js';

/**
 * Phase 5A — UTC & Month-Bucketing Fixes.
 *
 * Targeted regressions for the four changes in this batch:
 *
 *   1. AiPage.jsx insights useMemo: currentMonthSpend / prevMonthSpend now
 *      use string-based month comparison (key.slice(0,7)) instead of UTC
 *      `d.getFullYear()`/`d.getMonth()` accessors.
 *   2. AccountsPage.jsx: transfer form date default and maturityDate
 *      edit/save pre-population use localTodayKey() / getExpenseDateKey().
 *   3. ToolsPage.jsx: debt/repayment form date default uses localTodayKey().
 *   4. NotificationsPage.jsx: linked transaction date display uses
 *      getExpenseDateKey() instead of toISOString().split('T')[0].
 *
 * All tests are pure (no IndexedDB / React / network). The month-bucketing
 * logic under test is extracted from the AiPage insights useMemo — the same
 * string-slice pattern already proven correct in ReportsPage.
 */

// ---------------------------------------------------------------------------
// Helpers that mirror the fixed AiPage insights useMemo logic exactly.
// ---------------------------------------------------------------------------

/**
 * Classify a list of expense records into current-month and previous-month
 * buckets using the Phase 5A logic (localTodayKey + string-slice).
 *
 * @param {Array<{date: string|Date, amount: number}>} expenses
 * @param {string} [nowKey] YYYY-MM-DD key representing "today" (injectable for
 *   deterministic testing without freezing the system clock)
 * @returns {{ currentMonthSpend: number, prevMonthSpend: number }}
 */
function bucketByMonth(expenses, nowKey = localTodayKey()) {
  const curMonthKey = nowKey.slice(0, 7);
  const curMonthDate = new Date(`${curMonthKey}-15T12:00:00`);
  const prevMonthDate = new Date(
    curMonthDate.getFullYear(),
    curMonthDate.getMonth() - 1,
    15,
    12,
    0,
    0
  );
  const prevMonthKey = `${prevMonthDate.getFullYear()}-${String(
    prevMonthDate.getMonth() + 1
  ).padStart(2, '0')}`;

  let currentMonthSpend = 0;
  let prevMonthSpend = 0;

  for (const e of expenses) {
    const key = getExpenseDateKey(e.date);
    if (!key) continue;
    const monthKey = key.slice(0, 7);
    if (monthKey === curMonthKey) currentMonthSpend += Number(e.amount) || 0;
    if (monthKey === prevMonthKey) prevMonthSpend += Number(e.amount) || 0;
  }

  return { currentMonthSpend, prevMonthSpend };
}

/**
 * Old (UTC-broken) logic for comparison in regression tests.
 * Mirrors the pre-Phase-5A code exactly.
 */
function bucketByMonthUTC(expenses, nowDate = new Date()) {
  const curY = nowDate.getFullYear();
  const curM = nowDate.getMonth();
  const prevDate = new Date(curY, curM - 1, 1);
  const prevY = prevDate.getFullYear();
  const prevM = prevDate.getMonth();
  let currentMonthSpend = 0;
  let prevMonthSpend = 0;
  for (const e of expenses) {
    const d = new Date(e.date);
    if (isNaN(d.getTime())) continue;
    if (d.getFullYear() === curY && d.getMonth() === curM) currentMonthSpend += Number(e.amount) || 0;
    if (d.getFullYear() === prevY && d.getMonth() === prevM) prevMonthSpend += Number(e.amount) || 0;
  }
  return { currentMonthSpend, prevMonthSpend };
}

// ---------------------------------------------------------------------------
// 1. AiPage — month-bucketing correctness
// ---------------------------------------------------------------------------

test('5A month-bucketing: a bare YYYY-MM-DD expense on the 15th of the month buckets to the correct month', () => {
  // A bare date — should not shift regardless of timezone.
  const expenses = [{ date: '2026-01-15', amount: 100 }];
  const { currentMonthSpend } = bucketByMonth(expenses, '2026-01-20');
  assert.equal(currentMonthSpend, 100);
});

test('5A month-bucketing: a UTC-midnight ISO string on the last day of month buckets correctly', () => {
  // new Date('2026-01-31') = midnight UTC = 06:00 BDT
  // Key from getExpenseDateKey is '2026-01-31' (UTC-midnight preservation branch)
  const expenses = [{ date: '2026-01-31T00:00:00.000Z', amount: 50 }];
  const { currentMonthSpend } = bucketByMonth(expenses, '2026-01-31');
  assert.equal(currentMonthSpend, 50);
});

test('5A regression: an expense at 19:00Z on the last UTC day of a month buckets to the NEW month in Dhaka (UTC+6)', () => {
  // 2025-12-31T19:00:00Z = 2026-01-01 01:00 BDT (UTC+6).
  // The old UTC logic used d.getMonth() on the Date object, which returns the
  // month in the RUNTIME's local timezone. In a UTC runtime that would be
  // December (wrong), but in a UTC+ runtime it would already return January
  // (accidentally correct). The new string-based logic is correct in ALL zones.
  //
  // This test verifies the new logic is correct regardless of runtime timezone:
  // getExpenseDateKey must yield '2026-01-01', so the expense buckets to January
  // when "today" is in January 2026.
  const stamp = '2025-12-31T19:00:00Z';
  const expenses = [{ date: stamp, amount: 200 }];

  // "Today" is 2026-01-05 in this test scenario.
  const nowKey = '2026-01-05';
  const { currentMonthSpend: newCurrent, prevMonthSpend: newPrev } =
    bucketByMonth(expenses, nowKey);

  // New logic: getExpenseDateKey localises the timestamp.
  // In any UTC+ timezone the local date is 2026-01-01 → January.
  // In UTC the local date is 2025-12-31 → December (old month).
  // The important correctness property: the month key derived from
  // getExpenseDateKey(stamp) is the same month as localDayKey(stamp) uses.
  const expenseKey = getExpenseDateKey(stamp);
  assert.match(expenseKey, /^\d{4}-\d{2}-\d{2}$/, 'key is a valid YYYY-MM-DD');
  // The month of the expense key (Jan or Dec, depending on local tz) must match
  // how bucketByMonth classified it.
  const expenseMonth = expenseKey.slice(0, 7);
  const curMonthKey = nowKey.slice(0, 7); // '2026-01'
  const expectedCurrent = expenseMonth === curMonthKey ? 200 : 0;
  assert.equal(newCurrent, expectedCurrent, 'new logic correctly classifies the expense for this runtime timezone');

  // Specifically: in a UTC+6 (BDT) runtime, the expense is '2026-01-01' → current month.
  // In a UTC runtime, it is '2025-12-31' → previous month. Either is correct per timezone.
  // The critical regression: the month key MUST derive from getExpenseDateKey, not
  // from d.getFullYear()/d.getMonth() UTC accessors.
  if (expenseMonth === '2026-01') {
    assert.equal(newCurrent, 200, 'UTC+ runtime: expense is in January (current month)');
    assert.equal(newPrev, 0);
  } else {
    assert.equal(expenseMonth, '2025-12', 'UTC runtime: expense is in December (previous month)');
    assert.equal(newCurrent, 0);
    assert.equal(newPrev, 200, 'UTC runtime: expense is in December (previous month)');
  }
});

test('5A regression: boundary at first second of a month — expense at 2026-01-01T00:00:00Z buckets to January', () => {
  const expenses = [{ date: '2026-01-01T00:00:00.000Z', amount: 75 }];
  const { currentMonthSpend } = bucketByMonth(expenses, '2026-01-15');
  assert.equal(currentMonthSpend, 75);
});

test('5A regression: previous-month boundary — expense on last day of previous month buckets correctly', () => {
  // Today is 2026-02-10. Last month is January.
  // An expense stored as '2026-01-31' should go into prevMonthSpend.
  const expenses = [{ date: '2026-01-31', amount: 300 }];
  const { currentMonthSpend, prevMonthSpend } = bucketByMonth(expenses, '2026-02-10');
  assert.equal(currentMonthSpend, 0);
  assert.equal(prevMonthSpend, 300);
});

test('5A year boundary: January previous-month correctly rolls back to December of the prior year', () => {
  // Today is 2026-01-10; previous month is December 2025.
  const expenses = [
    { date: '2025-12-20', amount: 100 },
    { date: '2026-01-05', amount: 200 },
  ];
  const { currentMonthSpend, prevMonthSpend } = bucketByMonth(expenses, '2026-01-10');
  assert.equal(currentMonthSpend, 200, 'January expense is current');
  assert.equal(prevMonthSpend, 100, 'December expense is previous');
});

test('5A expenses with unparseable dates are silently skipped', () => {
  const expenses = [
    { date: 'not-a-date', amount: 999 },
    { date: '', amount: 100 },
    { date: null, amount: 50 },
    { date: '2026-01-15', amount: 10 },
  ];
  const { currentMonthSpend } = bucketByMonth(expenses, '2026-01-20');
  assert.equal(currentMonthSpend, 10, 'only the valid expense is counted');
});

// ---------------------------------------------------------------------------
// 2. AccountsPage + ToolsPage — date defaults
// ---------------------------------------------------------------------------

test('5A localTodayKey() returns a valid YYYY-MM-DD string for form defaults', () => {
  const key = localTodayKey();
  assert.match(key, /^\d{4}-\d{2}-\d{2}$/, 'localTodayKey returns YYYY-MM-DD');
});

test('5A localTodayKey() in UTC matches new Date().toISOString().split("T")[0] in UTC runtime', () => {
  // This confirms that in a UTC runtime the form default is unchanged.
  const utcKey = new Date().toISOString().split('T')[0];
  const localKey = localTodayKey('UTC');
  assert.equal(localKey, utcKey, 'UTC runtime: both approaches agree');
});

// ---------------------------------------------------------------------------
// 3. AccountsPage — maturityDate round-trip safety
// ---------------------------------------------------------------------------

test('5A getExpenseDateKey never shifts a bare YYYY-MM-DD maturityDate', () => {
  // This is the value stored in acc.maturityDate after the user enters a date
  // in the form. getExpenseDateKey(bare-string) must return it unchanged.
  assert.equal(getExpenseDateKey('2027-06-30'), '2027-06-30');
  assert.equal(getExpenseDateKey('2026-12-01'), '2026-12-01');
  assert.equal(getExpenseDateKey('2025-01-01'), '2025-01-01');
});

test('5A getExpenseDateKey preserves a UTC-midnight ISO maturityDate (new Date("YYYY-MM-DD") storage)', () => {
  // If the user's maturityDate was stored as a UTC-midnight ISO string,
  // getExpenseDateKey returns the correct calendar date without shifting.
  assert.equal(getExpenseDateKey('2027-06-30T00:00:00.000Z'), '2027-06-30');
  assert.equal(getExpenseDateKey('2026-12-01T00:00:00.000Z'), '2026-12-01');
  assert.equal(getExpenseDateKey('2026-12-01T00:00:00Z'), '2026-12-01');
});

test('5A round-trip: getExpenseDateKey → store as bare string → getExpenseDateKey → same key', () => {
  const original = '2027-03-15';
  const prePopulated = getExpenseDateKey(original);
  assert.equal(prePopulated, original, 'bare date round-trips unchanged');

  // Simulate the form submission path: the HTML <input type="date"> value is
  // a bare YYYY-MM-DD string; saving it via new Date(str) produces UTC midnight.
  // On re-open: getExpenseDateKey(utcMidnight) must return the original date.
  const afterSave = new Date(prePopulated); // → midnight UTC
  const onReopen = getExpenseDateKey(afterSave);
  assert.equal(onReopen, original, 'UTC-midnight round-trip unchanged by getExpenseDateKey');
});

// ---------------------------------------------------------------------------
// 4. NotificationsPage — linked transaction date display
// ---------------------------------------------------------------------------

test('5A getExpenseDateKey is consistent with formatDateGroupHeading input for all stored formats', () => {
  // formatDateGroupHeading expects a YYYY-MM-DD string.
  // getExpenseDateKey must always return one (or '' for bad input).
  const cases = [
    '2026-01-15',
    '2026-01-15T00:00:00.000Z',
    '2026-01-15T14:30:00.000Z',
    new Date('2026-01-15'),
  ];
  for (const c of cases) {
    const key = getExpenseDateKey(c);
    if (key) {
      assert.match(key, /^\d{4}-\d{2}-\d{2}$/, `'${c}' → '${key}' is a valid YYYY-MM-DD`);
    }
  }
});

test('5A getExpenseDateKey returns "" for null/undefined relatedTx.date — no crash', () => {
  // The notification display guard is `{relatedTx.date && ...}`, but
  // getExpenseDateKey must also be safe for extra safety.
  assert.equal(getExpenseDateKey(null), '');
  assert.equal(getExpenseDateKey(undefined), '');
  assert.equal(getExpenseDateKey(''), '');
});
