const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const User = require('../models/User');
const { login, refreshAccessToken } = require('../controllers/authController');
const { hashToken } = require('../utils/tokenHash');

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    cookies: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
    cookie(name, val, opts) {
      this.cookies[name] = { val, opts };
      return this;
    },
  };
  return res;
}

test('login stores SHA-256 session hash (never plaintext) and sets 1d vs 90d expiresAt', async () => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';

  const origFindOne = User.findOne;
  const origUpdateOne = User.updateOne;
  const origFindOneAndUpdate = User.findOneAndUpdate;

  let capturedPush = null;
  User.findOne = async () => ({
    _id: '507f1f77bcf86cd799439021',
    email: 'u@example.com',
    isActive: true,
    inviteUsed: true,
    role: 'member',
    comparePassword: async () => true,
  });
  User.updateOne = async () => ({ modifiedCount: 0 });
  User.findOneAndUpdate = async (_filter, update) => {
    capturedPush = update.$push.sessions;
    return { _id: '507f1f77bcf86cd799439021', email: 'u@example.com', sessions: [capturedPush] };
  };

  try {
    // 1. rememberMe = false (1d)
    const res1d = makeRes();
    await login({ body: { email: 'u@example.com', password: 'pw', rememberMe: false } }, res1d);
    assert.equal(res1d.statusCode, 200);
    assert.equal(res1d.body.refreshToken, undefined);
    assert.equal(capturedPush.rm, false);
    assert.equal(capturedPush.tokenHash, hashToken(res1d.cookies.refreshToken.val));
    assert.notEqual(capturedPush.tokenHash, res1d.cookies.refreshToken.val);
    const diff1d = capturedPush.expiresAt.getTime() - capturedPush.updatedAt.getTime();
    assert.equal(diff1d, 24 * 60 * 60 * 1000);

    // 2. rememberMe = true (90d)
    const res90d = makeRes();
    await login({ body: { email: 'u@example.com', password: 'pw', rememberMe: true } }, res90d);
    assert.equal(res90d.statusCode, 200);
    assert.equal(capturedPush.rm, true);
    const diff90d = capturedPush.expiresAt.getTime() - capturedPush.updatedAt.getTime();
    assert.equal(diff90d, 90 * 24 * 60 * 60 * 1000);
  } finally {
    User.findOne = origFindOne;
    User.updateOne = origUpdateOne;
    User.findOneAndUpdate = origFindOneAndUpdate;
  }
});

test('login returns 409 MAX_SESSIONS_REACHED when 10 active sessions exist', async () => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';

  const origFindOne = User.findOne;
  const origUpdateOne = User.updateOne;
  const origFindOneAndUpdate = User.findOneAndUpdate;

  User.findOne = async () => ({
    _id: '507f1f77bcf86cd799439022',
    email: 'full@example.com',
    isActive: true,
    inviteUsed: true,
    role: 'member',
    comparePassword: async () => true,
  });
  User.updateOne = async () => ({ modifiedCount: 0 });
  User.findOneAndUpdate = async () => null;

  try {
    const res = makeRes();
    await login({ body: { email: 'full@example.com', password: 'pw', rememberMe: true } }, res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'MAX_SESSIONS_REACHED');
  } finally {
    User.findOne = origFindOne;
    User.updateOne = origUpdateOne;
    User.findOneAndUpdate = origFindOneAndUpdate;
  }
});

test('legacy refresh migration: infers 1d/90d rm, enforces cutoff, preserves other devices, and handles concurrency', async () => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
  process.env.LEGACY_REFRESH_CUTOFF_ISO = '2030-01-01T00:00:00.000Z';

  const origFindById = User.findById;
  const origUpdateOne = User.updateOne;
  const origFindOneAndUpdate = User.findOneAndUpdate;

  const nowSec = Math.floor(Date.now() / 1000);
  const legacy1d = jwt.sign({ id: 'u1', iat: nowSec, exp: nowSec + 86400 }, process.env.JWT_REFRESH_SECRET);
  const legacyBadTtl = jwt.sign({ id: 'u1', iat: nowSec, exp: nowSec + 30 * 86400 }, process.env.JWT_REFRESH_SECRET);
  const otherDeviceRt = 'other-device-legacy-rt';

  const dbUser = {
    _id: 'u1',
    refreshToken: legacy1d,
    refreshTokens: [legacy1d, otherDeviceRt],
    sessions: [],
  };

  User.findById = async () => dbUser;
  User.updateOne = async () => ({ modifiedCount: 0 });
  User.findOneAndUpdate = async (_filter, update) => {
    if (!dbUser.refreshTokens.includes(legacy1d)) return null;
    dbUser.refreshTokens = dbUser.refreshTokens.filter((t) => t !== update.$pull.refreshTokens);
    if (update.$set?.refreshToken === null) dbUser.refreshToken = null;
    dbUser.sessions.push(update.$push.sessions);
    return dbUser;
  };

  try {
    // 1. Unexpected TTL rejected
    const badRes = makeRes();
    await refreshAccessToken({ cookies: { refreshToken: legacyBadTtl } }, badRes);
    assert.equal(badRes.statusCode, 401);

    // 2. Concurrent migration: two requests with same legacy1d
    const [r1, r2] = [makeRes(), makeRes()];
    await Promise.all([
      refreshAccessToken({ cookies: { refreshToken: legacy1d } }, r1),
      refreshAccessToken({ cookies: { refreshToken: legacy1d } }, r2),
    ]);
    assert.equal(r1.statusCode, 200);
    assert.equal(r2.statusCode, 200);
    assert.equal(r1.body.refreshToken, r2.body.refreshToken);
    assert.equal(dbUser.sessions.length, 1);
    assert.equal(dbUser.sessions[0].rm, false);
    assert.deepEqual(dbUser.refreshTokens, [otherDeviceRt]);

    // 3. Post-cutoff legacy token rejected
    process.env.LEGACY_REFRESH_CUTOFF_ISO = '2020-01-01T00:00:00.000Z';
    dbUser.refreshTokens.push(legacyBadTtl);
    const legacyPostCutoff = jwt.sign({ id: 'u1', iat: nowSec, exp: nowSec + 90 * 86400 }, process.env.JWT_REFRESH_SECRET);
    dbUser.refreshTokens.push(legacyPostCutoff);
    const cutoffRes = makeRes();
    await refreshAccessToken({ cookies: { refreshToken: legacyPostCutoff } }, cutoffRes);
    assert.equal(cutoffRes.statusCode, 401);
  } finally {
    User.findById = origFindById;
    User.updateOne = origUpdateOne;
    User.findOneAndUpdate = origFindOneAndUpdate;
    delete process.env.LEGACY_REFRESH_CUTOFF_ISO;
  }
});

test('LOW-2: login does not log password-match result to console', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.resolve(__dirname, '../controllers/authController.js'), 'utf8');
  assert.doesNotMatch(src, /Password match result/);
});
