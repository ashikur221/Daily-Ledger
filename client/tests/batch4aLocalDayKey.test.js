import test from 'node:test';
import assert from 'node:assert/strict';

import {
  localDayKey,
  localTodayKey,
  localDayOffsetKey,
  isValidTimeZone,
  resolveUserTimeZone,
  getExpenseDateKey,
} from '../src/utils/dateFilters.js';

/**
 * Phase 4A — Timezone-correct financial date grouping.
 *
 * Pure unit coverage for the shared `localDayKey(date, timezone)` helper and
 * the calendar-date extraction used by the Dashboard/Reports/Ledger/Deposits
 * summaries, plus summary regressions across UTC+0, Asia/Dhaka (UTC+6),
 * Asia/Shanghai (UTC+8) and a negative offset (America/New_York), covering
 * midnight and month/year boundaries and invalid inputs.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const iso = (s) => new Date(s);

// ---------------------------------------------------------------------------
// 1. localDayKey — timezone-aware instant → calendar day
// ---------------------------------------------------------------------------

test('4A localDayKey resolves the calendar day in UTC (UTC+0)', () => {
  assert.equal(localDayKey(iso('2025-12-31T23:59:59Z'), 'UTC'), '2025-12-31');
  assert.equal(localDayKey(iso('2026-01-01T00:00:00Z'), 'UTC'), '2026-01-01');
  assert.equal(localDayKey(iso('2026-01-01T00:00:00.000Z'), 'UTC'), '2026-01-01');
});

test('4A localDayKey rolls forward for Asia/Dhaka (UTC+6) around local midnight and New Year', () => {
  // 19:00Z == 01:00 next day in Dhaka → crosses the year boundary
  assert.equal(localDayKey(iso('2025-12-31T19:00:00Z'), 'Asia/Dhaka'), '2026-01-01');
  // 17:59:59Z == 23:59:59 same day in Dhaka
  assert.equal(localDayKey(iso('2025-12-31T17:59:59Z'), 'Asia/Dhaka'), '2025-12-31');
  // month boundary: 2025-01-31T20:00Z == 2025-02-01 02:00 Dhaka
  assert.equal(localDayKey(iso('2025-01-31T20:00:00Z'), 'Asia/Dhaka'), '2025-02-01');
});

test('4A localDayKey resolves Asia/Shanghai (UTC+8)', () => {
  assert.equal(localDayKey(iso('2025-12-31T16:00:00Z'), 'Asia/Shanghai'), '2026-01-01');
  assert.equal(localDayKey(iso('2025-12-31T15:59:59Z'), 'Asia/Shanghai'), '2025-12-31');
});

test('4A localDayKey resolves a negative offset (America/New_York, UTC-5)', () => {
  // 02:00Z == 21:00 previous day in New York (EST, winter)
  assert.equal(localDayKey(iso('2025-12-31T02:00:00Z'), 'America/New_York'), '2025-12-30');
  assert.equal(localDayKey(iso('2025-12-31T05:00:00Z'), 'America/New_York'), '2025-12-31');
});

test('4A localDayKey accepts Date, ISO string and epoch millis', () => {
  const instant = Date.parse('2026-03-15T18:30:00Z');
  const expected = localDayKey(new Date(instant), 'Asia/Dhaka'); // 2026-03-16 00:30 Dhaka
  assert.equal(expected, '2026-03-16');
  assert.equal(localDayKey('2026-03-15T18:30:00Z', 'Asia/Dhaka'), expected);
  assert.equal(localDayKey(instant, 'Asia/Dhaka'), expected);
});

test('4A localDayKey never throws and returns "" for invalid/empty dates', () => {
  assert.equal(localDayKey('not-a-date', 'UTC'), '');
  assert.equal(localDayKey(new Date('nonsense'), 'UTC'), '');
  assert.equal(localDayKey(null), '');
  assert.equal(localDayKey(undefined), '');
  assert.equal(localDayKey(''), '');
  assert.equal(localDayKey(NaN), '');
});

test('4A localDayKey falls back safely for an unknown timezone', () => {
  const key = localDayKey(iso('2026-06-15T12:00:00Z'), 'Not/AZone');
  assert.match(key, /^\d{4}-\d{2}-\d{2}$/);
});

test('4A isValidTimeZone accepts IANA zones and rejects junk', () => {
  assert.equal(isValidTimeZone('UTC'), true);
  assert.equal(isValidTimeZone('Asia/Dhaka'), true);
  assert.equal(isValidTimeZone('Not/AZone'), false);
  assert.equal(isValidTimeZone(''), false);
  assert.equal(isValidTimeZone(null), false);
  assert.equal(isValidTimeZone(undefined), false);
  assert.equal(isValidTimeZone(123), false);
});

test('4A resolveUserTimeZone returns a usable IANA zone or UTC', () => {
  const tz = resolveUserTimeZone();
  assert.equal(isValidTimeZone(tz), true);
});

// ---------------------------------------------------------------------------
// 2. localTodayKey / localDayOffsetKey — "today"/"yesterday" in local time
// ---------------------------------------------------------------------------

test('4A localTodayKey matches localDayKey(now) and is a valid calendar key', () => {
  const now = new Date();
  assert.equal(localTodayKey('Asia/Dhaka'), localDayKey(now, 'Asia/Dhaka'));
  assert.match(localTodayKey('UTC'), /^\d{4}-\d{2}-\d{2}$/);
});

test('4A localDayOffsetKey shifts whole calendar days in the target timezone', () => {
  const tz = 'UTC';
  const today = localTodayKey(tz);
  const yesterday = localDayOffsetKey(-1, tz);
  const tomorrow = localDayOffsetKey(1, tz);

  assert.equal(localDayOffsetKey(0, tz), today);
  // Calendar arithmetic (parsed as UTC) must differ by exactly one day.
  assert.equal(Date.parse(`${today}T00:00:00Z`) - Date.parse(`${yesterday}T00:00:00Z`), DAY_MS);
  assert.equal(Date.parse(`${tomorrow}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`), DAY_MS);
});

test('4A localDayOffsetKey steps whole calendar days across month/year boundaries', () => {
  // localDayOffsetKey derives from the live "today", so we assert the invariant
  // that consecutive offsets differ by exactly one calendar day (parsed at UTC
  // midnight, which makes this independent of the runtime's local zone).
  const tz = 'UTC';
  const keys = [-3, -2, -1, 0, 1, 2, 3].map((n) => localDayOffsetKey(n, tz));
  for (const k of keys) assert.match(k, /^\d{4}-\d{2}-\d{2}$/);
  for (let i = 1; i < keys.length; i += 1) {
    const a = Date.parse(`${keys[i - 1]}T00:00:00Z`);
    const b = Date.parse(`${keys[i]}T00:00:00Z`);
    assert.equal(b - a, DAY_MS);
  }

  // A non-finite offset must be a no-op (returns "today").
  assert.equal(localDayOffsetKey(Number.NaN, tz), localTodayKey(tz));

  // The same invariant must hold in a non-UTC zone, including across boundaries
  // whenever the live "today" happens to sit on one.
  for (const zone of ['Asia/Dhaka', 'Asia/Shanghai', 'America/New_York']) {
    const back = Date.parse(`${localDayOffsetKey(-1, zone)}T00:00:00Z`);
    const here = Date.parse(`${localDayOffsetKey(0, zone)}T00:00:00Z`);
    assert.equal(here - back, DAY_MS);
  }
});

// ---------------------------------------------------------------------------
// 3. getExpenseDateKey — stored calendar dates are preserved
// ---------------------------------------------------------------------------

test('4A getExpenseDateKey preserves bare and UTC-midnight stored dates', () => {
  assert.equal(getExpenseDateKey('2025-12-19'), '2025-12-19');
  assert.equal(getExpenseDateKey('2025-12-19T00:00:00.000Z'), '2025-12-19');
  // new Date('YYYY-MM-DD') is UTC midnight — the picked calendar day must not shift
  assert.equal(getExpenseDateKey(new Date('2025-12-19')), '2025-12-19');
  assert.equal(getExpenseDateKey('2026-01-01T00:00:00Z'), '2026-01-01');
});

test('4A getExpenseDateKey localizes full (non-midnight) timestamps', () => {
  const raw = '2025-12-19T15:30:00.000Z';
  assert.equal(getExpenseDateKey(raw), localDayKey(new Date(raw)));
});

test('4A getExpenseDateKey returns "" for empty/invalid values', () => {
  assert.equal(getExpenseDateKey(undefined), '');
  assert.equal(getExpenseDateKey(null), '');
  assert.equal(getExpenseDateKey(''), '');
  assert.equal(getExpenseDateKey('nonsense'), '');
});

// ---------------------------------------------------------------------------
// 4. Summary regressions — the bug this phase fixes
// ---------------------------------------------------------------------------

test('4A regression: "today" for a Dhaka user after local midnight is the local day (not UTC)', () => {
  const now = new Date('2025-12-31T19:30:00Z'); // 2026-01-01 01:30 in Dhaka
  const tz = 'Asia/Dhaka';

  const oldUtcKey = now.toISOString().split('T')[0]; // previous behaviour
  const newLocalKey = localDayKey(now, tz);

  assert.equal(oldUtcKey, '2025-12-31');
  assert.equal(newLocalKey, '2026-01-01');
  assert.notEqual(newLocalKey, oldUtcKey);
});

test('4A regression: "today total" counts the local day only, across the year boundary', () => {
  const now = new Date('2025-12-31T19:30:00Z'); // local 2026-01-01 in Dhaka
  const tz = 'Asia/Dhaka';
  const todayKey = localDayKey(now, tz);

  const expenses = [
    { date: new Date('2026-01-01'), amount: 100 }, // stored UTC midnight (Jan 1)
    { date: new Date('2025-12-31'), amount: 40 }, // stored UTC midnight (Dec 31)
  ];

  const sumForDay = (dayKey) =>
    expenses
      .filter((e) => getExpenseDateKey(e.date) === dayKey)
      .reduce((s, e) => s + (Number(e.amount) || 0), 0);

  // New (local) behaviour: only the Jan-1 expense is "today".
  assert.equal(sumForDay(todayKey), 100);
  // Old (UTC) behaviour would have mis-bucketed "today" onto Dec 31.
  assert.equal(sumForDay(now.toISOString().split('T')[0]), 40);
});

test('4A regression: reports month-key filter uses the local month', () => {
  const now = new Date('2025-12-31T19:30:00Z'); // local 2026-01-01 in Dhaka
  const tz = 'Asia/Dhaka';
  const localMonth = localDayKey(now, tz).slice(0, 7);
  const utcMonth = now.toISOString().slice(0, 7);

  assert.equal(localMonth, '2026-01');
  assert.equal(utcMonth, '2025-12');

  const expenses = [{ date: new Date('2026-01-01'), amount: 7 }];
  const curSpend = expenses
    .filter((e) => getExpenseDateKey(e.date).slice(0, 7) === localMonth)
    .reduce((s, e) => s + e.amount, 0);
  assert.equal(curSpend, 7);
});

test('4A regression: daily grouping keys are stable for stored UTC-midnight dates', () => {
  // The stored day must be identical regardless of the viewer's timezone.
  const stored = new Date('2026-02-28');
  for (const tz of ['UTC', 'Asia/Dhaka', 'Asia/Shanghai', 'America/New_York']) {
    assert.equal(getExpenseDateKey(stored), '2026-02-28');
  }
});
