import test, { after } from 'node:test';
import assert from 'node:assert/strict';
// Installs fake-indexeddb + browser-global shims and registers the module load
// hooks BEFORE any production module is loaded (static imports evaluate first,
// top-level `await import(...)` below runs afterwards).
import { setHttpHandler, clearHttpHandler } from './harness/setup.mjs';

const { default: Dexie } = await import('dexie');
const { default: db, getScopedRecords } = await import('../src/db/localDb.js');
const {
  flushSyncQueue,
  restoreConflict,
  retryNeedsAttention,
  setActiveUserId,
  getActiveUserId,
} = await import('../src/services/syncService.js');
const { resolvePersistedUserId } = await import('../src/db/userScope.js');
const { saveOfflineVerifier, verifyOfflinePassword } = await import('../src/utils/offlineAuth.js');

const DB_NAME = 'DailyLedgerDB';

/**
 * Runtime (real IndexedDB) coverage for the local Dexie layer.
 *
 * Unlike the sibling `*.test.js` suites — which assert source-level contracts —
 * these tests execute genuine IndexedDB operations through Dexie backed by
 * `fake-indexeddb`, so the v2 -> v3 migration, the scoped-read filters and the
 * queue's durability across a close/reopen are exercised for real.
 */

after(async () => {
  clearHttpHandler();
  setActiveUserId(null);
  try {
    localStorage.clear();
    sessionStorage.clear();
  } catch {}
  await db.delete();
});

// ---------------------------------------------------------------------------
// 1. v2 -> v3 migration: baseRevision backfill + notification ownership
// ---------------------------------------------------------------------------

test('v2 -> v3 upgrade back-fills baseRevision and quarantines ownerless rows (runtime)', async () => {
  // Start from a clean slate, then materialise a genuine *version 2* database
  // so opening the production `db` (whose max version is 3) actually runs the
  // `.upgrade(migrateV2ToV3)` callback.
  await db.delete();

  const legacy = new Dexie(DB_NAME);
  legacy.version(2).stores({
    transactions: 'localId, type, date, account, synced, isDeleted',
    accounts: 'localId, name, type, synced, isDeleted',
    tools: 'localId, toolType, synced, isDeleted',
    syncQueue: '++id, entity, operation, localId, retries, createdAt',
    notifications: 'id, type, isRead, createdAt, dedupeKey, relatedTransactionId',
  });
  await legacy.open();

  await legacy.table('transactions').bulkAdd([
    { localId: 'tx-owned', userId: 'user-a', revision: 3, amount: 10, isDeleted: 0 },
    { localId: 'tx-ownerless', revision: 5, amount: 20, isDeleted: 0 },
    { localId: 'tx-norev', amount: 30, isDeleted: 0 },
  ]);
  await legacy.table('accounts').bulkAdd([{ localId: 'acc-owned', userId: 'user-b', revision: 2 }]);
  await legacy.table('notifications').bulkAdd([
    { id: 'n-legacy', title: 'old alert', isRead: 0 },
    { id: 'n-owned', userId: 'user-b', title: 'owned alert', isRead: 0 },
  ]);
  legacy.close();

  // Opening the production instance migrates the existing v2 database to v3.
  await db.open();
  assert.equal(db.verno, 3, 'the database must be upgraded to v3');

  const txs = await db.table('transactions').toArray();
  const byId = (id) => txs.find((t) => t.localId === id);

  // Owner is preserved; the revision baseline is back-filled from `revision`.
  assert.equal(byId('tx-owned').userId, 'user-a');
  assert.equal(byId('tx-owned').baseRevision, 3);

  // An ownerless row is quarantined (never reassigned) and still back-filled.
  assert.equal(byId('tx-ownerless').userId, '__quarantined__');
  assert.equal(byId('tx-ownerless').baseRevision, 5);

  // No numeric revision -> a null baseline (not an invented value).
  assert.equal(byId('tx-norev').baseRevision, null);
  assert.equal(byId('tx-norev').userId, '__quarantined__');

  // Accounts get the same revision back-fill, notifications are included in the
  // ownership pass so legacy rows are quarantined rather than left ownerless.
  const acc = await db.table('accounts').get('acc-owned');
  assert.equal(acc.baseRevision, 2);

  const nLegacy = await db.table('notifications').get('n-legacy');
  assert.equal(nLegacy.userId, '__quarantined__');
  assert.equal(nLegacy.title, 'old alert', 'the payload must be preserved, not dropped');
  const nOwned = await db.table('notifications').get('n-owned');
  assert.equal(nOwned.userId, 'user-b');
});

