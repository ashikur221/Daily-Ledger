/**
 * Phase 2.1 Batch 2 — DOM verification of the recovery UI surfaces.
 *
 * Renders the REAL `NeedsAttentionBanner` and `ParkedWritesPanel` components
 * under the built-in `node --test` runner using a lightweight jsdom environment
 * (see ./harness/domEnv.mjs). Only the side-effect boundaries — the auth and
 * toast contexts plus the sync/recovery services — are replaced with in-process
 * doubles; the component logic under test is the production code.
 *
 * Coverage:
 *   NeedsAttentionBanner — hidden when there is no user / nothing to retry,
 *     the count copy (singular + plural), an eligible retry that re-arms and
 *     flushes, the "nothing to retry" branch, a partially-failed retry, and a
 *     safe failure where the write stays queued.
 *   ParkedWritesPanel — the idle/empty state, the loading and error states, and
 *     the modal actions: a safe refused snapshot acknowledged through the
 *     service, a blocked write that cannot be resolved, an unsafe write whose
 *     button is disabled, and a failed resolve that never discards the record.
 */
// MUST be first: installs the DOM globals + module hooks before React loads.
import './harness/domEnv.mjs';

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';

const { window } = globalThis;

const { default: NeedsAttentionBanner } = await import('../src/components/NeedsAttentionBanner.jsx');
const { default: ParkedWritesPanel } = await import('../src/components/ParkedWritesPanel.jsx');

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
// renders, and `ParkedWritesPanel.load` is memoised on `user` — returning a fresh
// object each call would make that callback unstable and loop forever.
const ACTIVE_USER = Object.freeze({ _id: 'u1' });

const baseDoubles = () => ({
  useAuth: () => ({ user: ACTIVE_USER }),
  useToast: () => toastDouble(),
  syncService: {
    getNeedsAttentionCount: async () => 0,
    retryNeedsAttention: async () => ({ reset: 0 }),
    flushSyncQueue: async () => ({ synced: 0 }),
  },
  recoveryService: {
    listParkedWrites: async () => ({ items: [] }),
    resolveParkedWrite: async () => ({ resolved: false }),
  },
});

