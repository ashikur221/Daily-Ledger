const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/User');
const { login, refreshAccessToken, logout } = require('../controllers/authController');
const { hashToken } = require('../utils/tokenHash');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    cookies: {},
    clearedCookies: [],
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
    clearCookie(name) {
      this.clearedCookies.push(name);
      return this;
    },
  };
}

describe('Stage 1B-2 Real MongoDB Integration Tests', () => {
  let mongod;

  before(async () => {
    // Guard against any accidental production MONGODB_URI usage
    delete process.env.MONGODB_URI;
    process.env.NODE_ENV = 'test';
    process.env.JWT_ACCESS_SECRET = 'integration-test-access-secret';
    process.env.JWT_REFRESH_SECRET = 'integration-test-refresh-secret';

    mongod = await MongoMemoryServer.create();
    const uri = mongod.getUri();
    assert.ok(uri.startsWith('mongodb://127.0.0.1:'), 'Must connect only to local ephemeral MongoDB');
    await mongoose.connect(uri);
  });

  after(async () => {
    try {
      if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
      }
    } finally {
      if (mongod) {
        await mongod.stop();
      }
    }
  });

  beforeEach(async () => {
    await User.deleteMany({});
  });

  it('A. Hashed login persistence: stores SHA-256 hash in sessions, no plaintext in legacy fields', async () => {
    await User.create({
      name: 'Test User',
      email: 'a@example.com',
      passwordHash: 'Password123!',
      role: 'member',
      isActive: true,
      inviteUsed: true,
    });

    const res = makeRes();
    await login({ body: { email: 'a@example.com', password: 'Password123!', rememberMe: false } }, res);
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.refreshToken);

    const dbUser = await User.findOne({ email: 'a@example.com' }).lean();
    assert.equal(dbUser.refreshToken, null);
    assert.deepEqual(dbUser.refreshTokens, []);
    assert.equal(dbUser.sessions.length, 1);
    assert.equal(dbUser.sessions[0].tokenHash, hashToken(res.body.refreshToken));
    assert.equal(dbUser.sessions[0].tokenHash.length, 64);
    assert.equal(dbUser.sessions[0].rm, false);
    const ttlMs = new Date(dbUser.sessions[0].expiresAt).getTime() - new Date(dbUser.sessions[0].updatedAt).getTime();
    assert.equal(ttlMs, 24 * 60 * 60 * 1000);
  });

  it('B & C. Atomic refresh rotation & concurrent refresh recovery against real MongoDB', async () => {
    await User.create({
      name: 'Conc User',
      email: 'conc@example.com',
      passwordHash: 'Password123!',
      role: 'member',
      isActive: true,
      inviteUsed: true,
    });

    const loginRes = makeRes();
    await login({ body: { email: 'conc@example.com', password: 'Password123!', rememberMe: true } }, loginRes);
    const rt1 = loginRes.body.refreshToken;

    const [r1, r2] = [makeRes(), makeRes()];
    await Promise.all([
      refreshAccessToken({ cookies: { refreshToken: rt1 } }, r1),
      refreshAccessToken({ cookies: { refreshToken: rt1 } }, r2),
    ]);

    assert.equal(r1.statusCode, 200);
    assert.equal(r2.statusCode, 200);
    assert.equal(r1.body.refreshToken, r2.body.refreshToken);
    assert.notEqual(r1.body.refreshToken, rt1);

    const dbUser = await User.findOne({ email: 'conc@example.com' }).lean();
    assert.equal(dbUser.sessions.length, 1);
    assert.equal(dbUser.sessions[0].prevTokenHash, hashToken(rt1));
    assert.equal(dbUser.sessions[0].tokenHash, hashToken(r1.body.refreshToken));
    assert.ok(dbUser.sessions[0].graceEncRt);
    assert.equal(dbUser.sessions[0].graceEncRt.includes(r1.body.refreshToken), false);

    // Subsequent grace recovery must not extend expiresAt
    const expBefore = new Date(dbUser.sessions[0].expiresAt).getTime();
    const r3 = makeRes();
    await refreshAccessToken({ cookies: { refreshToken: rt1 } }, r3);
    assert.equal(r3.statusCode, 200);
    assert.equal(r3.body.refreshToken, r1.body.refreshToken);
    const dbUserAfter = await User.findOne({ email: 'conc@example.com' }).lean();
    assert.equal(new Date(dbUserAfter.sessions[0].expiresAt).getTime(), expBefore);
  });

  it('D. Replay isolation: expired grace revokes only matching fid; unknown/invalid tokens safe', async () => {
    await User.create({
      name: 'Replay User',
      email: 'replay@example.com',
      passwordHash: 'Password123!',
      role: 'member',
      isActive: true,
      inviteUsed: true,
    });

    const loginA = makeRes();
    const loginB = makeRes();
    await login({ body: { email: 'replay@example.com', password: 'Password123!', rememberMe: true } }, loginA);
    await login({ body: { email: 'replay@example.com', password: 'Password123!', rememberMe: true } }, loginB);

    const rtA1 = loginA.body.refreshToken;
    const rotA = makeRes();
    await refreshAccessToken({ cookies: { refreshToken: rtA1 } }, rotA);
    assert.equal(rotA.statusCode, 200);

    // Expire grace window for session A in MongoDB
    await User.updateOne(
      { email: 'replay@example.com', 'sessions.prevTokenHash': hashToken(rtA1) },
      { $set: { 'sessions.$.graceExpiresAt': new Date(Date.now() - 5000) } }
    );

    // Unknown/invalid tokens do not revoke anything
    const unknownRt = jwt.sign({ id: '000000000000000000000001', jti: 'unk' }, process.env.JWT_REFRESH_SECRET, { expiresIn: '1d' });
    const unkRes = makeRes();
    await refreshAccessToken({ cookies: { refreshToken: unknownRt } }, unkRes);
    assert.equal(unkRes.statusCode, 401);

    // Replay rtA1 -> revokes ONLY session A, session B remains intact
    const replayRes = makeRes();
    await refreshAccessToken({ cookies: { refreshToken: rtA1 } }, replayRes);
    assert.equal(replayRes.statusCode, 401);

    const dbUser = await User.findOne({ email: 'replay@example.com' }).lean();
    assert.equal(dbUser.sessions.length, 1);
    assert.equal(dbUser.sessions[0].tokenHash, hashToken(loginB.body.refreshToken));
  });

  it('E. Per-session logout removes only matching session and repeated logout is safe', async () => {
    await User.create({
      name: 'Logout User',
      email: 'logout@example.com',
      passwordHash: 'Password123!',
      role: 'member',
      isActive: true,
      inviteUsed: true,
    });

    const loginA = makeRes();
    const loginB = makeRes();
    await login({ body: { email: 'logout@example.com', password: 'Password123!', rememberMe: true } }, loginA);
    await login({ body: { email: 'logout@example.com', password: 'Password123!', rememberMe: true } }, loginB);

    const outA = makeRes();
    await logout({ cookies: { refreshToken: loginA.body.refreshToken } }, outA);
    assert.equal(outA.statusCode, 200);
    assert.deepEqual(outA.clearedCookies, ['refreshToken']);

    const outRepeat = makeRes();
    await logout({ cookies: { refreshToken: loginA.body.refreshToken } }, outRepeat);
    assert.equal(outRepeat.statusCode, 200);

    const dbUser = await User.findOne({ email: 'logout@example.com' }).lean();
    assert.equal(dbUser.sessions.length, 1);
    assert.equal(dbUser.sessions[0].tokenHash, hashToken(loginB.body.refreshToken));
  });

  it('F. Session cap: enforces 10 active limit, prunes only expired sessions, never evicts active', async () => {
    const now = Date.now();
    const active9 = Array.from({ length: 9 }, (_, i) => ({
      fid: `fid-act-${i}`,
      tokenHash: hashToken(`act-${i}`),
      rm: true,
      updatedAt: new Date(now - 10000),
      expiresAt: new Date(now + 86400000),
    }));
    const expired1 = {
      fid: 'fid-exp-0',
      tokenHash: hashToken('exp-0'),
      rm: false,
      updatedAt: new Date(now - 200000),
      expiresAt: new Date(now - 1000),
    };

    await User.create({
      name: 'Cap User',
      email: 'cap@example.com',
      passwordHash: 'Password123!',
      role: 'member',
      isActive: true,
      inviteUsed: true,
      sessions: [...active9, expired1],
    });

    // 1. Expired session is pruned, 10th active session succeeds
    const okRes = makeRes();
    await login({ body: { email: 'cap@example.com', password: 'Password123!', rememberMe: true } }, okRes);
    assert.equal(okRes.statusCode, 200);

    // 2. 11th active session rejected with 409 MAX_SESSIONS_REACHED; all 10 active preserved
    const capRes = makeRes();
    await login({ body: { email: 'cap@example.com', password: 'Password123!', rememberMe: true } }, capRes);
    assert.equal(capRes.statusCode, 409);
    assert.equal(capRes.body.code, 'MAX_SESSIONS_REACHED');

    const dbUser = await User.findOne({ email: 'cap@example.com' }).lean();
    assert.equal(dbUser.sessions.length, 10);
    assert.equal(dbUser.sessions.some((s) => s.fid === 'fid-exp-0'), false);
  });
});
