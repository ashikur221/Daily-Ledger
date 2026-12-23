import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SETTINGS = path.resolve(__dirname, '../src/pages/SettingsPage.jsx');

/**
 * Phase 3B — restore client contract.
 *
 * The server restore endpoint is strict: it accepts `{ backup, mode, confirm }`
 * where `backup` is a complete `daily-ledger-backup` envelope, and it refuses
 * anything else with `MISSING_BACKUP` / `INVALID_BACKUP`. These assertions pin
 * the client to that contract so the page can never silently drift back to the
 * legacy `{ transactions, accounts, tools }` payload, which the server rejects.
 */
test('SettingsPage restore posts the authoritative { backup, mode, confirm } envelope', () => {
  const src = fs.readFileSync(SETTINGS, 'utf8');

  // Targets the restore endpoint…
  assert.match(src, /api\.post\(\s*'\/backup\/import'/, 'must post to /backup/import');

  // …with the full envelope as `backup`, the chosen `mode`, and an explicit
  // `confirm` flag (required by the server for destructive replace).
  assert.match(src, /backup:\s*json/, 'the whole parsed envelope is sent as `backup`');
  assert.match(src, /mode:\s*importMode/, 'the selected mode is sent');
  assert.match(src, /confirm:\s*isReplace/, 'replace is gated behind an explicit confirm flag');

  // The legacy payload keys must be gone — the server no longer reads them.
  assert.doesNotMatch(
    src,
    /api\.post\(\s*'\/backup\/import',\s*\{\s*transactions,/,
    'the legacy { transactions, accounts, tools } payload must not be sent'
  );
});

test('SettingsPage refuses a file that is not a daily-ledger-backup envelope', () => {
  const src = fs.readFileSync(SETTINGS, 'utf8');
  assert.match(src, /json\.format !== 'daily-ledger-backup'/, 'the envelope format marker is required');
});

test('SettingsPage surfaces explicit per-record restore outcomes', () => {
  const src = fs.readFileSync(SETTINGS, 'utf8');
  assert.match(src, /outcome\.totals/, 'the server outcome totals are surfaced to the user');
  assert.match(src, /t\.inserted/, 'inserted count is reported');
  assert.match(src, /t\.skippedNewer/, 'records left untouched are reported');
});