// ---------------------------------------------------------------------------
// 2. Cross-user isolation: scoped reads return no other user's records
// ---------------------------------------------------------------------------

test('scoped reads return only the active user’s non-deleted records (runtime)', async () => {
  await db.delete();
  await db.open();

  await db.table('transactions').bulkPut([
    { localId: 'a-1', userId: 'user-a', amount: 1, isDeleted: 0 },
    { localId: 'a-2', userId: 'user-a', amount: 2, isDeleted: 1 },
    { localId: 'b-1', userId: 'user-b', amount: 3, isDeleted: 0 },
    { localId: 'q-1', userId: '__quarantined__', amount: 4, isDeleted: 0 },
  ]);

  const aRows = await getScopedRecords('transactions', 'user-a');
  assert.deepEqual(aRows.map((r) => r.localId), ['a-1'], 'only A’s live rows');

  const bRows = await getScopedRecords('transactions', 'user-b');
  assert.deepEqual(bRows.map((r) => r.localId), ['b-1']);

  // A missing / quarantined identity exposes nothing (fails closed).
  assert.deepEqual(await getScopedRecords('transactions', null), []);
  assert.deepEqual(await getScopedRecords('transactions', '__quarantined__'), []);
});

// ---------------------------------------------------------------------------
// 3. Queue retention across a database close/reopen
// ---------------------------------------------------------------------------

test('queued writes survive a close/reopen of the database (runtime)', async () => {
  await db.delete();
  await db.open();

  await db.table('syncQueue').bulkAdd([
    { userId: 'user-a', entity: 'transactions', localId: 't-1', operation: 'upsert', retries: 0, createdAt: new Date() },
    { userId: 'user-a', entity: 'accounts', localId: 'acc-1', operation: 'upsert', retries: 0, createdAt: new Date() },
  ]);

  db.close();
  await db.open();

  const rows = await db.table('syncQueue').where('userId').equals('user-a').toArray();
  assert.equal(rows.length, 2, 'both queued writes must remain after reopen');
  assert.deepEqual(rows.map((r) => r.localId).sort(), ['acc-1', 't-1']);
});

// ---------------------------------------------------------------------------
// 4. Server rejection: the conflict is persisted BEFORE the queue row is removed
// ---------------------------------------------------------------------------

test('a server rejection durably persists a conflict before the queue row is removed (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  await db.table('transactions').put({
    localId: 'tx-c', userId: 'user-a', amount: 99, revision: 1, baseRevision: 1, synced: false, isDeleted: 0,
  });
  await db.table('syncQueue').add({
    userId: 'user-a', entity: 'transactions', localId: 'tx-c', operation: 'upsert', retries: 0, createdAt: new Date(),
  });

  // The server answers with a rejection for this record instead of applying it.
  setHttpHandler(async () => ({
    synced: [],
    failed: 1,
    conflicts: [{
      localId: 'tx-c',
      code: 'REVISION_CONFLICT',
      serverRevision: 4,
      serverRecord: { localId: 'tx-c', userId: 'user-a', amount: 50, revision: 4, isDeleted: 0 },
    }],
  }));

  try {
    const res = await flushSyncQueue();
    assert.equal(res.failed, 1);

    // The rejection is durably recorded in syncConflicts...
    const conflicts = await db.table('syncConflicts').where('userId').equals('user-a').toArray();
    assert.equal(conflicts.length, 1, 'the rejection must be durably recorded');
    const c = conflicts[0];
    assert.equal(c.code, 'REVISION_CONFLICT');
    assert.equal(c.serverRevision, 4);
    assert.equal(c.resolution, 'server_wins');
    // The losing local edit was captured from the live record before convergence.
    assert.equal(c.localRecord.amount, 99, 'the rejected local version is preserved');

    // ...and only then is the write removed from the retry queue.
    const queued = await db.table('syncQueue')
      .where({ userId: 'user-a', entity: 'transactions', localId: 'tx-c' }).count();
    assert.equal(queued, 0, 'the write leaves the queue only once the conflict is durable');

    // The live record is converged to the authoritative (server) copy.
    const live = await db.table('transactions').get('tx-c');
    assert.equal(live.amount, 50, 'server-wins convergence');
    assert.equal(live.revision, 4);
    assert.equal(live.baseRevision, 4);
  } finally {
    clearHttpHandler();
  }
});

