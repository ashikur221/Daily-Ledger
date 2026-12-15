import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SRC = path.resolve(__dirname, '../src');

const read = (rel) => fs.readFileSync(path.join(CLIENT_SRC, rel), 'utf8');

/**
 * Focused regression tests for the Batch 2B-2 remediation (audit failures C7 & C4).
 *
 * There is no IndexedDB/Dexie runtime harness in this repo, so these assert the
 * security-relevant wiring plus the pure decision logic that is expressed as
 * source patterns. Behaviour that needs Dexie is exercised in the browser only.
 */

// ---------------------------------------------------------------------------
// C7 — no direct, revision-unprotected transaction PUT/DELETE flows remain
// ---------------------------------------------------------------------------

const TRANSACTION_WRITE_PAGES = [
  'pages/DashboardPage.jsx',
  'pages/LedgerPage.jsx',
  'pages/TransactionsPage.jsx',
];

test('C7: Dashboard/Ledger/Transactions no longer direct-write transactions via PUT or DELETE', () => {
  for (const rel of TRANSACTION_WRITE_PAGES) {
    const src = read(rel);
    assert.doesNotMatch(
      src,
      /api\.put\(\s*`?\/transactions/,
      `${rel} must not issue an unprotected PUT /transactions`
    );
    assert.doesNotMatch(
      src,
      /api\.delete\(\s*`?\/transactions/,
      `${rel} must not issue an unprotected DELETE /transactions`
    );
  }
});

test('C7: transaction writes are routed through the revision-protected sync queue', () => {
  for (const rel of TRANSACTION_WRITE_PAGES) {
    const src = read(rel);
    assert.match(src, /await queueSync\('transactions', localId\)/, `${rel} must queue the upsert`);
  }
});

test('C7: updates carry the authoritative baseRevision so the queue sends the right expectedRevision', () => {
  assert.match(read('pages/DashboardPage.jsx'), /baseRevision: editingTx\.baseRevision \?\? editingTx\.revision \?\? null/);
  assert.match(read('pages/LedgerPage.jsx'), /baseRevision: editTx\.baseRevision \?\? editTx\.revision \?\? null/);
  assert.match(read('pages/TransactionsPage.jsx'), /baseRevision: editTx\.baseRevision \?\? editTx\.revision \?\? null/);
});

test('C7: creates stay on the conflict-free immediate POST path (scoped fix keeps create semantics)', () => {
  // Batch 2C Phase 0: the immediate create POST now negotiates protocol v2 and
  // checks `pendingReview`, so a parked write is never de-queued silently.
  assert.match(read('pages/DashboardPage.jsx'), /api\.post\('\/transactions', newTx, \{/);
  assert.match(read('pages/LedgerPage.jsx'), /api\.post\('\/transactions', record, \{/);
  assert.match(read('pages/TransactionsPage.jsx'), /api\.post\('\/transactions', record, \{/);
  for (const rel of TRANSACTION_WRITE_PAGES) {
    assert.match(
      read(rel),
      /api\.post\('\/transactions', \w+, \{[\s\S]{0,80}?'X-Ledger-Protocol-Version': '2'/,
      `${rel} must negotiate protocol v2 on the immediate create POST`
    );
    assert.match(read(rel), /if \(data\?\.pendingReview\) \{/, `${rel} must not de-queue a parked write`);
  }
});

test('C7: the sync-queue push still negotiates protocol v2 and sends expectedRevision', () => {
  const src = read('services/syncService.js');
  assert.match(src, /expectedRevision: record\.baseRevision \?\? record\.revision \?\? null/);
  assert.match(src, /'X-Ledger-Protocol-Version': '2'/);
});

// ---------------------------------------------------------------------------
// C4 — conflicts are user-visible, recoverable, and never silently discarded
// ---------------------------------------------------------------------------

test('C4: syncService exposes user-visible conflict inspection and recovery', () => {
  const src = read('services/syncService.js');
  assert.match(src, /export const getUnresolvedConflicts = async/);
  assert.match(src, /export const restoreConflict = async/);
  assert.match(src, /export const dismissConflict = async/);
});

test('C4: conflict recovery is scoped to the active user (no cross-user access)', () => {
  const src = read('services/syncService.js');
  // Both dismiss and restore must reject rows that are not owned by the active user.
  const guards = src.match(/conflict\.userId !== myUserId/g) || [];
  assert.ok(guards.length >= 2, 'both dismiss and restore must guard on the active user');
  assert.match(src, /db\.syncConflicts\.where\('userId'\)\.equals\(myUserId\)/);
});

test('C4: the rejected local record is persisted before the live record is replaced, and de-queue happens last', () => {
  const src = read('services/syncService.js');
  const persistIdx = src.indexOf('db.syncConflicts.add(conflictRow)');
  const putIdx = src.indexOf('db[entity].put({');
  const dequeueIdx = src.lastIndexOf('localId: conflict.localId })');
  assert.ok(persistIdx !== -1, 'conflict row must be persisted');
  assert.ok(putIdx !== -1, 'server-wins replacement must exist');
  assert.ok(persistIdx < putIdx, 'conflict must be persisted before replacement');
  assert.ok(dequeueIdx > putIdx, 'de-queue must happen after replacement');
});

test('C4: a missing server record is guarded — the local edit is preserved, never overwritten or dropped', () => {
  const src = read('services/syncService.js');
  assert.match(src, /if \(conflict\.serverRecord\) \{/);
  assert.match(src, /local edit preserved for review/);
  // The replacement put must only run inside the serverRecord-present branch.
  assert.match(src, /if \(conflict\.serverRecord\) \{[\s\S]{0,120}?db\[entity\]\.put\(\{/);
});

test('C4: restoring a conflict re-queues the local version rebased on the current server revision', () => {
  const src = read('services/syncService.js');
  assert.match(src, /payload\.baseRevision =[\s\S]{0,120}?conflict\.serverRevision \?\? null/);
  assert.match(src, /await queueSync\(conflict\.entity, conflict\.localId\)/);
});

test('C4: the conflict surface is rendered in the app shell', () => {
  const app = read('App.jsx');
  assert.match(app, /import SyncConflictBanner from '\.\/components\/SyncConflictBanner'/);
  assert.match(app, /<SyncConflictBanner \/>/);
  const banner = read('components/SyncConflictBanner.jsx');
  assert.match(banner, /getUnresolvedConflicts/);
  assert.match(banner, /restoreConflict/);
  assert.match(banner, /dismissConflict/);
});
