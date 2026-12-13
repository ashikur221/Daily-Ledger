import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SRC = path.resolve(__dirname, '../src');

test('localDb.js defines Dexie v3 with userId, baseRevision, syncConflicts, and quarantine migration', () => {
  const src = fs.readFileSync(path.join(CLIENT_SRC, 'db/localDb.js'), 'utf8');
  assert.match(src, /QUARANTINED_USER_ID = '__quarantined__'/);
  assert.match(src, /db\.version\(3\)/);
  assert.match(src, /syncConflicts:\s*'\+\+id, userId, entity, localId, code, createdAt'/);
  assert.match(src, /record\.userId = QUARANTINED_USER_ID/);
  assert.doesNotMatch(src, /daily_ledger_active_user_id/);
});

test('syncService.js implements userId scoping, syncEpoch fencing, and preserves syncQueue on clearLocalUserData', () => {
  const src = fs.readFileSync(path.join(CLIENT_SRC, 'services/syncService.js'), 'utf8');
  assert.match(src, /export const setActiveUserId/);
  assert.match(src, /export const bumpSyncEpoch/);
  assert.match(src, /myEpoch !== getSyncEpoch\(\) \|\| myUserId !== getActiveUserId\(\)/);
  assert.match(src, /expectedRevision: record\.baseRevision \?\? record\.revision \?\? null/);
  assert.doesNotMatch(src, /db\.syncQueue\.clear\(\)/);
  assert.doesNotMatch(src, /db\.syncConflicts\.clear\(\)/);
});

test('AuthContext.jsx uses canonical MongoDB _id for getUserKey and binds setActiveUserId', () => {
  const src = fs.readFileSync(path.join(CLIENT_SRC, 'context/AuthContext.jsx'), 'utf8');
  assert.match(src, /const getUserKey = \(u\) => String\(u\?\._id \|\| u\?\.id \|\| ''\)/);
  assert.match(src, /setActiveUserId\(newKey\)/);
});