test('a failed conflict persist leaves the queue row intact so the write is never lost (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  await db.table('transactions').put({
    localId: 'tx-f', userId: 'user-a', amount: 77, revision: 1, baseRevision: 1, synced: false, isDeleted: 0,
  });
  await db.table('syncQueue').add({
    userId: 'user-a', entity: 'transactions', localId: 'tx-f', operation: 'upsert', retries: 0, createdAt: new Date(),
  });

  setHttpHandler(async () => ({
    synced: [],
    failed: 1,
    conflicts: [{
      localId: 'tx-f',
      code: 'REVISION_CONFLICT',
      serverRevision: 9,
      serverRecord: { localId: 'tx-f', userId: 'user-a', amount: 12, revision: 9, isDeleted: 0 },
    }],
  }));

  // Force the durable sink to fail, exactly as a storage error mid-persist would.
  const table = db.syncConflicts;
  const originalAdd = table.add;
  table.add = () => Promise.reject(new Error('simulated storage failure'));
  try {
    await flushSyncQueue();
  } finally {
    table.add = originalAdd;
    clearHttpHandler();
  }

  // Ordering guarantee: persistence runs FIRST, so a failure there must leave the
  // queue row present (retryable) and the live record untouched.
  const queued = await db.table('syncQueue')
    .where({ userId: 'user-a', entity: 'transactions', localId: 'tx-f' }).count();
  assert.equal(queued, 1, 'the write must stay queued when the conflict cannot be persisted');
  assert.equal(await db.table('syncConflicts').count(), 0, 'no partial conflict row is written');
  const live = await db.table('transactions').get('tx-f');
  assert.equal(live.amount, 77, 'the live record is not converged when persistence fails');
});

// ---------------------------------------------------------------------------
// 5. Conflict restoration: restore local record, rebase revision, re-queue
// ---------------------------------------------------------------------------

test('restoring a conflict re-applies the local version, rebases the revision and re-queues (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  // The live record currently holds the server (winning) copy.
  await db.table('transactions').put({
    localId: 'tx-r', userId: 'user-a', amount: 50, revision: 4, baseRevision: 4, synced: true, isDeleted: 0,
  });

  const conflictId = await db.table('syncConflicts').add({
    userId: 'user-a',
    entity: 'transactions',
    localId: 'tx-r',
    code: 'REVISION_CONFLICT',
    serverRevision: 4,
    serverRecord: { localId: 'tx-r', userId: 'user-a', amount: 50, revision: 4 },
    localRecord: { localId: 'tx-r', userId: 'user-a', amount: 99, revision: 1 },
    resolution: 'server_wins',
    createdAt: new Date(),
  });

  const res = await restoreConflict(conflictId);
  assert.equal(res.restored, true);

  // The rejected local edit is back on the live record and marked unsynced.
  const live = await db.table('transactions').get('tx-r');
  assert.equal(live.amount, 99, 'the losing local version is restored');
  assert.equal(live.synced, false);

  // Rebased onto the current server revision so the retry is revision-protected.
  assert.equal(live.baseRevision, 4, 'the retry is rebased onto the server revision');

  // The conflict is consumed and the write is re-queued for retry.
  assert.equal(await db.table('syncConflicts').get(conflictId), undefined, 'the conflict is consumed');
  const queued = await db.table('syncQueue')
    .where({ userId: 'user-a', entity: 'transactions', localId: 'tx-r' }).count();
  assert.equal(queued, 1, 'restoring re-queues the write');
});

// ---------------------------------------------------------------------------
// 6. Cold-start identity binding & isolation; offline sign-in binds identity
// ---------------------------------------------------------------------------

