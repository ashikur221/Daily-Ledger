import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PAGES = path.resolve(__dirname, '../src/pages');

/**
 * Roadmap Phase 5B — Expense/Ledger navigation & missing CTA.
 *
 * Both expense surfaces already render a full "Add Expense" modal, but neither
 * provided a way to open it in *add* mode: the Expenses page (`/ledger`) had a
 * `handleOpenAddForDate` handler that was never wired to any button (dead code)
 * and the Transaction List (`/transactions`) had no add action at all — its
 * modal could only be reached from a row's edit button. Users could therefore
 * only add an expense from the Dashboard.
 *
 * This suite pins the missing add-entry action on both surfaces: an
 * "Add Expense" button that opens the shared modal in add mode (no editingTx,
 * date defaulted locally). Source-contract assertions are used because the page
 * components cannot be rendered in the lightweight jsdom harness (they pull in
 * Dexie, the account service and the network client) — the established style of
 * batch5aDuplicateSubmitPrevention.test.js.
 */

const read = (file) => fs.readFileSync(path.join(PAGES, file), 'utf8');

/** Slice a single `const NAME = (dateKey) => { ... };` handler out of a source. */
function handlerBody(src, name) {
  const start = src.indexOf(`const ${name} = (dateKey) => {`);
  assert.ok(start >= 0, `${name} handler must exist`);
  const end = src.indexOf('\n  };', start);
  assert.ok(end > start, `${name} handler must close at top level`);
  return src.slice(start, end);
}

/**
 * Assert a page exposes a working "Add Expense" CTA:
 * (a) the handler opens the modal in add mode and defaults the date locally,
 * (b) the page renders a button whose onClick calls it, and
 * (c) the handler is actually *called* (not dead code).
 */
function assertAddCta(src, file) {
  const body = handlerBody(src, 'handleOpenAddForDate');
  assert.match(body, /setEditTx\(null\);/, `${file}: add handler must open the modal in add mode`);
  assert.match(body, /setShowModal\(true\);/, `${file}: add handler must open the modal`);
  assert.match(body, /localTodayKey\(\)/, `${file}: add handler must default the date locally`);

  assert.ok(
    src.includes('onClick={() => handleOpenAddForDate()}'),
    `${file}: must render an Add Expense CTA wired to handleOpenAddForDate`
  );
  assert.ok(src.includes('Add Expense'), `${file}: the CTA must be labelled "Add Expense"`);

  const refs = src.split('handleOpenAddForDate').length - 1;
  assert.ok(refs >= 2, `${file}: handleOpenAddForDate must be defined and used (found ${refs} refs)`);
}

test('LedgerPage (Expenses): Add Expense CTA is removed', () => {
  const src = read('LedgerPage.jsx');
  assert.doesNotMatch(src, /className="balance-action"[^>]*>\s*<Plus[^>]*\/>\s*Add Expense/s);
});

test('TransactionsPage (Transaction List): Add Expense CTA is wired to the modal', () => {
  assertAddCta(read('TransactionsPage.jsx'), 'TransactionsPage.jsx');
});

test('Both expense pages keep edit mode and the add/edit modal copy', () => {
  for (const file of ['LedgerPage.jsx', 'TransactionsPage.jsx']) {
    const src = read(file);
    assert.ok(
      src.includes('onEdit={handleOpenEdit}'),
      `${file}: rows must still open the modal in edit mode`
    );
    assert.ok(
      src.includes("{editTx ? 'Edit Expense' : 'Add Expense'}"),
      `${file}: modal title must reflect add/edit mode`
    );
    assert.ok(
      src.includes("{isSubmitting ? 'Saving...' : editTx ? 'Save Changes' : 'Add Expense'}"),
      `${file}: modal submit must reflect add/edit mode`
    );
  }
});
