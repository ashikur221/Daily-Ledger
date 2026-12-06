const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const { parseAllowedOrigins, createCorsOptions, configureTrustProxy } = require('../config/corsAndProxy');

function requestApp(app, { method = 'GET', path = '/test', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const req = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          server.close(() => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
      });
      req.on('error', (err) => server.close(() => reject(err)));
      req.end();
    });
  });
}

test('configureTrustProxy enables single-hop trust in production only', () => {
  const prodApp = express();
  configureTrustProxy(prodApp, 'production');
  assert.equal(prodApp.get('trust proxy'), 1);

  const devApp = express();
  configureTrustProxy(devApp, 'development');
  assert.equal(devApp.get('trust proxy'), false);
});

test('production trust proxy=1 resolves rightmost client IP and resists X-Forwarded-For spoofing', async () => {
  const app = express();
  configureTrustProxy(app, 'production');
  app.use(rateLimit({ windowMs: 60000, max: 5, standardHeaders: true, legacyHeaders: false }));
  app.get('/ip', (req, res) => res.json({ ip: req.ip }));

  // Render appends the real client IP as the rightmost hop; spoofed leftmost IP is ignored
  const res = await requestApp(app, {
    path: '/ip',
    headers: { 'X-Forwarded-For': '198.51.100.99, 203.0.113.42' },
  });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).ip, '203.0.113.42');
});

test('development trust proxy=false ignores X-Forwarded-For', async () => {
  const app = express();
  configureTrustProxy(app, 'development');
  app.get('/ip', (req, res) => res.json({ ip: req.ip }));

  const res = await requestApp(app, {
    path: '/ip',
    headers: { 'X-Forwarded-For': '198.51.100.99' },
  });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).ip, '127.0.0.1');
});

test('parseAllowedOrigins supports comma-separated origins, trims, normalizes, and rejects wildcards/malformed', () => {
  const list = parseAllowedOrigins(
    ' https://daily-ledger-theta-lemon.vercel.app/ , http://localhost:5173 , *, https://*.vercel.app, not-a-url, ftp://bad.example ',
    'production'
  );
  assert.deepEqual(list, ['https://daily-ledger-theta-lemon.vercel.app', 'http://localhost:5173']);

  assert.deepEqual(parseAllowedOrigins('', 'development'), ['http://localhost:5173']);
  assert.deepEqual(parseAllowedOrigins('', 'production'), []);
});

test('CORS allows exact configured origins with credentials and blocks unlisted/similar origins', async () => {
  const app = express();
  const allowed = parseAllowedOrigins('https://daily-ledger-theta-lemon.vercel.app,http://localhost:5173', 'production');
  app.use(cors(createCorsOptions(allowed)));
  app.get('/ping', (req, res) => res.json({ ok: true }));

  // 1. Exact allowed origin
  const okRes = await requestApp(app, {
    path: '/ping',
    headers: { Origin: 'https://daily-ledger-theta-lemon.vercel.app' },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers['access-control-allow-origin'], 'https://daily-ledger-theta-lemon.vercel.app');
  assert.equal(okRes.headers['access-control-allow-credentials'], 'true');

  // 2. Second allowed origin
  const devRes = await requestApp(app, {
    path: '/ping',
    headers: { Origin: 'http://localhost:5173' },
  });
  assert.equal(devRes.headers['access-control-allow-origin'], 'http://localhost:5173');
  assert.equal(devRes.headers['access-control-allow-credentials'], 'true');

  // 3. Unlisted origin
  const badRes = await requestApp(app, {
    path: '/ping',
    headers: { Origin: 'https://evil.example.com' },
  });
  assert.equal(badRes.headers['access-control-allow-origin'], undefined);
  assert.equal(badRes.headers['access-control-allow-credentials'], undefined);

  // 4. Similar/subdomain spoofing origin
  const spoofRes = await requestApp(app, {
    path: '/ping',
    headers: { Origin: 'https://daily-ledger-theta-lemon.vercel.app.evil.com' },
  });
  assert.equal(spoofRes.headers['access-control-allow-origin'], undefined);
  assert.equal(spoofRes.headers['access-control-allow-credentials'], undefined);

  // 5. OPTIONS preflight for allowed origin
  const preflightOk = await requestApp(app, {
    method: 'OPTIONS',
    path: '/ping',
    headers: {
      Origin: 'https://daily-ledger-theta-lemon.vercel.app',
      'Access-Control-Request-Method': 'POST',
    },
  });
  assert.equal(preflightOk.status, 204);
  assert.equal(preflightOk.headers['access-control-allow-origin'], 'https://daily-ledger-theta-lemon.vercel.app');
  assert.equal(preflightOk.headers['access-control-allow-credentials'], 'true');

  // 6. Requests without Origin header (server-to-server / CLI)
  const noOriginRes = await requestApp(app, { path: '/ping' });
  assert.equal(noOriginRes.status, 200);
  assert.equal(noOriginRes.headers['access-control-allow-origin'], undefined);
});