test('cold start binds identity from persisted state and isolates reads; a lone offline verifier fails closed (runtime)', async () => {
  await db.delete();
  await db.open();

  // Two real users' rows plus a quarantined row coexist locally.
  await db.table('transactions').bulkPut([
    { localId: 'tx-a', userId: 'user-a', amount: 1, isDeleted: 0 },
    { localId: 'tx-b', userId: 'user-b', amount: 2, isDeleted: 0 },
    { localId: 'tx-q', userId: '__quarantined__', amount: 3, isDeleted: 0 },
  ]);

  // --- cold start with a persisted session for user-b --------------------
  localStorage.clear();
  localStorage.setItem('daily_ledger_active_user_id', 'user-b');
  // AuthContext binds synchronously, before any scoped read:
  setActiveUserId(resolvePersistedUserId(localStorage));
  assert.equal(getActiveUserId(), 'user-b');
  const visibleB = await getScopedRecords('transactions', getActiveUserId());
  assert.deepEqual(visibleB.map((r) => r.localId), ['tx-b'], 'cold start exposes only the bound user');

  // --- cold start with NO session but an offline verifier present --------
  // A stale verifier credential must NOT silently re-bind a signed-out user.
  localStorage.clear();
  await saveOfflineVerifier('a@example.com', 'correct horse battery staple', {
    _id: 'user-a', email: 'a@example.com', name: 'A',
  });
  assert.equal(resolvePersistedUserId(localStorage), null, 'a verifier alone is not proof of a session');
  setActiveUserId(resolvePersistedUserId(localStorage));
  assert.equal(getActiveUserId(), null);
  assert.deepEqual(await getScopedRecords('transactions', getActiveUserId()), [], 'no identity => nothing exposed');

  // --- explicit offline sign-in binds exactly its own identity -----------
  const { user, isOfflineSession } = await verifyOfflinePassword('a@example.com', 'correct horse battery staple');
  assert.equal(isOfflineSession, true);
  setActiveUserId(user._id);
  assert.equal(getActiveUserId(), 'user-a');
  const visibleA = await getScopedRecords('transactions', getActiveUserId());
  assert.deepEqual(visibleA.map((r) => r.localId), ['tx-a'], 'offline sign-in binds only its own user');

  localStorage.clear();
});

// ---------------------------------------------------------------------------
// 7. M1 — a parked/refused write is never represented as `synced: true`
// ---------------------------------------------------------------------------

test('M1: a server-parked write converges to the server copy but is never marked synced (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  await db.table('transactions').put({
    localId: 'tx-m1', userId: 'user-a', amount: 42, revision: 1, baseRevision: 1, synced: false, isDeleted: 0,
  });
  await db.table('syncQueue').add({
    userId: 'user-a', entity: 'transactions', localId: 'tx-m1', operation: 'upsert', retries: 0, createdAt: new Date(),
  });

  // The server durably stored the write but deliberately did NOT apply it.
  setHttpHandler(async () => ({
    synced: [],
    failed: 0,
    conflicts: [],
    pendingReview: [{
      localId: 'tx-m1',
      code: 'PENDING_LEDGER_REVIEW',
      serverRevision: 3,
      serverRecord: {
        localId: 'tx-m1', userId: 'user-a', amount: 42, revision: 3,
        ledgerStatus: 'pre_cutover_pending_review', isDeleted: 0,
      },
    }],
  }));

  try {
    const res = await flushSyncQueue();
    assert.equal(res.synced, 0, 'a parked write is never counted as synced');
    assert.equal(res.pendingReview, 1);

    // M1: the live record is converged to the server copy but stays unsynced.
    const live = await db.table('transactions').get('tx-m1');
    assert.equal(live.synced, false, 'a parked write must never be represented as synced');
    assert.equal(live.ledgerStatus, 'pre_cutover_pending_review');
    assert.equal(live.baseRevision, 3);
    assert.equal(live.amount, 42);

    // Durable + recoverable: the parked write is a conflict row, not a silent drop.
    const conflicts = await db.table('syncConflicts').where('userId').equals('user-a').toArray();
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].code, 'PENDING_LEDGER_REVIEW');

    // De-queued only after the durable conflict, and not re-retried this pass.
    assert.equal(
      await db.table('syncQueue').where({ userId: 'user-a', entity: 'transactions', localId: 'tx-m1' }).count(),
      0
    );
  } finally {
    clearHttpHandler();
  }
});

