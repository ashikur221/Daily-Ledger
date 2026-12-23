import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Installs the browser-global shims + the network double for services/api.js
// BEFORE any production module loads.
import { setHttpHandler, clearHttpHandler } from './harness/setup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SRC = path.resolve(__dirname, '../src');
const read = (rel) => fs.readFileSync(path.join(CLIENT_SRC, rel), 'utf8');

const { listParkedWrites, resolveParkedWrite } = await import('../src/services/recoveryService.js');

/**
 * Batch 4 (F5) — client half of the operator recovery surface.
 *
 * Runtime coverage executes the real `recoveryService` against the harness
 * network double (no HTTP). Source-contract coverage pins the UI guarantees:
 * the recovery panel distinguishes parked-write families, offers only the safe
 * acknowledge action, and shows blocked records without ever auto-applying.
 */

after(() => {
  clearHttpHandler();
});

// ---------------------------------------------------------------------------
// recoveryService — runtime request shape
// ---------------------------------------------------------------------------

test('recoveryService.listParkedWrites GETs the authenticated /recovery/pending endpoint (runtime)', async () => {
  const calls = [];
  setHttpHandler(async ({ method, url }) => {
    calls.push({ method, url });
    return { items: [], summary: { total: 0 } };
  });
  try {
    const data = await listParkedWrites();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'get');
    assert.equal(calls[0].url, '/recovery/pending');
    assert.deepEqual(data, { items: [], summary: { total: 0 } });
  } finally {
    clearHttpHandler();
  }
});

test('recoveryService.resolveParkedWrite POSTs kind/action to the item endpoint (runtime)', async () => {
  const calls = [];
  setHttpHandler(async ({ method, url, body }) => {
    calls.push({ method, url, body });
    return { resolved: true, idempotent: false, kind: body.kind, id: 'abc123' };
  });
  try {
    const res = await resolveParkedWrite({ kind: 'refused_balance_snapshot', id: 'abc123' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'post');
    assert.equal(calls[0].url, '/recovery/pending/abc123/resolve');
    assert.equal(calls[0].body.kind, 'refused_balance_snapshot');
    assert.equal(calls[0].body.action, 'acknowledge', 'the safe action is the default');
    assert.equal(res.resolved, true);
  } finally {
    clearHttpHandler();
  }
});

test('recoveryService.resolveParkedWrite encodes the id in the path (runtime)', async () => {
  const calls = [];
  setHttpHandler(async ({ method, url }) => {
    calls.push({ method, url });
    return {};
  });
  try {
    await resolveParkedWrite({ kind: 'refused_balance_snapshot', id: 'a/b c?d' });
    assert.equal(calls[0].url, `/recovery/pending/${encodeURIComponent('a/b c?d')}/resolve`);
  } finally {
    clearHttpHandler();
  }
});

// ---------------------------------------------------------------------------
// Recovery UI — source contracts
// ---------------------------------------------------------------------------

const PANEL_SRC = read('components/ParkedWritesPanel.jsx');

test('recovery UI distinguishes parked-write families and streams a reason + blocked notice', () => {
  assert.match(PANEL_SRC, /refused_balance_snapshot: 'Refused balance snapshot'/);
  assert.match(PANEL_SRC, /parked_transaction: 'Parked transaction'/);
  assert.match(PANEL_SRC, /PROTOCOL_UPGRADE_REQUIRED/);
  assert.match(PANEL_SRC, /BALANCE_NOT_CLIENT_AUTHORITATIVE/);
  assert.match(PANEL_SRC, /PENDING_LEDGER_REVIEW/);
  assert.match(PANEL_SRC, /Blocked — policy decision required/);
  assert.match(PANEL_SRC, /item\.resolution\?\.blocked === true/);
  assert.match(PANEL_SRC, /item\.resolution\?\.safe === true/);
});

test('recovery UI offers acknowledge only for safe items and never auto-applies', () => {
  // Exactly one resolve call site, and it lives inside the explicit click handler.
  const calls = PANEL_SRC.match(/resolveParkedWrite\(/g) || [];
  assert.equal(calls.length, 1);
  assert.match(PANEL_SRC, /onClick=\{\(\) => handleAcknowledge\(item\)\}/);
  assert.match(PANEL_SRC, /disabled=\{!safe \|\| busyId === item\.id\}/);
  // No effect fires a resolve on its own: the useEffect body (initial load +
  // event listeners) must not contain the resolve call. Scope the check to the
  // effect block so a later click handler cannot masquerade as an auto-apply.
  const effectBlock = PANEL_SRC.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[load\]\);/);
  assert.ok(effectBlock, 'expected a useEffect(..., [load]) block');
  assert.doesNotMatch(effectBlock[0], /resolveParkedWrite\(/);
  // The blocked branch disables its action instead of resolving.
  assert.match(PANEL_SRC, /Cannot resolve here/);
});

test('recovery UI is reachable from Settings and reads through the recovery service', () => {
  assert.match(PANEL_SRC, /from '\.\.\/services\/recoveryService'/);
  assert.match(PANEL_SRC, /listParkedWrites\(\)/);

  const settings = read('pages/SettingsPage.jsx');
  assert.match(settings, /import ParkedWritesPanel from '\.\.\/components\/ParkedWritesPanel'/);
  assert.match(settings, /<ParkedWritesPanel \/>/);
});

test('recovery service never mutates local financial data (read/acknowledge only)', () => {
  const svc = read('services/recoveryService.js');
  assert.doesNotMatch(svc, /localDb|db\./);
  assert.match(svc, /api\.get\('\/recovery\/pending'\)/);
  assert.match(svc, /api\.post\(`\/recovery\/pending\//);
});
