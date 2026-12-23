import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '../src');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');

/**
 * Roadmap Phase 5G — Settings Consolidation & Vault Improvements.
 *
 * Confirmed gap: the Vault had a Lock button but no way to change the
 * Master PIN. All other vault safety controls (lock, unlock, AES-256-GCM
 * encrypt/decrypt, session persistence) already existed and were correct.
 *
 * Fix: added a Change Master PIN flow to ProductivityPage (vault tab,
 * when unlocked) — verifies current PIN, re-encrypts all vault items under
 * the new PIN using the existing encryptSecret/decryptSecret utilities, and
 * updates the in-session masterPin. No new crypto library; reuses existing
 * security architecture.
 */

test('ProductivityPage has showChangePinModal and changePinForm state', () => {
  const src = read('pages/ProductivityPage.jsx');
  assert.match(src, /showChangePinModal/, 'must declare showChangePinModal state');
  assert.match(src, /changePinForm/, 'must declare changePinForm state');
  assert.match(src, /isChangingPin/, 'must declare isChangingPin state');
});

test('ProductivityPage defines handleChangeMasterPin handler', () => {
  const src = read('pages/ProductivityPage.jsx');
  assert.match(src, /const handleChangeMasterPin\s*=\s*async/, 'must define handleChangeMasterPin');
});

test('handleChangeMasterPin validates current PIN against masterPin', () => {
  const src = read('pages/ProductivityPage.jsx');
  assert.match(src, /currentPin\s*!==\s*masterPin/, 'must reject wrong current PIN');
});

test('handleChangeMasterPin re-encrypts vault items with new PIN', () => {
  const src = read('pages/ProductivityPage.jsx');
  assert.match(src, /encryptSecret\(JSON\.stringify\(existing\),\s*newPin\)/, 'must re-encrypt each item with the new PIN');
  assert.match(src, /setMasterPin\(newPin\)/, 'must update the in-session masterPin after re-encryption');
});

test('handleChangeMasterPin uses a Dexie transaction for atomic writes (no partial state)', () => {
  const src = read('pages/ProductivityPage.jsx');
  assert.match(src, /db\.transaction\(\s*['"]rw['"]/, 'must write inside a Dexie read-write transaction');
  // setMasterPin must come AFTER the transaction block, not inside it
  const txIdx = src.indexOf("db.transaction('rw'");
  const setPinIdx = src.indexOf('setMasterPin(newPin)');
  assert.ok(setPinIdx > txIdx, 'setMasterPin(newPin) must come after the Dexie transaction');
});

test('handleChangeMasterPin validates new PIN length and confirmation match', () => {
  const src = read('pages/ProductivityPage.jsx');
  assert.match(src, /newPin\.length\s*<\s*4/, 'must enforce minimum PIN length');
  assert.match(src, /newPin\s*!==\s*confirmPin/, 'must check new PIN matches confirmation');
});

test('ProductivityPage renders a Change PIN button when vault is unlocked', () => {
  const src = read('pages/ProductivityPage.jsx');
  assert.match(src, /setShowChangePinModal\(true\)/, 'must have a button that opens the Change PIN modal');
  assert.match(src, />Change PIN</, 'button must be labelled "Change PIN"');
});

test('ProductivityPage renders a Change Master PIN modal with three PIN fields', () => {
  const src = read('pages/ProductivityPage.jsx');
  assert.match(src, /vault-current-pin/, 'modal must have a current PIN input');
  assert.match(src, /vault-new-pin/, 'modal must have a new PIN input');
  assert.match(src, /vault-confirm-pin/, 'modal must have a confirm PIN input');
  assert.match(src, /onSubmit=\{handleChangeMasterPin\}/, 'form must submit to handleChangeMasterPin');
});

test('Lock Vault button still exists alongside Change PIN button', () => {
  const src = read('pages/ProductivityPage.jsx');
  assert.match(src, />Lock Vault</, 'Lock Vault button must still be present');
  assert.match(src, /lockVault\(\)/, 'lockVault() must still be called');
});