// Configure (and reset) the module-level doubles, merging nested services.
const setupDoubles = (overrides = {}) => {
  toasts.length = 0;
  const base = baseDoubles();
  globalThis.__DL_DOM__ = {
    ...base,
    ...overrides,
    syncService: { ...base.syncService, ...(overrides.syncService || {}) },
    recoveryService: { ...base.recoveryService, ...(overrides.recoveryService || {}) },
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

const buttonsIn = (container) => [...container.querySelectorAll('button')];
const buttonByText = (container, re) => buttonsIn(container).find((b) => re.test(b.textContent || ''));

after(async () => {
  for (const { root, container } of mounted) {
    try {
      await act(async () => root.unmount());
    } catch {}
    container.remove();
  }
});

// ===========================================================================
// NeedsAttentionBanner
// ===========================================================================

test('NeedsAttentionBanner: renders nothing without a user', async () => {
  setupDoubles({ useAuth: () => ({ user: null }), syncService: { getNeedsAttentionCount: async () => 5 } });
  const container = await render(createElement(NeedsAttentionBanner));
  assert.equal(container.childElementCount, 0, 'no markup when there is no active user');
});

test('NeedsAttentionBanner: renders nothing when nothing needs attention', async () => {
  setupDoubles({ syncService: { getNeedsAttentionCount: async () => 0 } });
  const container = await render(createElement(NeedsAttentionBanner));
  assert.equal(container.childElementCount, 0, 'hidden while the count is zero');
});

test('NeedsAttentionBanner: surfaces the plural count as an alert', async () => {
  setupDoubles({ syncService: { getNeedsAttentionCount: async () => 3 } });
  const container = await render(createElement(NeedsAttentionBanner));

  const alert = container.querySelector('[role="alert"]');
  assert.ok(alert, 'banner is an alert');
  assert.match(
    alert.textContent,
    /3 saved changes could not sync and need your attention\. Nothing was lost/,
  );
  assert.ok(buttonByText(container, /Retry now/), 'offers a retry action');
});

test('NeedsAttentionBanner: singular copy for a single waiting change', async () => {
  setupDoubles({ syncService: { getNeedsAttentionCount: async () => 1 } });
  const container = await render(createElement(NeedsAttentionBanner));
  assert.match(container.textContent, /1 saved change could not sync and needs your attention/);
});

test('NeedsAttentionBanner: Retry now re-arms and flushes, then reports success', async () => {
  let count = 2;
  let flushCalls = 0;
  setupDoubles({
    syncService: {
      getNeedsAttentionCount: async () => count,
      retryNeedsAttention: async () => {
        count = 0;
        return { reset: 2 };
      },
      flushSyncQueue: async () => {
        flushCalls += 1;
        return { synced: 2 };
      },
    },
  });
  const container = await render(createElement(NeedsAttentionBanner));

  await click(buttonByText(container, /Retry now/));

  assert.equal(flushCalls, 1, 'the existing bounded-retry flush is reused');
  assert.deepEqual(toasts.at(-1), ['success', 'Retried and synced 2 saved changes.']);
  assert.equal(container.childElementCount, 0, 'banner clears once nothing is left to retry');
});

test('NeedsAttentionBanner: reports when there is nothing eligible to retry', async () => {
  let flushCalls = 0;
  setupDoubles({
    syncService: {
      getNeedsAttentionCount: async () => 1,
      retryNeedsAttention: async () => ({ reset: 0 }),
      flushSyncQueue: async () => {
        flushCalls += 1;
        return { synced: 0 };
      },
    },
  });
  const container = await render(createElement(NeedsAttentionBanner));

  await click(buttonByText(container, /Retry now/));

  assert.equal(flushCalls, 0, 'no flush when no row is eligible to re-arm');
  assert.deepEqual(toasts.at(-1), ['info', 'No saved changes are waiting for a retry right now.']);
  assert.ok(container.querySelector('[role="alert"]'), 'banner stays visible');
});

test('NeedsAttentionBanner: a partially-failed retry warns and keeps the writes queued', async () => {
  setupDoubles({
    syncService: {
      getNeedsAttentionCount: async () => 3,
      retryNeedsAttention: async () => ({ reset: 3 }),
      flushSyncQueue: async () => ({ synced: 0 }),
    },
  });
  const container = await render(createElement(NeedsAttentionBanner));

  await click(buttonByText(container, /Retry now/));

  assert.equal(toasts.at(-1)[0], 'warning');
  assert.match(toasts.at(-1)[1], /3 saved changes still need attention\. Nothing was discarded/);
  assert.match(container.textContent, /3 saved changes could not sync/, 'count is preserved');
});

test('NeedsAttentionBanner: a failed retry reports a safe failure and loses nothing', async () => {
  setupDoubles({
    syncService: {
      getNeedsAttentionCount: async () => 2,
      retryNeedsAttention: async () => ({ reset: 2 }),
      flushSyncQueue: async () => {
        throw new Error('network down');
      },
    },
  });
  const container = await render(createElement(NeedsAttentionBanner));

  await click(buttonByText(container, /Retry now/));

  assert.deepEqual(toasts.at(-1), [
    'error',
    'Could not retry the waiting changes. They remain queued and recoverable on this device.',
  ]);
  assert.match(
    container.textContent,
    /2 saved changes could not sync/,
    'the waiting writes are still surfaced — nothing was discarded',
  );
  assert.ok(
    buttonByText(container, /Retry now/),
    'the retry action is available again after a failed attempt',
  );
});

// ===========================================================================
// ParkedWritesPanel
// ===========================================================================

const safeSnapshot = {
  id: 'snap-1',
  kind: 'refused_balance_snapshot',
  reason: 'BALANCE_NOT_CLIENT_AUTHORITATIVE',
  localId: 'local-balance-1',
  receivedAt: '2026-01-02T03:04:05.000Z',
  clientValue: { balance: 1234 },
  serverBalanceMode: 'ledger_derived',
  serverRevision: 7,
  explanation: 'The server balance is authoritative; the client snapshot was not applied.',
  resolution: { safe: true, action: 'acknowledge' },
};

const blockedTransaction = {
  id: 'txn-1',
  kind: 'parked_transaction',
  reason: 'PENDING_LEDGER_REVIEW',
  localId: 'local-txn-1',
  receivedAt: '2026-01-03T00:00:00.000Z',
  type: 'expense',
  amount: 250,
  account: 'Cash',
  serverRevision: 4,
  resolution: { blocked: true },
};

test('ParkedWritesPanel: shows the idle/empty state with review disabled', async () => {
  setupDoubles({ recoveryService: { listParkedWrites: async () => ({ items: [] }) } });
  const container = await render(createElement(ParkedWritesPanel));

  assert.match(container.textContent, /Sync Recovery/);
  assert.match(container.textContent, /No parked writes — everything on the server is reconciled\./);

  const review = buttonByText(container, /Review/);
  assert.ok(review, 'review button present');
  assert.equal(review.disabled, true, 'review is disabled when there is nothing to review');
  assert.equal(container.querySelector('[role="dialog"]'), null, 'no modal is opened automatically');
});

test('ParkedWritesPanel: shows a loading state while fetching', async () => {
  let resolveList;
  setupDoubles({
    recoveryService: {
      listParkedWrites: () => new Promise((resolve) => {
        resolveList = resolve;
      }),
    },
  });
  const container = await render(createElement(ParkedWritesPanel));

  assert.match(container.textContent, /Checking…/, 'loading copy is shown');
  const review = buttonByText(container, /Checking…/);
  assert.equal(review.disabled, true, 'review cannot be clicked while loading');

  await act(async () => {
    resolveList({ items: [] });
  });
  assert.match(container.textContent, /Review/, 'button label returns to Review after loading');
});

test('ParkedWritesPanel: surfaces a load failure as an alert', async () => {
  setupDoubles({
    recoveryService: {
      listParkedWrites: async () => {
        const err = new Error('fallback');
        err.response = { data: { message: 'Parked writes are unavailable' } };
        throw err;
      },
    },
  });
  const container = await render(createElement(ParkedWritesPanel));

  const alert = container.querySelector('[role="alert"]');
  assert.ok(alert, 'error is announced');
  assert.match(alert.textContent, /Parked writes are unavailable/, 'server message is preferred');
});

test('ParkedWritesPanel: acknowledges a safe refused snapshot and reloads', async () => {
  let resolved = false;
  let listCalls = 0;
  let resolveArgs = null;
  setupDoubles({
    recoveryService: {
      listParkedWrites: async () => {
        listCalls += 1;
        return { items: resolved ? [] : [safeSnapshot] };
      },
      resolveParkedWrite: async (args) => {
        resolveArgs = args;
        resolved = true;
        return { resolved: true };
      },
    },
  });
  const container = await render(createElement(ParkedWritesPanel));

  assert.match(container.textContent, /1 to review/, 'the count badge is shown');
  await click(buttonByText(container, /Review/));

  const dialog = container.querySelector('[role="dialog"]');
  assert.ok(dialog, 'the review modal opens');
  assert.match(container.textContent, /Refused balance snapshot/);
  assert.match(container.textContent, /Balance is server-authoritative \(v2\)/);
  assert.match(container.textContent, /৳1,234 \(not applied\)/, 'refused balance is disclosed');

  const ack = buttonByText(container, /Acknowledge & close/);
  assert.equal(ack.disabled, false, 'a safe snapshot can be acknowledged');

  await click(ack);

  assert.deepEqual(resolveArgs, {
    kind: 'refused_balance_snapshot',
    id: 'snap-1',
    action: 'acknowledge',
  });
  assert.deepEqual(toasts.at(-1), ['success', 'Refused balance snapshot acknowledged and closed.']);
  assert.ok(listCalls >= 2, 'the panel reloads after a successful resolve');
  assert.match(container.textContent, /Nothing to review\./, 'the resolved item is gone');
});

test('ParkedWritesPanel: a blocked write cannot be resolved and is preserved', async () => {
  let resolveCalls = 0;
  setupDoubles({
    recoveryService: {
      listParkedWrites: async () => ({ items: [blockedTransaction] }),
      resolveParkedWrite: async () => {
        resolveCalls += 1;
        return { resolved: false };
      },
    },
  });
  const container = await render(createElement(ParkedWritesPanel));
  await click(buttonByText(container, /Review/));

  assert.match(container.textContent, /Parked transaction/);
  assert.match(container.textContent, /Blocked — policy decision required/);

  const blockedBtn = buttonByText(container, /Cannot resolve here/);
  assert.ok(blockedBtn, 'blocked action is shown');
  assert.equal(blockedBtn.disabled, true, 'the blocked action is disabled');

  await click(blockedBtn);
  assert.equal(resolveCalls, 0, 'a blocked write is never sent to the resolve endpoint');
});

test('ParkedWritesPanel: an unsafe write keeps its acknowledge action disabled', async () => {
  setupDoubles({
    recoveryService: {
      listParkedWrites: async () => ({
        items: [{ ...safeSnapshot, resolution: {} }],
      }),
    },
  });
  const container = await render(createElement(ParkedWritesPanel));
  await click(buttonByText(container, /Review/));

  const ack = buttonByText(container, /Acknowledge & close/);
  assert.ok(ack, 'the action is rendered');
  assert.equal(ack.disabled, true, 'but it is disabled unless the server marks the write safe');
});

test('ParkedWritesPanel: a failed resolve reports an error and keeps the record', async () => {
  setupDoubles({
    recoveryService: {
      listParkedWrites: async () => ({ items: [safeSnapshot] }),
      resolveParkedWrite: async () => {
        const err = new Error('nope');
        err.response = { data: { message: 'Resolve rejected by the server' } };
        throw err;
      },
    },
  });
  const container = await render(createElement(ParkedWritesPanel));
  await click(buttonByText(container, /Review/));
  await click(buttonByText(container, /Acknowledge & close/));

  assert.deepEqual(toasts.at(-1), ['error', 'Resolve rejected by the server']);
  assert.match(container.textContent, /1 to review/, 'the record is still listed — nothing was discarded');
});
