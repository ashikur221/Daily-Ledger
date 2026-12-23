/**
 * Phase 5D — DOM regression tests for `SyncConflictBanner`.
 *
 * Renders the REAL component under `node --test` with the lightweight jsdom
 * harness (see ./harness/domEnv.mjs). Only the side-effect boundaries — the
 * auth/toast/confirm contexts and the sync service — are replaced with
 * in-process doubles; the component logic under test is production code.
 *
 * Coverage: the hidden states (no user / no conflicts / load failure), the
 * singular and plural count copy, opening and closing the review modal, the
 * per-entity summaries (transaction and account, plus a missing server copy),
 * the restore flow (confirm accepted, confirm cancelled, refused restore,
 * thrown restore, and restore disabled when there is no local record), the
 * dismiss ("keep server version") flow (success and failure), the in-flight
 * busy state, and the window-event driven reload.
 */
// MUST be first: installs the DOM globals + module hooks before React loads.
import './harness/domEnv.mjs';

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';

const { window } = globalThis;

const { default: SyncConflictBanner } = await import('../src/components/SyncConflictBanner.jsx');

// ---------------------------------------------------------------------------
// Doubles + render helpers
// ---------------------------------------------------------------------------

const toasts = [];
const toastDouble = () => ({
  success: (m) => toasts.push(['success', m]),
  error: (m) => toasts.push(['error', m]),
  info: (m) => toasts.push(['info', m]),
  warning: (m) => toasts.push(['warning', m]),
  remove() {},
});

// A stable identity: the real `useAuth` returns the same context value across
// renders; a fresh object each call would re-run the event-subscription effect.
const ACTIVE_USER = Object.freeze({ _id: 'u1' });

const txConflict = () => ({
  id: 'c1',
  userId: 'u1',
  entity: 'transactions',
  localId: 'local-tx-1',
  code: 'REVISION_CONFLICT',
  createdAt: '2026-02-01T10:00:00.000Z',
  localRecord: { type: 'expense', amount: 250, note: 'Lunch', account: 'Cash' },
  serverRecord: { type: 'expense', amount: 300, note: 'Lunch', account: 'Cash' },
});

const acctConflict = () => ({
  id: 'c2',
  userId: 'u1',
  entity: 'accounts',
  localId: 'local-acc-1',
  code: 'REVISION_CONFLICT',
  createdAt: '2026-02-02T08:30:00.000Z',
  localRecord: { name: 'bKash', type: 'mobile', balance: 1234 },
  serverRecord: null,
});

const setupDoubles = (overrides = {}) => {
  toasts.length = 0;
  const base = {
    useAuth: () => ({ user: ACTIVE_USER }),
    useToast: () => toastDouble(),
    useConfirm: () => ({ confirm: (...a) => globalThis.__DL_DOM__.confirm(...a) }),
    confirm: async () => true,
    syncService: {
      getUnresolvedConflicts: async () => [],
      restoreConflict: async () => ({ restored: false }),
      dismissConflict: async () => ({ dismissed: false }),
    },
  };
  globalThis.__DL_DOM__ = {
    ...base,
    ...overrides,
    syncService: { ...base.syncService, ...(overrides.syncService || {}) },
  };
  return globalThis.__DL_DOM__;
};

const mounted = [];

const render = async (element) => {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => {
    root.render(element);
  });
  // Flush the async `load()` triggered by the mount effect.
  await act(async () => {});
  return container;
};

const click = async (el) => {
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
};

const flush = async () => {
  await act(async () => {});
};

const buttonsIn = (container) => [...container.querySelectorAll('button')];
const buttonByText = (container, re) => buttonsIn(container).find((b) => re.test(b.textContent || ''));

const openReview = async (container) => {
  await click(buttonByText(container, /Review/));
  return container.querySelector('[role="dialog"]');
};

after(async () => {
  for (const { root, container } of mounted) {
    try {
      await act(async () => root.unmount());
    } catch {}
    container.remove();
  }
});

