const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const User = require('../models/User');
const { register, login, refreshAccessToken } = require('../controllers/authController');
const { hashToken } = require('../utils/tokenHash');

function makeRes() {
  return {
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
}

test('normal hashed refresh rotation updates tokenHash/prevTokenHash and preserves 1d and 90d rm', async () => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';

  const origFindById = User.findById;
  const origFindOneAndUpdate = User.findOneAndUpdate;

  const rt1d = jwt.sign({ id: 'u1' }, process.env.JWT_REFRESH_SECRET, { expiresIn: '1d' });
  const rt90d = jwt.sign({ id: 'u1' }, process.env.JWT_REFRESH_SECRET, { expiresIn: '90d' });
  const unrelatedSession = {
    fid: 'fid-other',
    tokenHash: hashToken('other-rt'),
    rm: true,
    expiresAt: new Date(Date.now() + 90 * 86400 * 1000),
  };

  const dbUser = {
    _id: 'u1',
    sessions: [
      { fid: 'fid-1d', tokenHash: hashToken(rt1d), prevTokenHash: null, rm: false, expiresAt: new Date(Date.now() + 86400 * 1000) },
      { fid: 'fid-90d', tokenHash: hashToken(rt90d), prevTokenHash: null, rm: true, expiresAt: new Date(Date.now() + 90 * 86400 * 1000) },
      unrelatedSession,
    ],
  };

  User.findById = async () => dbUser;
  User.findOneAndUpdate = async (filter, update) => {
    const { fid, tokenHash } = filter.sessions.$elemMatch;
    const target = dbUser.sessions.find((s) => s.fid === fid && s.tokenHash === tokenHash);
    if (!target) return null;
    target.prevTokenHash = update.$set['sessions.$.prevTokenHash'];
    target.tokenHash = update.$set['sessions.$.tokenHash'];
    target.graceEncRt = update.$set['sessions.$.graceEncRt'];
    target.graceExpiresAt = update.$set['sessions.$.graceExpiresAt'];
    target.updatedAt = update.$set['sessions.$.updatedAt'];
    target.expiresAt = update.$set['sessions.$.expiresAt'];
    return dbUser;
  };

  try {
    // 1. Rotate 1d session
    const res1d = makeRes();
    await refreshAccessToken({ cookies: { refreshToken: rt1d } }, res1d);
    assert.equal(res1d.statusCode, 200);
    assert.ok(res1d.body.accessToken);
    assert.notEqual(res1d.body.refreshToken, rt1d);
    const s1d = dbUser.sessions.find((s) => s.fid === 'fid-1d');
    assert.equal(s1d.prevTokenHash, hashToken(rt1d));
    assert.equal(s1d.tokenHash, hashToken(res1d.body.refreshToken));
    assert.equal(s1d.expiresAt.getTime() - s1d.updatedAt.getTime(), 24 * 60 * 60 * 1000);

    // 2. Rotate 90d session
    const res90d = makeRes();
    await refreshAccessToken({ cookies: { refreshToken: rt90d } }, res90d);
    assert.equal(res90d.statusCode, 200);
    const s90d = dbUser.sessions.find((s) => s.fid === 'fid-90d');
    assert.equal(s90d.prevTokenHash, hashToken(rt90d));
    assert.equal(s90d.tokenHash, hashToken(res90d.body.refreshToken));
    assert.equal(s90d.expiresAt.getTime() - s90d.updatedAt.getTime(), 90 * 24 * 60 * 60 * 1000);

    // 3. Unrelated session untouched
    assert.equal(dbUser.sessions.find((s) => s.fid === 'fid-other').tokenHash, hashToken('other-rt'));
  } finally {
    User.findById = origFindById;
    User.findOneAndUpdate = origFindOneAndUpdate;
  }
});

test('concurrent hashed refresh requests commit once and both recover identical replacement token', async () => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';

  const origFindById = User.findById;
  const origFindOneAndUpdate = User.findOneAndUpdate;

  const rt1 = jwt.sign({ id: 'u1' }, process.env.JWT_REFRESH_SECRET, { expiresIn: '90d' });
  const dbUser = {
    _id: 'u1',
    sessions: [
      { fid: 'fid-conc', tokenHash: hashToken(rt1), prevTokenHash: null, rm: true, expiresAt: new Date(Date.now() + 90 * 86400 * 1000) },
    ],
  };

  let rotationCount = 0;
  User.findById = async () => dbUser;
  User.findOneAndUpdate = async (filter, update) => {
    const { fid, tokenHash } = filter.sessions.$elemMatch;
    const target = dbUser.sessions.find((s) => s.fid === fid && s.tokenHash === tokenHash);
    if (!target) return null;
    rotationCount += 1;
    target.prevTokenHash = update.$set['sessions.$.prevTokenHash'];
    target.tokenHash = update.$set['sessions.$.tokenHash'];
    target.graceEncRt = update.$set['sessions.$.graceEncRt'];
    target.graceExpiresAt = update.$set['sessions.$.graceExpiresAt'];
    target.updatedAt = update.$set['sessions.$.updatedAt'];
    target.expiresAt = update.$set['sessions.$.expiresAt'];
    return dbUser;
  };

  try {
    const [r1, r2] = [makeRes(), makeRes()];
    await Promise.all([
      refreshAccessToken({ cookies: { refreshToken: rt1 } }, r1),
      refreshAccessToken({ cookies: { refreshToken: rt1 } }, r2),
    ]);
    assert.equal(r1.statusCode, 200);
    assert.equal(r2.statusCode, 200);
    assert.equal(r1.body.refreshToken, r2.body.refreshToken);
    assert.equal(rotationCount, 1);
    assert.equal(dbUser.sessions.length, 1);
  } finally {
    User.findById = origFindById;
    User.findOneAndUpdate = origFindOneAndUpdate;
  }
});