// ---------------------------------------------------------------------------
// 8. L4 — bounded retry/backoff, durable `needsAttention`, and safe recovery
// ---------------------------------------------------------------------------

test('L4: a failed flush applies backoff, retains the write, caps retries and durably flags needsAttention (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  await db.table('transactions').put({
    localId: 'tx-l4', userId: 'user-a', amount: 5, revision: 1, baseRevision: 1, synced: false, isDeleted: 0,
  });
  await db.table('syncQueue').add({
    userId: 'user-a', entity: 'transactions', localId: 'tx-l4', operation: 'upsert', retries: 0, createdAt: new Date(),
  });

  // A retryable server failure (503 READ_ONLY / network).
  setHttpHandler(async () => {
    const err = new Error('service unavailable');
    err.response = { status: 503 };
    throw err;
  });

  try {
    const first = await flushSyncQueue();
    assert.equal(first.failed, 1);

    let row = await db.table('syncQueue')
      .where({ userId: 'user-a', entity: 'transactions', localId: 'tx-l4' }).first();
    assert.equal(row.retries, 1, 'the write is retained and its retry count increments');
    assert.ok(row.nextAttemptAt > Date.now(), 'a backoff window is set for the next attempt');
    assert.ok(!row.needsAttention, 'not yet exhausted');

    // Backoff honoured: an immediate re-flush must not retry the same write.
    const second = await flushSyncQueue();
    assert.equal(second.failed, 0, 'the write is skipped while inside its backoff window');
    row = await db.table('syncQueue')
      .where({ userId: 'user-a', entity: 'transactions', localId: 'tx-l4' }).first();
    assert.equal(row.retries, 1, 'a skipped (backoff) write does not advance its retry count');

    // Drain the backoff and retry until exhaustion (MAX_SYNC_RETRIES = 5).
    for (let i = 0; i < 10 && !row.needsAttention; i++) {
      await db.table('syncQueue').update(row.id, { nextAttemptAt: 0 });
      await flushSyncQueue();
      row = await db.table('syncQueue')
        .where({ userId: 'user-a', entity: 'transactions', localId: 'tx-l4' }).first();
    }

    assert.equal(row.needsAttention, true, 'after exhaustion the write is durably flagged needsAttention');
    assert.equal(row.retries, 5, 'retries are bounded, never unbounded');
    assert.equal(await db.table('syncQueue').count(), 1, 'the financial write is never deleted');

    // An exhausted write is excluded from automatic flushing until recovered.
    const third = await flushSyncQueue();
    assert.equal(third.failed, 0);
    assert.equal(third.needsAttention, 0);

    // Safe recovery: resetting lets the write retry, which then succeeds.
    const { reset } = await retryNeedsAttention();
    assert.equal(reset, 1, 'the exhausted write is exposed for recovery');
    setHttpHandler(async () => ({
      synced: ['tx-l4'],
      syncedItems: [{ localId: 'tx-l4', revision: 2 }],
      failed: 0,
      conflicts: [],
      pendingReview: [],
    }));
    const recovered = await flushSyncQueue();
    assert.equal(recovered.synced, 1, 'the recovered write syncs');
    assert.equal(await db.table('syncQueue').count(), 0, 'an applied write leaves the queue');
  } finally {
    clearHttpHandler();
  }
});

test('orphaned syncQueue rows are removed and dispatch daily_ledger:sync_completed even with 0 synced items', async () => {
  setActiveUserId('user-orphan');

  await db.syncQueue.add({
    userId: 'user-orphan',
    entity: 'transactions',
    localId: 'missing-tx-1',
    operation: 'upsert',
    retries: 0,
    createdAt: new Date(),
  });

  let completedEvents = 0;
  const origDispatch = globalThis.window.dispatchEvent;
  globalThis.window.dispatchEvent = (ev) => {
    if (ev?.type === 'daily_ledger:sync_completed') completedEvents += 1;
    return origDispatch ? origDispatch.call(globalThis.window, ev) : true;
  };

  try {
    const res = await flushSyncQueue();
    assert.equal(res.synced, 0);
    assert.equal(await db.syncQueue.where('userId').equals('user-orphan').count(), 0);
    assert.equal(completedEvents, 1);
  } finally {
    globalThis.window.dispatchEvent = origDispatch;
  }
});
