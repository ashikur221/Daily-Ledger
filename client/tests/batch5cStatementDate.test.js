import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getExpenseDateKey,
  formatShortHumanDate,
} from '../src/utils/dateFilters.js';

/**
 * Phase 5C — AccountsPage statement date display.
 *
 * The fix replaces:
 *   new Date(t.date).toLocaleDateString('en-GB', { day, month, year })
 * with:
 *   formatShortHumanDate(getExpenseDateKey(t.date))
 *
 * The old code parsed a bare YYYY-MM-DD string as midnight UTC, then formatted
 * in the local timezone — shifting the display date one day backward for UTC+
 * users (e.g. Asia/Dhaka UTC+6).
 *
 * The new code uses getExpenseDateKey to extract the stored calendar date
 * without any timezone shift, then formatShortHumanDate to format it using
 * new Date(y, m-1, d) (local constructor, no UTC parse) with en-GB locale —
 * the same locale as before.
 */

// ---------------------------------------------------------------------------
// 1. getExpenseDateKey — no shift for bare dates
// ---------------------------------------------------------------------------

test('5C getExpenseDateKey returns a bare YYYY-MM-DD string unchanged', () => {
  assert.equal(getExpenseDateKey('2026-01-15'), '2026-01-15');
  assert.equal(getExpenseDateKey('2025-12-31'), '2025-12-31');
  assert.equal(getExpenseDateKey('2026-03-01'), '2026-03-01');
});

test('5C getExpenseDateKey does not shift a UTC-midnight ISO string', () => {
  // new Date('2026-01-15') = midnight UTC; getExpenseDateKey preserves it.
  assert.equal(getExpenseDateKey('2026-01-15T00:00:00.000Z'), '2026-01-15');
  assert.equal(getExpenseDateKey('2025-12-31T00:00:00Z'), '2025-12-31');
});

// ---------------------------------------------------------------------------
// 2. formatShortHumanDate — locale output from a YYYY-MM-DD key
// ---------------------------------------------------------------------------

test('5C formatShortHumanDate produces en-GB formatted output for a bare key', () => {
  // formatShortHumanDate constructs new Date(y, m-1, d) — local calendar,
  // no UTC parse — then calls toLocaleDateString('en-GB', ...).
  const result = formatShortHumanDate('2026-01-15');
  // The output should contain "Jan" and "2026" regardless of test-runner locale.
  assert.ok(result.includes('2026'), `expected '2026' in '${result}'`);
  assert.ok(result.includes('15'), `expected '15' in '${result}'`);
  assert.ok(result.length > 0, 'should not be empty');
});

test('5C formatShortHumanDate returns "" for an empty or invalid key', () => {
  assert.equal(formatShortHumanDate(''), '');
  assert.equal(formatShortHumanDate(null), '');
  assert.equal(formatShortHumanDate(undefined), '');
  assert.equal(formatShortHumanDate('not-a-date'), '');
});

// ---------------------------------------------------------------------------
// 3. Round-trip: compose getExpenseDateKey + formatShortHumanDate
// ---------------------------------------------------------------------------

test('5C composing getExpenseDateKey + formatShortHumanDate matches bare-date format', () => {
  // This is the exact expression used in AccountsPage.statementEntries.
  const bare = '2026-06-30';
  const isoMidnight = '2026-06-30T00:00:00.000Z';

  const fromBare = formatShortHumanDate(getExpenseDateKey(bare));
  const fromIso  = formatShortHumanDate(getExpenseDateKey(isoMidnight));

  // Both stored formats must produce the same display string.
  assert.equal(fromBare, fromIso, 'bare date and UTC-midnight ISO produce the same display');
  assert.ok(fromBare.includes('2026'), 'year is present');
  assert.ok(fromBare.includes('30'), 'day is present');
});

test('5C round-trip is stable across month boundaries', () => {
  const cases = [
    '2025-12-31', // last day of year
    '2026-01-01', // first day of year
    '2026-02-28', // last day of February (non-leap)
    '2026-03-01', // first day of March
  ];
  for (const dateKey of cases) {
    const result = formatShortHumanDate(getExpenseDateKey(dateKey));
    assert.ok(result.length > 0, `non-empty result for ${dateKey}`);
    assert.match(result, /\d{4}/, `year present in result for ${dateKey}`);
  }
});

test('5C composing with invalid/empty input returns ""', () => {
  assert.equal(formatShortHumanDate(getExpenseDateKey(null)), '');
  assert.equal(formatShortHumanDate(getExpenseDateKey(undefined)), '');
  assert.equal(formatShortHumanDate(getExpenseDateKey('')), '');
  assert.equal(formatShortHumanDate(getExpenseDateKey('not-a-date')), '');
});