// ===========================================================================
// Hidden states
// ===========================================================================

test('SyncConflictBanner: renders nothing without an active user', async () => {
  let calls = 0;
  setupDoubles({
    useAuth: () => ({ user: null }),
    syncService: {
      getUnresolvedConflicts: async () => {
        calls += 1;
        return [txConflict()];
      },
    },
  });
  const container = await render(createElement(SyncConflictBanner));
  assert.equal(container.childElementCount, 0, 'no markup when there is no active user');
  assert.equal(calls, 0, 'conflicts are never read without an active user');
});

test('SyncConflictBanner: renders nothing when there are no conflicts', async () => {
  setupDoubles({ syncService: { getUnresolvedConflicts: async () => [] } });
  const container = await render(createElement(SyncConflictBanner));
  assert.equal(container.childElementCount, 0, 'hidden while there is nothing to review');
});

test('SyncConflictBanner: a failed conflict read fails safe (hidden, no crash)', async () => {
  setupDoubles({
    syncService: {
      getUnresolvedConflicts: async () => {
        throw new Error('indexeddb unavailable');
      },
    },
  });
  const container = await render(createElement(SyncConflictBanner));
  assert.equal(container.childElementCount, 0, 'a read failure shows nothing rather than throwing');
});

// ===========================================================================
// Count copy + Review affordance
// ===========================================================================

test('SyncConflictBanner: singular copy for a single conflict', async () => {
  setupDoubles({ syncService: { getUnresolvedConflicts: async () => [txConflict()] } });
  const container = await render(createElement(SyncConflictBanner));

  const alert = container.querySelector('[role="alert"]');
  assert.ok(alert, 'the banner is an alert');
  assert.match(
    alert.textContent,
    /1 sync conflict need your attention\. Your saved version was kept\./,
  );
  assert.ok(buttonByText(container, /Review/), 'offers a review action');
  assert.equal(container.querySelector('[role="dialog"]'), null, 'the modal is closed until Review is clicked');
});

test('SyncConflictBanner: plural copy for multiple conflicts', async () => {
  setupDoubles({
    syncService: {
      getUnresolvedConflicts: async () => [
        txConflict(),
        acctConflict(),
        { ...txConflict(), id: 'c3' },
      ],
    },
  });
  const container = await render(createElement(SyncConflictBanner));
  assert.match(container.textContent, /3 sync conflicts need your attention/);
});

// ===========================================================================
// Review modal — open, close, summaries
// ===========================================================================

test('SyncConflictBanner: Review opens the modal and it closes via ✕, the overlay, but not an inner click', async () => {
  setupDoubles({ syncService: { getUnresolvedConflicts: async () => [txConflict()] } });
  const container = await render(createElement(SyncConflictBanner));

  let dialog = await openReview(container);
  assert.ok(dialog, 'the review modal opens');
  assert.equal(dialog.getAttribute('aria-label'), 'Sync conflicts');

  // Inner click must not close the modal (the overlay handler is stopped).
  await click(dialog);
  assert.ok(container.querySelector('[role="dialog"]'), 'clicking inside keeps the modal open');

  // ✕ button.
  await click(container.querySelector('.modal-close-btn'));
  assert.equal(container.querySelector('[role="dialog"]'), null, 'the close button dismisses the modal');

  // Overlay click.
  dialog = await openReview(container);
  assert.ok(dialog, 'the modal reopens');
  await click(container.querySelector('.modal-overlay'));
  assert.equal(container.querySelector('[role="dialog"]'), null, 'clicking the overlay dismisses the modal');
});

test('SyncConflictBanner: shows the transaction summary for both versions', async () => {
  setupDoubles({ syncService: { getUnresolvedConflicts: async () => [txConflict()] } });
  const container = await render(createElement(SyncConflictBanner));
  const dialog = await openReview(container);

  assert.match(dialog.textContent, /transactions · REVISION_CONFLICT/);
  assert.match(dialog.textContent, /Your version: expense · ৳250 · Lunch · @ Cash/);
  assert.match(dialog.textContent, /Server version: expense · ৳300 · Lunch · @ Cash/);
});