test('refresh failure handling: invalid/expired JWT, unknown session, expired grace, tampered graceEncRt', async () => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';

  const origFindById = User.findById;

  const badSig = jwt.sign({ id: 'u1' }, 'wrong-secret', { expiresIn: '1d' });
  const expiredJwt = jwt.sign({ id: 'u1', exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_REFRESH_SECRET);
  const oldRt = jwt.sign({ id: 'u1' }, process.env.JWT_REFRESH_SECRET, { expiresIn: '1d' });
  const unknownRt = jwt.sign({ id: 'u1' }, process.env.JWT_REFRESH_SECRET, { expiresIn: '1d' });

  const dbUser = {
    _id: 'u1',
    sessions: [
      {
        fid: 'fid-exp-grace',
        tokenHash: hashToken('newer-rt'),
        prevTokenHash: hashToken(oldRt),
        graceEncRt: 'bad:tag:ct',
        graceExpiresAt: new Date(Date.now() - 1000), // expired grace
        rm: false,
        expiresAt: new Date(Date.now() + 86400 * 1000),
      },
    ],
  };
  User.findById = async () => dbUser;

  try {
    for (const tok of [badSig, expiredJwt, unknownRt, oldRt]) {
      const res = makeRes();
      await refreshAccessToken({ cookies: { refreshToken: tok } }, res);
      assert.equal(res.statusCode, 401);
    }

    // Valid graceExpiresAt but tampered graceEncRt -> 401
    dbUser.sessions[0].graceExpiresAt = new Date(Date.now() + 30000);
    const tamperedRes = makeRes();
    await refreshAccessToken({ cookies: { refreshToken: oldRt } }, tamperedRes);
    assert.equal(tamperedRes.statusCode, 401);
  } finally {
    User.findById = origFindById;
  }
});

test('Batch 2 gap coverage: register hashes token, concurrent 9->10 login cap, 90d legacy rm inference', async () => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
  process.env.LEGACY_REFRESH_CUTOFF_ISO = '2030-01-01T00:00:00.000Z';

  const origFindOne = User.findOne;
  const origFindById = User.findById;
  const origUpdateOne = User.updateOne;
  const origFindOneAndUpdate = User.findOneAndUpdate;

  // 1. Register stores hashed session
  let regSession = null;
  User.findOne = async () => ({
    _id: 'u-reg',
    email: 'reg@example.com',
    isActive: true,
    inviteUsed: false,
    role: 'member',
    save: async () => {},
    comparePassword: async () => true,
  });
  User.updateOne = async () => ({ modifiedCount: 0 });
  User.findOneAndUpdate = async (_f, u) => {
    regSession = u.$push.sessions;
    return { _id: 'u-reg', email: 'reg@example.com', sessions: [regSession] };
  };

  try {
    const regRes = makeRes();
    await register({ body: { name: 'Reg', email: 'reg@example.com', password: 'Password123', inviteToken: 'inv-1' } }, regRes);
    assert.equal(regRes.statusCode, 201);
    assert.ok(regSession.tokenHash);
    assert.equal(regSession.tokenHash.length, 64);

    // 2. Concurrent login cap: 9 existing -> 1 succeeds, 1 gets 409
    let count = 9;
    User.findOne = async () => ({
      _id: 'u-cap',
      email: 'cap@example.com',
      isActive: true,
      inviteUsed: true,
      role: 'member',
      comparePassword: async () => true,
    });
    User.findOneAndUpdate = async (_f, u) => {
      if (count >= 10) return null;
      count += 1;
      return { _id: 'u-cap', email: 'cap@example.com', sessions: [u.$push.sessions] };
    };
    const [c1, c2] = [makeRes(), makeRes()];
    await Promise.all([
      login({ body: { email: 'cap@example.com', password: 'pw', rememberMe: true } }, c1),
      login({ body: { email: 'cap@example.com', password: 'pw', rememberMe: true } }, c2),
    ]);
    const codes = [c1.statusCode, c2.statusCode].sort();
    assert.deepEqual(codes, [200, 409]);

    // 3. 90d legacy rm inference
    const nowSec = Math.floor(Date.now() / 1000);
    const legacy90d = jwt.sign({ id: 'u-leg90', iat: nowSec, exp: nowSec + 90 * 86400 }, process.env.JWT_REFRESH_SECRET);
    const legUser = { _id: 'u-leg90', refreshToken: legacy90d, refreshTokens: [legacy90d], sessions: [] };
    User.findById = async () => legUser;
    User.findOneAndUpdate = async (_f, u) => {
      legUser.sessions.push(u.$push.sessions);
      return legUser;
    };
    const legRes = makeRes();
    await refreshAccessToken({ cookies: { refreshToken: legacy90d } }, legRes);
    assert.equal(legRes.statusCode, 200);
    assert.equal(legUser.sessions[0].rm, true);
  } finally {
    User.findOne = origFindOne;
    User.findById = origFindById;
    User.updateOne = origUpdateOne;
    User.findOneAndUpdate = origFindOneAndUpdate;
    delete process.env.LEGACY_REFRESH_CUTOFF_ISO;
  }
});
