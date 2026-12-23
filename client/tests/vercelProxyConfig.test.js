import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = path.resolve(__dirname, '..');

test('client/vercel.json proxies /api/(.*) to Render backend before SPA fallback', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(CLIENT_DIR, 'vercel.json'), 'utf8'));
  const apiIdx = cfg.rewrites.findIndex((r) => r.source === '/api/(.*)');
  const spaIdx = cfg.rewrites.findIndex((r) => r.source === '/(.*)');
  assert.notEqual(apiIdx, -1);
  assert.notEqual(spaIdx, -1);
  assert.ok(apiIdx < spaIdx, '/api/(.*) rewrite must precede /(.*) SPA fallback');
  assert.equal(cfg.rewrites[apiIdx].destination, 'https://daily-ledger-ovy7.onrender.com/api/$1');
});

test('client/src/services/api.js defaults BASE_URL to /api in production', () => {
  const src = fs.readFileSync(path.join(CLIENT_DIR, 'src/services/api.js'), 'utf8');
  assert.match(src, /import\.meta\.env\.PROD\s*\?\s*'\/api'\s*:\s*'http:\/\/localhost:5000\/api'/);
});
