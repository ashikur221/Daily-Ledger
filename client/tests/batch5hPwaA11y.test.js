import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '../src');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');

/**
 * Roadmap Phase 5H — PWA Update Safety, Loading States & Accessibility.
 *
 * Confirmed gaps closed:
 *
 * 1. PWA update safety: onNeedRefresh previously called window.location.reload()
 *    unconditionally, discarding any unsaved form data mid-entry. Now dispatches
 *    'daily_ledger:pwa_update_available' so the app shell shows a user-initiated
 *    banner instead.
 *
 * 2. Accessibility: loading spinners had no role or label, invisible to screen
 *    readers. Both now carry role="status" and aria-label.
 *
 * 3. PwaUpdateBanner: user-visible, dismissible; reload is opt-in; aria-live="polite"
 *    so screen readers announce it without interrupting the user.
 */

test('main.jsx dispatches pwa_update_available event instead of force-reloading', () => {
  const src = read('main.jsx');
  assert.doesNotMatch(src, /onNeedRefresh[\s\S]{0,60}window\.location\.reload/, 'onNeedRefresh must not call window.location.reload()');
  assert.match(src, /daily_ledger:pwa_update_available/, 'onNeedRefresh must dispatch the pwa_update_available event');
});

test('App.jsx defines PwaUpdateBanner that listens for the update event', () => {
  const src = read('App.jsx');
  assert.match(src, /function PwaUpdateBanner/, 'PwaUpdateBanner component must be defined');
  assert.match(src, /daily_ledger:pwa_update_available/, 'PwaUpdateBanner must listen for the pwa_update_available event');
});

test('PwaUpdateBanner reload is user-initiated (button onClick), not automatic', () => {
  const src = read('App.jsx');
  // The reload must be inside a button onClick, not at module or effect top level
  assert.match(src, /onClick=\{[^}]*window\.location\.reload[^}]*\}/, 'reload must be triggered by a button onClick');
  // Must NOT call reload() directly in the effect handler
  assert.doesNotMatch(src, /handler[\s\S]{0,30}window\.location\.reload/, 'the event handler must not auto-reload');
});

test('PwaUpdateBanner is dismissible without reloading', () => {
  const src = read('App.jsx');
  assert.match(src, /setShow\(false\)/, 'PwaUpdateBanner must have a dismiss action that hides the banner');
  assert.match(src, /aria-label="Dismiss update notification"/, 'dismiss button must have an accessible label');
});

test('PwaUpdateBanner has role="status" and aria-live="polite" for screen readers', () => {
  const src = read('App.jsx');
  assert.match(src, /role="status"[\s\S]{0,60}aria-live="polite"|aria-live="polite"[\s\S]{0,60}role="status"/, 'PwaUpdateBanner must have both role=status and aria-live=polite');
});

test('PwaUpdateBanner is rendered in the AppContent shell', () => {
  const src = read('App.jsx');
  assert.match(src, /<PwaUpdateBanner\s*\/>/, 'PwaUpdateBanner must be rendered in the app shell');
});

test('RouteSuspenseFallback spinner has role="status" and aria-label', () => {
  const src = read('App.jsx');
  assert.match(src, /spinner-lg"[^/]*role="status"[^/]*aria-label="Loading"/, 'route suspense spinner must have role=status and aria-label=Loading');
});

test('auth loading spinner has role="status" and aria-label', () => {
  const src = read('App.jsx');
  assert.match(src, /spinner-lg"[^/]*role="status"[^/]*aria-label="Loading Daily Ledger"/, 'auth loading spinner must have role=status and aria-label');
});
