import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '../src');

/**
 * Roadmap Phase 5D — Dashboard Daily Transaction List.
 *
 * The confirmed gap: `dayEntries`, `dayTotal`, `handleStartEdit`, and
 * `handleDeleteEntry` were all computed/defined in DashboardPage but never
 * rendered. The daily transaction list section was entirely absent from JSX.
 *
 * The fix wires the existing state and handlers into a rendered section using
 * the shared `TransactionRow` component (same pattern as LedgerPage). No new
 * state, no new logic, no page redesign.
 *
 * These are source-contract assertions in the established style of
 * batch5cReportsRouting.test.js.
 */

const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');

test('DashboardPage imports TransactionRow and formatDateGroupHeading', () => {
  const src = read('pages/DashboardPage.jsx');
  assert.match(
    src,
    /import TransactionRow.*formatDateGroupHeading.*from.*TransactionRow/,
    'must import TransactionRow and formatDateGroupHeading from components/TransactionRow'
  );
});

test('DashboardPage renders a daily list section in JSX (id=dash-daily-list)', () => {
  const src = read('pages/DashboardPage.jsx');
  assert.ok(
    src.includes('id="dash-daily-list"'),
    'JSX must include id="dash-daily-list" container for the entry list'
  );
});

test('DashboardPage maps dayEntries through TransactionRow with onEdit and onDelete', () => {
  const src = read('pages/DashboardPage.jsx');
  assert.match(src, /dayEntries\.map\(/, 'dayEntries must be mapped in JSX');
  assert.match(
    src,
    /<TransactionRow\b/,
    'must render <TransactionRow> for each entry'
  );
  assert.match(src, /onEdit=\{handleStartEdit\}/, 'onEdit must be wired to handleStartEdit');
  assert.match(src, /onDelete=\{handleDeleteEntry\}/, 'onDelete must be wired to handleDeleteEntry');
});

test('DashboardPage renders an empty-state prompt when there are no entries (id=dash-no-entries)', () => {
  const src = read('pages/DashboardPage.jsx');
  assert.ok(
    src.includes('id="dash-no-entries"'),
    'JSX must include id="dash-no-entries" empty-state element'
  );
});

test('DashboardPage shows the daily total alongside the date heading', () => {
  const src = read('pages/DashboardPage.jsx');
  assert.match(
    src,
    /fmt\(dayTotal\)/,
    'daily total must be formatted with fmt(dayTotal) in the section header'
  );
  assert.match(
    src,
    /formatDateGroupHeading\(selectedDate\)/,
    'section heading must use formatDateGroupHeading(selectedDate)'
  );
});

test('handleStartEdit and handleDeleteEntry are referenced in JSX (not dead code)', () => {
  const src = read('pages/DashboardPage.jsx');
  // Verify they appear in JSX prop positions (at least once after their definitions)
  const editIdx = src.indexOf('onEdit={handleStartEdit}');
  const deleteIdx = src.indexOf('onDelete={handleDeleteEntry}');
  assert.ok(editIdx > 0, 'handleStartEdit must be used as an onEdit prop in JSX');
  assert.ok(deleteIdx > 0, 'handleDeleteEntry must be used as an onDelete prop in JSX');
});
