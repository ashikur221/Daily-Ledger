import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '../src');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');

/**
 * Roadmap Phase 5E — Global Notification Access.
 *
 * Confirmed gap: NotificationBell was rendered only in DashboardPage.
 * Fix: move it to the global app shell header (beside Settings), remove
 * the Dashboard-only copy to prevent duplicates.
 */

test('App.jsx imports NotificationBell component', () => {
  const src = read('App.jsx');
  assert.match(src, /import NotificationBell from ['"]\.\/components\/NotificationBell['"]/);
});

test('App.jsx renders NotificationBell in the app shell header (beside Settings)', () => {
  const src = read('App.jsx');
  // settings-link-btn NavLink followed by NotificationBell in the header
  assert.match(src, /settings-link-btn[\s\S]{0,300}<NotificationBell\s*\/>/, 'NotificationBell must follow the Settings NavLink in the header');
});

test('DashboardPage no longer imports NotificationBell (no duplicate)', () => {
  const src = read('pages/DashboardPage.jsx');
  assert.doesNotMatch(src, /import NotificationBell/, 'DashboardPage must not import NotificationBell');
});

test('DashboardPage no longer renders NotificationBell in JSX (no duplicate)', () => {
  const src = read('pages/DashboardPage.jsx');
  assert.doesNotMatch(src, /<NotificationBell\s*\/>/, 'DashboardPage must not render <NotificationBell />');
});

test('NotificationBell component still exists and is a default export', () => {
  const src = read('components/NotificationBell.jsx');
  assert.match(src, /export default function NotificationBell/);
  assert.match(src, /\/notifications/, 'must still navigate to /notifications');
});
