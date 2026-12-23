import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '../src');

/**
 * Roadmap Phase 5C — Reports Page & Routing.
 *
 * The roadmap item ("Review and restore a clear, functional reports
 * experience.") had one confirmed gap: a fully-built `ReportsPage.jsx` existed
 * but was **orphaned** — nothing imported it and `/reports` silently redirected
 * to `/ai`, so the reports experience was unreachable. The fix is route wiring
 * plus discoverability only; no page redesign.
 *
 * These are source-contract assertions in the established style of
 * batch5bExpenseAddCta.test.js: the app shell pulls in Dexie, the auth context
 * and the network client and so cannot be rendered in the lightweight jsdom
 * harness, so the wiring is pinned against the real source.
 */

const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');

test('App.jsx lazy-imports ReportsPage', () => {
  const src = read('App.jsx');
  assert.match(src, /React\.lazy\(\(\) => import\('\.\/pages\/ReportsPage'\)\)/);
});

test('App.jsx routes /reports to ReportsPage instead of redirecting to /ai', () => {
  const src = read('App.jsx');
  assert.ok(
    src.includes('<Route path="/reports" element={<ReportsPage />} />'),
    '/reports must render <ReportsPage />'
  );
  assert.doesNotMatch(
    src,
    /path="\/reports"[^>]*<Navigate/,
    '/reports must no longer redirect (reports experience is reachable)'
  );
});

test('App.jsx exposes a discoverable /reports navigation entry (desktop + mobile)', () => {
  const src = read('App.jsx');
  // Defined + reachable from both the desktop nav and the mobile drawer.
  const refs = src.split('to="/reports"').length - 1;
  assert.ok(refs >= 2, 'both the desktop nav and the mobile drawer must link to /reports');
  assert.match(src, />Reports</, 'desktop nav must label the entry "Reports"');
});

test('PageTransition knows /reports as a first-class route', () => {
  const src = read('components/PageTransition.jsx');
  assert.match(src, /'\/reports':\s*\d+/, 'ROUTE_ORDER must include /reports');
});

test('ReportsPage remains a functional default-exported component', () => {
  const src = read('pages/ReportsPage.jsx');
  assert.match(src, /export default function ReportsPage\(/);
  assert.match(src, /Spending insights/, 'the restored page keeps its insights content');
});
