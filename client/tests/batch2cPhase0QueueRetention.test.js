import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SRC = path.resolve(__dirname, '../src');

const read = (rel) => fs.readFileSync(path.join(CLIENT_SRC, rel), 'utf8');
const SYNC_SRC = read('services/syncService.js');
const API_SRC = read('services/api.js');

/**
 * Return the brace-matched `{ ... }` body of the statement that starts at
 * `startIdx` (a fixed character window would silently mis-measure as soon as a
 * comment grows — this walks the actual braces instead).
 */
const extractBlock = (src, startIdx) => {
  const open = src.indexOf('{', startIdx);
  if (open === -1) return '';
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  return src.slice(open);
};

/**
 * Batch 2C Phase 0 — client queue-retention contract.
 *
 * A local write may leave the retry queue ONLY when it has been:
 *   (a) successfully applied upstream (`data.synced`), or
 *   (b) turned into a durably persisted conflict (`persistServerRejection`, which
 *       writes the conflict row BEFORE de-queueing).
 *
 * Everything else — an unknown/empty response body, a bare `upgradeRequired`
 * flag, a `pendingReview` reply with no durable sink, or an unrecognised 4xx /
 * 503 — must leave the queue row intact so the write is retried and never lost.
 *
 * These remain source-contract assertions (complementary to the runtime
 * coverage): the execute-under-`node --test` Dexie/IndexedDB harness now lives
 * in `client/tests/harness/setup.mjs` and is exercised by
 * `client/tests/dbRuntime.test.js`, which runs the real `flushSyncQueue` retry /
 * conflict paths against `fake-indexeddb`. This file keeps the cheap structural
 * guards (de-queue sites, defensive response parsing) that the sibling batch2b*
 * clients tests also use.
 */

// ---------------------------------------------------------------------------
// Only two sinks may de-queue a write
// ---------------------------------------------------------------------------

