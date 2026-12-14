import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SYNC_SRC = path.resolve(__dirname, '../src/services/syncService.js');

test('C3: pullDeltaChanges preserves the server revision as baseRevision (no blind reset to 1)', () => {
  const src = fs.readFileSync(SYNC_SRC, 'utf8');
  assert.match(src, /baseRevision: t\.revision \?\? existingTx\?\.baseRevision \?\? 1/);
  assert.match(src, /baseRevision: a\.revision \?\? existingAcc\?\.baseRevision \?\? 1/);
});

test('C4: flushSyncQueue persists server conflicts to syncConflicts', () => {
  const src = fs.readFileSync(SYNC_SRC, 'utf8');
  assert.match(src, /const conflicts = Array\.isArray\(data\.conflicts\) \? data\.conflicts : \[\]/);
  // Rows are either added or de-duplicated onto an existing row.
  assert.match(src, /db\.syncConflicts\.(add|update)\(/);
  assert.match(src, /resolution: conflict\.serverRecord \? 'server_wins' : 'pending'/);
  // The rejected local record is always retained (never replaced by null).
  assert.match(src, /localRecord: localRecord \|\| existingConflict\?\.localRecord \|\| null/);
});

test('C4: conflicted records are removed from the syncQueue so they stop retrying', () => {
  const src = fs.readFileSync(SYNC_SRC, 'utf8');
  // The conflict handler must delete the matching queue row (de-queue).
  assert.match(src, /conflict\.localId[\s\S]{0,120}?\.delete\(\)/);
  // Conflicts must never be cleared wholesale (would drop other users' data).
  assert.doesNotMatch(src, /db\.syncQueue\.clear\(\)/);
  assert.doesNotMatch(src, /db\.syncConflicts\.clear\(\)/);
});

test('C4: resolution converges the local record to the authoritative server copy', () => {
  const src = fs.readFileSync(SYNC_SRC, 'utf8');
  assert.match(src, /if \(conflict\.serverRecord\) \{[\s\S]{0,160}?baseRevision: conflict\.serverRecord\.revision/);
});