test('SyncConflictBanner: shows the account summary and marks a missing server copy unavailable', async () => {
  setupDoubles({ syncService: { getUnresolvedConflicts: async () => [acctConflict()] } });
  const container = await render(createElement(SyncConflictBanner));
  const dialog = await openReview(container);

  assert.match(dialog.textContent, /accounts · REVISION_CONFLICT/);
  assert.match(dialog.textContent, /Your version: bKash · mobile · ৳1,234/);
  assert.match(dialog.textContent, /Server version: unavailable/);
});

// ===========================================================================
// Restore flow
// ===========================================================================

test('SyncConflictBanner: restoring confirms first, then restores and reloads', async () => {
  let confirmArgs = null;
  let restoredId = null;
  let listCalls = 0;
  setupDoubles({
    confirm: async (args) => {
      confirmArgs = args;
      return true;
    },
    syncService: {
      getUnresolvedConflicts: async () => {
        listCalls += 1;
        return listCalls === 1 ? [acctConflict()] : [];
      },
      restoreConflict: async (id) => {
        restoredId = id;
        return { restored: true };
      },
    },
  });
  const container = await render(createElement(SyncConflictBanner));
  await openReview(container);

  await click(buttonByText(container, /Restore my version/));

  assert.equal(confirmArgs.title, 'Restore your version?');
  assert.equal(confirmArgs.confirmText, 'Restore my version');
  assert.match(confirmArgs.message, /reported as a new conflict/);
  assert.equal(restoredId, 'c2', 'the restored conflict id is forwarded');
  assert.deepEqual(toasts.at(-1), ['success', 'Your version was restored and queued for sync.']);
  assert.ok(listCalls >= 2, 'the banner reloads after a successful restore');
  assert.equal(container.childElementCount, 0, 'the banner clears once nothing is left');
});

test('SyncConflictBanner: cancelling the confirm never restores anything', async () => {
  let restoreCalls = 0;
  setupDoubles({
    confirm: async () => false,
    syncService: {
      getUnresolvedConflicts: async () => [txConflict()],
      restoreConflict: async () => {
        restoreCalls += 1;
        return { restored: true };
      },
    },
  });
  const container = await render(createElement(SyncConflictBanner));
  await openReview(container);

  await click(buttonByText(container, /Restore my version/));

  assert.equal(restoreCalls, 0, 'a cancelled confirm must not restore');
  assert.equal(toasts.length, 0, 'no toast is raised when the user cancels');
  assert.match(container.textContent, /1 sync conflict/, 'the conflict is still listed');
});

test('SyncConflictBanner: a refused restore reports an error and keeps the conflict', async () => {
  setupDoubles({
    syncService: {
      getUnresolvedConflicts: async () => [txConflict()],
      restoreConflict: async () => ({ restored: false }),
    },
  });
  const container = await render(createElement(SyncConflictBanner));
  await openReview(container);

  await click(buttonByText(container, /Restore my version/));

  assert.deepEqual(toasts.at(-1), ['error', 'Could not restore this conflict.']);
  assert.match(container.textContent, /1 sync conflict/, 'the conflict stays recoverable');
});

test('SyncConflictBanner: a throwing restore reports an error and keeps the conflict', async () => {
  setupDoubles({
    syncService: {
      getUnresolvedConflicts: async () => [txConflict()],
      restoreConflict: async () => {
        throw new Error('network down');
      },
    },
  });
  const container = await render(createElement(SyncConflictBanner));
  await openReview(container);

  await click(buttonByText(container, /Restore my version/));

  assert.deepEqual(toasts.at(-1), ['error', 'Could not restore this conflict.']);
  assert.match(container.textContent, /1 sync conflict/, 'nothing is discarded on failure');
});

