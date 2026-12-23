import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PAGES = path.resolve(__dirname, '../src/pages');

/**
 * Roadmap Phase 5A — duplicate transaction prevention (UI layer).
 *
 * Reuses the server-side idempotency protection (unique
 * `{ userId, idempotencyKey }` and the `localId`-keyed create de-dup); this
 * suite only pins the *client* guard that stops a repeated click / Enter key
 * from firing a second save while the first is still in flight.
 *
 * The financial entry forms previously submitted with no in-flight guard, so a
 * fast double-click queued (and, when online, posted) the same transaction
 * twice. Each handler must now (a) early-return while a submit is in flight,
 * (b) set the guard only after validation passes, and (c) always clear it in a
 * `finally`; each submit button must disable and relabel while busy.
 *
 * These are source-contract assertions in the established style of
 * batch2b1Isolation.test.js / batch3bRestoreContract.test.js: the page-level
 * components cannot be rendered in the lightweight jsdom harness (they pull in
 * Dexie, the account service and the network client), so the wiring is pinned
 * against the real source.
 */

const read = (file) => fs.readFileSync(path.join(PAGES, file), 'utf8');

/** Slice a single `const NAME = async (e) => { ... };` handler out of a source. */
function handlerBody(src, name) {
  const start = src.indexOf(`const ${name} = async (e) => {`);
  assert.ok(start >= 0, `${name} handler must exist`);
  const end = src.indexOf('\n  };', start);
  assert.ok(end > start, `${name} handler must close at top level`);
  return src.slice(start, end);
}

/**
 * Assert one form is protected: guard state, early return, set-after-validate,
 * `finally` reset, and a disabled + relabelled submit button.
 */
function assertGuarded(src, { name, flag, label }) {
  const body = handlerBody(src, name);

  // (a) early return while a submit is already in flight.
  assert.match(body, new RegExp(`if \\(${flag}\\) return;`), `${name} must early-return on ${flag}`);

  // (b) the guard is enabled…
  const setTrue = body.indexOf(`set${flag[0].toUpperCase()}${flag.slice(1)}(true)`);
  assert.ok(setTrue >= 0, `${name} must set ${flag} to true`);

  // (c) …only after the synchronous validation has passed, so an invalid form
  //     can never leave the button permanently disabled.
  const firstReturn = body.indexOf('return;');
  assert.ok(
    setTrue > firstReturn,
    `${name} must set ${flag} after the validation returns (validation stays enabled)`
  );

  // (d) the guard is always cleared, even when a write throws.
  assert.match(
    body,
    new RegExp(`} finally {\\s*set${flag[0].toUpperCase()}${flag.slice(1)}\\(false\\);`),
    `${name} must clear ${flag} in a finally block`
  );

  // (e) the submit button reflects the busy state.
  assert.match(src, new RegExp(`disabled=\\{${flag}\\}`), `${name} submit button must be disabled on ${flag}`);
  assert.match(src, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${name} submit button must relabel while busy`);
}

// ---------------------------------------------------------------------------
// Ledger page (add / edit expense)
// ---------------------------------------------------------------------------

test('LedgerPage: expense modal cannot be double-submitted', () => {
  const src = read('LedgerPage.jsx');
  assert.match(src, /const \[isSubmitting, setIsSubmitting\] = useState\(false\);/);
  assertGuarded(src, {
    name: 'handleSaveModal',
    flag: 'isSubmitting',
    label: "{isSubmitting ? 'Saving...' : editTx ? 'Save Changes' : 'Add Expense'}",
  });
});

// ---------------------------------------------------------------------------
// Transactions page (add / edit expense)
// ---------------------------------------------------------------------------

test('TransactionsPage: expense modal cannot be double-submitted', () => {
  const src = read('TransactionsPage.jsx');
  assert.match(src, /const \[isSubmitting, setIsSubmitting\] = useState\(false\);/);
  assertGuarded(src, {
    name: 'handleSaveModal',
    flag: 'isSubmitting',
    label: "{isSubmitting ? 'Saving...' : editTx ? 'Save Changes' : 'Add Expense'}",
  });
});

// ---------------------------------------------------------------------------
// Tools page (debt record + repayment)
// ---------------------------------------------------------------------------

test('ToolsPage: debt record modal cannot be double-submitted', () => {
  const src = read('ToolsPage.jsx');
  assert.match(src, /const \[isSavingDebt, setIsSavingDebt\] = useState\(false\);/);
  assertGuarded(src, {
    name: 'handleSaveDebt',
    flag: 'isSavingDebt',
    label: "{isSavingDebt ? 'Saving...' : editingDebt ? 'Save Changes' : '+ Add Record'}",
  });
});

test('ToolsPage: repayment modal cannot be double-submitted', () => {
  const src = read('ToolsPage.jsx');
  assert.match(src, /const \[isSavingRepayment, setIsSavingRepayment\] = useState\(false\);/);
  assertGuarded(src, {
    name: 'handleSaveRepayment',
    flag: 'isSavingRepayment',
    label: "{isSavingRepayment ? 'Saving...' : 'Record Repayment'}",
  });
});

// ---------------------------------------------------------------------------
// Accounts page (inter-account transfer)
// ---------------------------------------------------------------------------

test('AccountsPage: inter-account transfer cannot be double-submitted', () => {
  const src = read('AccountsPage.jsx');
  assert.match(src, /const \[isTransferring, setIsTransferring\] = useState\(false\);/);
  assertGuarded(src, {
    name: 'handleExecuteTransfer',
    flag: 'isTransferring',
    label: "{isTransferring ? 'Processing...' : '⇄ Complete Transfer'}",
  });
});

// ---------------------------------------------------------------------------
// Pre-existing guards must not regress
// ---------------------------------------------------------------------------

test('DashboardPage / DepositsPage / AccountsPage keep their existing submit guards', () => {
  const dashboard = read('DashboardPage.jsx');
  assert.match(dashboard, /setIsSubmitting\(true\)/);
  assert.match(dashboard, /disabled=\{isSubmitting\}/);
  assert.match(dashboard, /finally \{\s*setIsSubmitting\(false\);/);

  const deposits = read('DepositsPage.jsx');
  assert.match(deposits, /setIsSubmitting\(true\)/);
  assert.match(deposits, /disabled=\{isSubmitting\}/);

  const accounts = read('AccountsPage.jsx');
  assert.match(accounts, /if \(isSavingAccount\) return;/);
  assert.match(accounts, /disabled=\{isSavingAccount \|\| isUploadingDoc\}/);
});
