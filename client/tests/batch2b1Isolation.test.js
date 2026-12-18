import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SRC = path.resolve(__dirname, '../src');

test('localDb.js defines Dexie v3 with userId, baseRevision, syncConflicts, and quarantine migration', () => {
  const dbSrc = fs.readFileSync(path.join(CLIENT_SRC, 'db/localDb.js'), 'utf8');
  const scopeSrc = fs.readFileSync(path.join(CLIENT_SRC, 'db/userScope.js'), 'utf8');
  // The quarantine sentinel and the ownership migration are owned by the pure
  // userScope module; localDb.js only consumes them.
  assert.match(scopeSrc, /QUARANTINED_USER_ID = '__quarantined__'/);
  assert.match(scopeSrc, /record\.userId = QUARANTINED_USER_ID/);
  assert.match(dbSrc, /db\.version\(3\)/);
  assert.match(dbSrc, /syncConflicts:\s*'\+\+id, userId, entity, localId, code, createdAt'/);
  assert.doesNotMatch(dbSrc, /daily_ledger_active_user_id/);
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

test('localDb.js exports getScopedRecords that blocks quarantined and unauthenticated reads', () => {
  const src = fs.readFileSync(path.join(CLIENT_SRC, 'db/localDb.js'), 'utf8');
  assert.match(src, /export async function getScopedRecords\(tableName, userId\)/);
  assert.match(src, /if \(!isUsableUserId\(owner\)\) return \[\]/);
});

test('syncService.js pullDeltaChanges scopes by activeUserId and fences stale responses', () => {
  const src = fs.readFileSync(path.join(CLIENT_SRC, 'services/syncService.js'), 'utf8');
  assert.match(src, /db\.transactions\.where\('userId'\)\.equals\(myUserId\)\.count\(\)/);
  assert.match(src, /await db\.transactions\.put\(\{ \.\.\.t, userId: myUserId/);
  // Phase 4B: the account merge is layered over the existing local record so
  // server-owned fields omitted by the pull payload are preserved.
  assert.match(src, /await db\.accounts\.put\(\{ \.\.\.existingAcc, \.\.\.a, userId: myUserId/);
});

test('DashboardPage, accountService, AiPage, ReportsPage, budgetNotificationService use getScopedRecords', () => {
  for (const rel of [
    'services/accountService.js',
    'pages/DashboardPage.jsx',
    'pages/AiPage.jsx',
    'pages/ReportsPage.jsx',
    'services/budgetNotificationService.js',
  ]) {
    const src = fs.readFileSync(path.join(CLIENT_SRC, rel), 'utf8');
    assert.match(src, /getScopedRecords\(/, `${rel} must use getScopedRecords`);
  }
});

test('SettingsPage binds the local restore path to the active user identity', () => {
  // Export is now server-authored (the server scopes by req.user._id), so the
  // page no longer needs a local `getScopedRecords` read. Since Phase 3C the
  // local restore itself is delegated to `localRestoreService`, which owns the
  // validation and the per-user scoping; the page must only resolve the active
  // identity and hand it to that service (never clear another user's records).
  const page = fs.readFileSync(path.join(CLIENT_SRC, 'pages/SettingsPage.jsx'), 'utf8');
  assert.match(page, /getActiveUserId\(/, 'the page resolves the active user');
  assert.match(page, /restoreLocalBackup\(/, 'the page delegates the local restore to the validated service');
  assert.match(page, /userId:\s*uid/, 'the active user id is passed to the restore service');

  // The ownership binding now lives in the restore service: every write is
  // scoped to the resolved owner and unknown identities fail closed.
  const service = fs.readFileSync(path.join(CLIENT_SRC, 'services/localRestoreService.js'), 'utf8');
  assert.match(service, /\.where\('userId'\)\.equals\(owner\)/, 'the service scopes every read/write by owner');
  assert.match(service, /resolveRestoreOwner/, 'the service resolves a safe owner');
  assert.match(service, /NO_ACTIVE_USER/, 'an unresolvable identity fails closed');
});