test('retention: the only de-queue paths are the applied sink and the durable-rejection sink', () => {
  // There are exactly three `syncQueue ... .delete()` sites: the applied
  // (`data.synced`) sink, the durable-rejection sink, and queueSync's
  // delete-then-add reset. No other code may evict a queued write.
  const deletes = SYNC_SRC.match(/db\.syncQueue[\s\S]{0,90}?\.delete\(\)/g) || [];
  assert.equal(
    deletes.length,
    3,
    `expected exactly 3 syncQueue delete sites (applied sink, rejection sink, queueSync reset); found ${deletes.length}`
  );

  // The applied sink is driven strictly by `data.synced`.
  assert.match(SYNC_SRC, /\(data\.synced \|\| \[\]\)\.map\(async \(localId\) => \{/);
  // The rejection sink de-queues only inside persistServerRejection, last.
  assert.match(SYNC_SRC, /const persistServerRejection = async \(/);
});

test('retention: queued rows are never cleared wholesale', () => {
  assert.doesNotMatch(SYNC_SRC, /db\.syncQueue\.clear\(\)/);
  assert.doesNotMatch(SYNC_SRC, /db\.syncConflicts\.clear\(\)/);
});

// ---------------------------------------------------------------------------
// Unknown / uninterpretable responses never de-queue
// ---------------------------------------------------------------------------

test('retention: response lists are read defensively so an unknown body de-queues nothing', () => {
  assert.match(SYNC_SRC, /const conflicts = Array\.isArray\(data\.conflicts\) \? data\.conflicts : \[\]/);
  assert.match(SYNC_SRC, /const pendingReview = Array\.isArray\(data\.pendingReview\) \? data\.pendingReview : \[\]/);
  assert.match(SYNC_SRC, /const itemByLocalId = new Map\(\(data\.syncedItems \|\| \[\]\)\.map/);
  assert.match(SYNC_SRC, /\(data\.synced \|\| \[\]\)\.map/);
});

test('retention: an `upgradeRequired` flag is never treated as an acknowledgement', () => {
  // The client must rely on per-record durable conflicts, never on the bare
  // flag, so a record is only ever dequeued through a durably persisted sink.
  assert.doesNotMatch(SYNC_SRC, /data\.upgradeRequired/);
  assert.doesNotMatch(SYNC_SRC, /body\.upgradeRequired/);
});

// ---------------------------------------------------------------------------
// Parked writes (`pendingReview`) are surfaced, never acknowledged as applied
// ---------------------------------------------------------------------------

test('retention: `pendingReview` records are merged into the rejection sink, never into `synced`', () => {
  assert.match(SYNC_SRC, /const rejections = \[\.\.\.conflicts, \.\.\.pendingReview\]/);
  // The synced counter/patch loop must not consume pendingReview.
  assert.doesNotMatch(SYNC_SRC, /synced\)\.length[\s\S]{0,60}?pendingReview/);
  assert.doesNotMatch(SYNC_SRC, /pendingReview[\s\S]{0,40}?synced\.push/);
  assert.match(SYNC_SRC, /totalSynced \+= \(data\.synced \|\| \[\]\)\.length/);
});

test('retention: every rejection persists a conflict row before the queue row is removed', () => {
  const persistIdx = SYNC_SRC.indexOf('await db.syncConflicts.add(conflictRow)');
  const updateIdx = SYNC_SRC.indexOf('await db.syncConflicts.update(existingConflict.id, conflictRow)');
  const dequeueIdx = SYNC_SRC.lastIndexOf('localId: conflict.localId })');
  assert.ok(persistIdx !== -1 && updateIdx !== -1, 'conflict row must be persisted');
  assert.ok(
    Math.min(persistIdx, updateIdx) < dequeueIdx,
    'the conflict must be persisted before the queue row is removed'
  );
});

// ---------------------------------------------------------------------------
// Errors (503 READ_ONLY / network / unrecognised 4xx) keep the write queued
// ---------------------------------------------------------------------------

test('retention: a failed flush applies bounded retry and never deletes the queue row', () => {
  // Retry state is bounded by `nextRetryState`: after MAX_SYNC_RETRIES the row is
  // durably flagged `needsAttention` (never evicted, so no financial write is
  // lost), and the retry count is no longer an uncapped `+1`.
  assert.match(SYNC_SRC, /const nextRetryState = \(item\) => \{/);
  assert.match(SYNC_SRC, /if \(retries >= MAX_SYNC_RETRIES\) \{[\s\S]{0,80}?needsAttention: true/);
  assert.match(SYNC_SRC, /db\.syncQueue\.update\(item\.id, patch\)/);
  assert.doesNotMatch(SYNC_SRC, /retries: \(item\.retries \|\| 0\) \+ 1/);
  // The error branch must not evict the failed writes.
  assert.doesNotMatch(SYNC_SRC, /catch \(err\) \{[\s\S]{0,320}?\.delete\(\)/);
});

test('retention: api.js does not swallow 503, so READ_ONLY surfaces as a retryable failure', () => {
  assert.doesNotMatch(API_SRC, /503/);
  // Only 401 triggers auto-refresh; everything else rejects and is retried.
  assert.match(API_SRC, /error\.response\?\.status === 401/);
});

// ---------------------------------------------------------------------------
// L3 (client half): an immediate create POST keeps a parked write queued
// ---------------------------------------------------------------------------

const TRANSACTION_WRITE_PAGES = [
  'pages/DashboardPage.jsx',
  'pages/LedgerPage.jsx',
  'pages/TransactionsPage.jsx',
];

test('retention: the immediate create POST keeps a parked write queued (L3)', () => {
  for (const rel of TRANSACTION_WRITE_PAGES) {
    const src = read(rel);
    const guardIdx = src.indexOf('if (data?.pendingReview) {');
    assert.ok(guardIdx !== -1, `${rel} must branch on the parked flag`);
    // In the brace-matched parked branch, the queue delete must NOT run.
    const parkedBranch = extractBlock(src, guardIdx);
    assert.doesNotMatch(parkedBranch, /\.delete\(\)/, `${rel} must not de-queue a parked write`);
    assert.match(parkedBranch, /refreshPendingCount\(\)/, `${rel} must surface the parked write`);
  }
});

// ---------------------------------------------------------------------------
// F2 (client half): pull must preserve the server's parked/authoritative fields
// ---------------------------------------------------------------------------

test('retention: pull stores the server transaction record verbatim so `synced`/`ledgerStatus` survive (F2)', () => {
  // A parked write arrives from /sync/pull with `synced: false` and its
  // `ledgerStatus`. The client must not reconstruct the record and drop those
  // fields — otherwise another device would show a parked write as applied.
  assert.match(
    SYNC_SRC,
    /await db\.transactions\.put\(\{ \.\.\.t,/,
    'pull must spread the server record (preserving synced + ledgerStatus)'
  );
});
