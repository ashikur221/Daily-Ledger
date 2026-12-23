import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Installs fake-indexeddb + browser-global shims and the network double for
// services/api.js BEFORE any production module is loaded.
import { setHttpHandler, clearHttpHandler } from './harness/setup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SRC = path.resolve(__dirname, '../src');
const read = (rel) => fs.readFileSync(path.join(CLIENT_SRC, rel), 'utf8');

const { default: db } = await import('../src/db/localDb.js');
const {
  flushSyncQueue,
  retryNeedsAttention,
  getNeedsAttentionCount,
  setActiveUserId,
} = await import('../src/services/syncService.js');

/**
 * Phase 2.1 Batch 1 — user-recoverable `needsAttention` writes.
 *
 * Runtime coverage drives the real service against fake-indexeddb: only the
 * active user's exhausted writes are eligible, a successful retry re-applies the
 * write through the existing bounded-retry flush, and a retry that fails again
 * keeps the write durably queued. Source-contract coverage pins the UI: a
 * user-facing count plus a user-initiated retry that never touches Dexie directly
 * and never discards a write.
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

// Seed a transaction plus an *exhausted* queue row (the state a write reaches
// after MAX_SYNC_RETRIES bounded failures: retries capped, needsAttention set).
const seedExhausted = async (localId, userId = 'user-a') => {
  await db.table('transactions').put({
    localId, userId, amount: 10, revision: 1, baseRevision: 1, synced: false, isDeleted: 0,
  });
  return db.table('syncQueue').add({
    userId, entity: 'transactions', localId, operation: 'upsert',
    retries: 5, needsAttention: true, nextAttemptAt: null, createdAt: new Date(),
  });
};

const rowFor = (userId, localId) =>
  db.table('syncQueue').where({ userId, entity: 'transactions', localId }).first();

// ---------------------------------------------------------------------------
// 1. Retry eligibility — only the active user's exhausted rows are reset
// ---------------------------------------------------------------------------

test('retry eligibility: only the active user\u2019s exhausted (needsAttention) rows are reset (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  await seedExhausted('tx-exhausted');

  // A row still inside its backoff window is NOT eligible.
  await db.table('transactions').put({
    localId: 'tx-backoff', userId: 'user-a', amount: 3, synced: false, isDeleted: 0,
  });
  await db.table('syncQueue').add({
    userId: 'user-a', entity: 'transactions', localId: 'tx-backoff', operation: 'upsert',
    retries: 2, needsAttention: false, nextAttemptAt: Date.now() + 60000, createdAt: new Date(),
  });

  // Another user's exhausted row must be untouched (isolation).
  await db.table('transactions').put({
    localId: 'tx-other', userId: 'user-b', amount: 4, synced: false, isDeleted: 0,
  });
  await db.table('syncQueue').add({
    userId: 'user-b', entity: 'transactions', localId: 'tx-other', operation: 'upsert',
    retries: 5, needsAttention: true, nextAttemptAt: null, createdAt: new Date(),
  });

  assert.equal(await getNeedsAttentionCount(), 1, 'the count is scoped to the active user only');

  const { reset } = await retryNeedsAttention();
  assert.equal(reset, 1, 'only the eligible row is reset');

  const eligible = await rowFor('user-a', 'tx-exhausted');
  assert.equal(eligible.needsAttention, false, 'the eligible row is un-flagged');
  assert.equal(eligible.retries, 0, 'the eligible row\u2019s retry budget is restored');
  assert.equal(eligible.nextAttemptAt, null);

  const backoff = await rowFor('user-a', 'tx-backoff');
  assert.equal(backoff.retries, 2, 'a row inside its backoff window keeps its retry state');
  assert.ok(backoff.nextAttemptAt > Date.now());

  const other = await rowFor('user-b', 'tx-other');
  assert.equal(other.needsAttention, true, 'another user\u2019s row is never touched');
  assert.equal(other.retries, 5);
});

// ---------------------------------------------------------------------------
// 2. Successful retry — recovered through the existing bounded-retry flush
// ---------------------------------------------------------------------------

test('successful retry: a recovered write is re-applied and de-queued by the existing flush (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');
  await seedExhausted('tx-ok');

  // Pre-condition: an exhausted write is excluded from automatic flushing.
  const skipped = await flushSyncQueue();
  assert.equal(skipped.synced, 0);
  assert.equal(await db.table('syncQueue').count(), 1, 'the write is retained while exhausted');

  const { reset } = await retryNeedsAttention();
  assert.equal(reset, 1, 'the exhausted write is exposed for recovery');

  setHttpHandler(async () => ({
    synced: ['tx-ok'],
    syncedItems: [{ localId: 'tx-ok', revision: 2 }],
    failed: 0,
    conflicts: [],
    pendingReview: [],
  }));
  try {
    const res = await flushSyncQueue();
    assert.equal(res.synced, 1, 'the recovered write is applied');
    assert.equal(await db.table('syncQueue').count(), 0, 'an applied write leaves the queue');
    assert.equal(await getNeedsAttentionCount(), 0, 'nothing is left needing attention');

    const live = await db.table('transactions').get('tx-ok');
    assert.equal(live.synced, true);
    assert.equal(live.revision, 2);
    assert.equal(live.amount, 10, 'the financial record is intact');
  } finally {
    clearHttpHandler();
  }
});

// ---------------------------------------------------------------------------
// 3. Failure persistence — a retry that fails again keeps the write recoverable
// ---------------------------------------------------------------------------

test('failure persistence: a retry that fails again keeps the write queued, never discarded (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');
  await seedExhausted('tx-fail');

  const { reset } = await retryNeedsAttention();
  assert.equal(reset, 1);

  // The write fails again (retryable 503 READ_ONLY / network).
  setHttpHandler(async () => {
    const err = new Error('service unavailable');
    err.response = { status: 503 };
    throw err;
  });
  try {
    const res = await flushSyncQueue();
    assert.equal(res.failed, 1);

    const row = await rowFor('user-a', 'tx-fail');
    assert.ok(row, 'the financial write is never deleted');
    assert.equal(row.retries, 1, 'the bounded retry budget restarts rather than being cleared to success');
    assert.ok(row.nextAttemptAt > Date.now(), 'a fresh backoff window is applied');
    assert.equal(row.needsAttention, false, 'within budget again, so auto-retry resumes on a later flush');

    const live = await db.table('transactions').get('tx-fail');
    assert.equal(live.amount, 10, 'the local record is untouched by a failed retry');
    assert.equal(live.synced, false, 'a failed retry is never represented as applied');
  } finally {
    clearHttpHandler();
  }
});

// ---------------------------------------------------------------------------
// 4. No identity => fail closed
// ---------------------------------------------------------------------------

test('getNeedsAttentionCount returns 0 and reset is a no-op when no identity is bound (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId(null);
  assert.equal(await getNeedsAttentionCount(), 0);
  const { reset } = await retryNeedsAttention();
  assert.equal(reset, 0);
});

// ---------------------------------------------------------------------------
// 5. Recovery UI — source contracts
// ---------------------------------------------------------------------------

const BANNER_SRC = read('components/NeedsAttentionBanner.jsx');
const APP_SRC = read('App.jsx');
const SYNC_SRC = read('services/syncService.js');

test('recovery UI shows a needsAttention count and a retry action, wired globally', () => {
  assert.match(BANNER_SRC, /getNeedsAttentionCount/);
  assert.match(BANNER_SRC, /retryNeedsAttention/);
  assert.match(BANNER_SRC, /Retry now/);
  // Hidden while nothing needs attention (and while signed out).
  assert.match(BANNER_SRC, /if \(!user \|\| count === 0\) return null;/);

  // Mounted globally alongside the sync-conflict banner.
  assert.match(APP_SRC, /import NeedsAttentionBanner from '\.\/components\/NeedsAttentionBanner'/);
  assert.match(APP_SRC, /<NeedsAttentionBanner \/>/);
});

test('recovery UI retries through the service and never discards or overwrites data', () => {
  // The retry composes the eligible-row reset with the existing bounded-retry flush.
  assert.match(BANNER_SRC, /retryNeedsAttention\(\)/);
  assert.match(BANNER_SRC, /await flushSyncQueue\(\)/);

  // It reaches into Dexie neither directly nor through a delete of any kind.
  assert.doesNotMatch(BANNER_SRC, /db\.syncQueue/);
  assert.doesNotMatch(BANNER_SRC, /\.delete\(\)/);

  // Retry is user-initiated only — the effect never fires it automatically.
  const effectBlock = BANNER_SRC.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[user, load\]\);/);
  assert.ok(effectBlock, 'expected a useEffect(..., [user, load]) block');
  assert.doesNotMatch(effectBlock[0], /retryNeedsAttention\(/);
  assert.match(BANNER_SRC, /onClick=\{handleRetry\}/);
});

test('recovery service resets only eligible rows and never deletes them', () => {
  const fnSrc = SYNC_SRC.match(/export const retryNeedsAttention = async \(\) => \{[\s\S]*?\n\};/);
  assert.ok(fnSrc, 'expected retryNeedsAttention');
  assert.match(fnSrc[0], /\.where\('userId'\)/, 'scoped strictly to the active user');
  assert.match(fnSrc[0], /item\.needsAttention === true/, 'only exhausted rows are eligible');
  assert.doesNotMatch(fnSrc[0], /\.delete\(\)/, 'recovery never deletes a queued write');
});
