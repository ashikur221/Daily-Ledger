import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SRC = path.resolve(__dirname, '../src');

test('AuthContext initializes loading=false, exposes isVerifyingSession, and restricts unverified role to member', () => {
  const src = fs.readFileSync(path.join(CLIENT_SRC, 'context/AuthContext.jsx'), 'utf8');
  assert.match(src, /const \[loading\] = useState\(false\)/);
  assert.match(src, /isVerifyingSession/);
  assert.match(src, /return \{ \.\.\.parsed\.user, role: 'member' \}/);
  assert.match(src, /syncTwoWay\(needsFullPull\)/);
});

test('api.js short-circuits requestTokenRefresh when offline and enforces timeouts', () => {
  const src = fs.readFileSync(path.join(CLIENT_SRC, 'services/api.js'), 'utf8');
  assert.match(src, /if \(typeof navigator !== 'undefined' && !navigator\.onLine\)\s*\{\s*throw new Error\('Offline'\)/);
  assert.match(src, /timeout:\s*8000/);
  assert.match(src, /timeout:\s*15000/);
});

test('seedHelper.js short-circuits when CLEAN_PURGE_FLAG is already set', () => {
  const src = fs.readFileSync(path.join(CLIENT_SRC, 'db/seedHelper.js'), 'utf8');
  assert.match(src, /if \(localStorage\.getItem\(CLEAN_PURGE_FLAG\) === 'true'\)\s*\{\s*return;\s*\}/);
});

test('App.jsx defers seedInitialDataIfNeeded, code-splits secondary routes, and guards /admin during verification', () => {
  const src = fs.readFileSync(path.join(CLIENT_SRC, 'App.jsx'), 'utf8');
  assert.doesNotMatch(src, /^seedInitialDataIfNeeded\(\);/m);
  assert.match(src, /React\.lazy\(\(\) => import\('\.\/pages\/AiPage'\)\)/);
  assert.match(src, /React\.lazy\(\(\) => import\('\.\/pages\/AdminPage'\)\)/);
  assert.match(src, /<React\.Suspense fallback=\{<RouteSuspenseFallback \/>\}>/);
  assert.match(src, /function AdminRouteGuard\(\{ user, isVerifyingSession \}\)/);
  assert.match(src, /path="\/admin" element=\{<AdminRouteGuard/);
});