test('SyncConflictBanner: restore is disabled when there is no local record', async () => {
  setupDoubles({
    syncService: { getUnresolvedConflicts: async () => [{ ...txConflict(), localRecord: null }] },
  });
  const container = await render(createElement(SyncConflictBanner));
  const dialog = await openReview(container);

  const restore = buttonByText(container, /Restore my version/);
  const dismiss = buttonByText(container, /Keep server version/);
  assert.equal(restore.disabled, true, 'a lost local version cannot be restored');
  assert.equal(dismiss.disabled, false, 'keeping the server version is still available');
  assert.match(dialog.textContent, /Your version: —/, 'the missing local version is shown as a dash');
});

// ===========================================================================
// Dismiss ("keep server version") flow
// ===========================================================================

test('SyncConflictBanner: keeping the server version dismisses and reloads', async () => {
  let dismissedId = null;
  let listCalls = 0;
  setupDoubles({
    syncService: {
      getUnresolvedConflicts: async () => {
        listCalls += 1;
        return listCalls === 1 ? [txConflict()] : [];
      },
      dismissConflict: async (id) => {
        dismissedId = id;
        return { dismissed: true };
      },
    },
  });
  const container = await render(createElement(SyncConflictBanner));
  await openReview(container);

  await click(buttonByText(container, /Keep server version/));

  assert.equal(dismissedId, 'c1', 'the dismissed conflict id is forwarded');
  assert.ok(listCalls >= 2, 'the banner reloads after a dismiss');
  assert.equal(container.childElementCount, 0, 'the banner clears once nothing is left');
});

test('SyncConflictBanner: a failing dismiss reports an error and keeps the conflict', async () => {
  setupDoubles({
    syncService: {
      getUnresolvedConflicts: async () => [txConflict()],
      dismissConflict: async () => {
        throw new Error('offline');
      },
    },
  });
  const container = await render(createElement(SyncConflictBanner));
  await openReview(container);

  await click(buttonByText(container, /Keep server version/));

  assert.deepEqual(toasts.at(-1), ['error', 'Could not dismiss this conflict.']);
  assert.match(container.textContent, /1 sync conflict/, 'the conflict is preserved on failure');
});

// ===========================================================================
// In-flight state + event-driven reload
// ===========================================================================

test('SyncConflictBanner: both actions are disabled while a dismiss is in flight', async () => {
  let resolveDismiss;
  setupDoubles({
    syncService: {
      getUnresolvedConflicts: async () => [txConflict()],
      dismissConflict: () => new Promise((resolve) => {
        resolveDismiss = resolve;
      }),
    },
  });
  const container = await render(createElement(SyncConflictBanner));
  await openReview(container);

  await click(buttonByText(container, /Keep server version/));

  assert.equal(buttonByText(container, /Keep server version/).disabled, true, 'dismiss is busy');
  assert.equal(buttonByText(container, /Restore my version/).disabled, true, 'restore is busy too');

  await act(async () => {
    resolveDismiss({ dismissed: true });
  });

  const dismiss = buttonByText(container, /Keep server version/);
  assert.ok(dismiss, 'the row is still present after the resolve');
  assert.equal(dismiss.disabled, false, 'the busy state is cleared once the call settles');
});

test('SyncConflictBanner: reloads when a sync event fires', async () => {
  let calls = 0;
  setupDoubles({
    syncService: {
      getUnresolvedConflicts: async () => {
        calls += 1;
        return calls === 1 ? [txConflict()] : [];
      },
    },
  });
  const container = await render(createElement(SyncConflictBanner));
  assert.match(container.textContent, /1 sync conflict/, 'initially surfaces the conflict');

  await act(async () => {
    window.dispatchEvent(new window.CustomEvent('daily_ledger:conflicts_updated'));
  });
  await flush();

  assert.ok(calls >= 2, 'the event triggers a reload');
  assert.equal(container.childElementCount, 0, 'the banner hides once the conflict is gone');
});
