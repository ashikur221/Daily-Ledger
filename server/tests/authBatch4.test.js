const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const User = require('../models/User');
const { logout, refreshAccessToken } = require('../controllers/authController');
const { hashToken, resolveGraceWrappingKey, encryptGraceToken } = require('../utils/tokenHash');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    clearedCookies: [],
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
    clearCookie(name) {
      this.clearedCookies.push(name);
      return this;
    },
  };
}

test('logout removes only matching hashed session or legacy token and preserves other devices', async () => {
  const origUpdateMany = User.updateMany;

  const rtDeviceA = 'device-a-refresh-token';
  const rtDeviceB = 'device-b-refresh-token';
  const legacyA = 'legacy-a-token';
  const legacyB = 'legacy-b-token';

  const dbUser = {
    refreshToken: legacyA,
    refreshTokens: [legacyA, legacyB],
    sessions: [
      { fid: 'fid-a', tokenHash: hashToken(rtDeviceA), prevTokenHash: null },
      { fid: 'fid-b', tokenHash: hashToken(rtDeviceB), prevTokenHash: null },
    ],
  };

  User.updateMany = async (_filter, update) => {
    if (update.$pull) {
      if (update.$pull.sessions) {
        const conds = update.$pull.sessions.$or;
        const th = conds[0].tokenHash;
        dbUser.sessions = dbUser.sessions.filter((s) => s.tokenHash !== th && s.prevTokenHash !== th);
      }
      if (update.$pull.refreshTokens) {
        dbUser.refreshTokens = dbUser.refreshTokens.filter((t) => t !== update.$pull.refreshTokens);
      }
    }
    if (update.$set?.refreshToken === null && dbUser.refreshToken === _filter.refreshToken) {
      dbUser.refreshToken = null;
    }
    return { modifiedCount: 1 };
  };

  try {
    // 1. Hashed session logout
    const resA = makeRes();
    await logout({ cookies: { refreshToken: rtDeviceA } }, resA);
    assert.equal(resA.statusCode, 200);
    assert.deepEqual(resA.clearedCookies, ['refreshToken']);
    assert.deepEqual(dbUser.sessions.map((s) => s.fid), ['fid-b']);

    // 2. Repeated logout is safe
    const resRepeat = makeRes();
    await logout({ cookies: { refreshToken: rtDeviceA } }, resRepeat);
    assert.equal(resRepeat.statusCode, 200);
    assert.deepEqual(dbUser.sessions.map((s) => s.fid), ['fid-b']);

    // 3. Legacy logout removes only legacyA
    const resLegacy = makeRes();
    await logout({ cookies: { refreshToken: legacyA } }, resLegacy);
    assert.equal(resLegacy.statusCode, 200);
    assert.equal(dbUser.refreshToken, null);
    assert.deepEqual(dbUser.refreshTokens, [legacyB]);

    // 4. Missing token does not revoke anything
    const resEmpty = makeRes();
    await logout({ cookies: {} }, resEmpty);
    assert.equal(resEmpty.statusCode, 200);
    assert.deepEqual(dbUser.sessions.map((s) => s.fid), ['fid-b']);
  } finally {
    User.updateMany = origUpdateMany;
  }
});

test('replay detection: inside grace recovers, outside grace revokes only matching fid, unknown/invalid/expired safe', async () => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';

  const origFindById = User.findById;
  const origUpdateOne = User.updateOne;

  const oldRt = jwt.sign({ id: 'u1', jti: 'old-1' }, process.env.JWT_REFRESH_SECRET, { expiresIn: '90d' });
  const newRt = jwt.sign({ id: 'u1', jti: 'new-1' }, process.env.JWT_REFRESH_SECRET, { expiresIn: '90d' });
  const unknownRt = jwt.sign({ id: 'u1', jti: 'unk-1' }, process.env.JWT_REFRESH_SECRET, { expiresIn: '90d' });
  const badSig = jwt.sign({ id: 'u1' }, 'wrong-secret', { expiresIn: '90d' });
  const expiredRt = jwt.sign({ id: 'u1', exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_REFRESH_SECRET);

  const key = resolveGraceWrappingKey();
  const encNew = encryptGraceToken(newRt, { userId: 'u1', fid: 'fid-1', prevTokenHash: hashToken(oldRt) }, key);

  const dbUser = {
    _id: 'u1',
    sessions: [
      {
        fid: 'fid-1',
        tokenHash: hashToken(newRt),
        prevTokenHash: hashToken(oldRt),
        graceEncRt: encNew,
        graceExpiresAt: new Date(Date.now() + 30000), // valid grace
        rm: true,
        expiresAt: new Date(Date.now() + 90 * 86400 * 1000),
      },
      {
        fid: 'fid-2',
        tokenHash: hashToken('device-2-rt'),
        prevTokenHash: null,
        rm: true,
        expiresAt: new Date(Date.now() + 90 * 86400 * 1000),
      },
    ],
  };

  User.findById = async () => dbUser;
  User.updateOne = async (_filter, update) => {
    if (update.$pull?.sessions?.fid) {
      const { fid, prevTokenHash } = update.$pull.sessions;
      dbUser.sessions = dbUser.sessions.filter(
        (s) => !(s.fid === fid && s.prevTokenHash === prevTokenHash && (!s.graceExpiresAt || s.graceExpiresAt <= new Date()))
      );
    }
    return { modifiedCount: 1 };
  };

  try {
    // 1. Inside grace window -> recovers newRt
    const graceRes = makeRes();
    await refreshAccessToken({ cookies: { refreshToken: oldRt } }, graceRes);
    assert.equal(graceRes.statusCode, 200);
    assert.equal(graceRes.body.refreshToken, newRt);
    assert.equal(dbUser.sessions.length, 2);

    // 2. Unknown, invalid sig, expired JWT -> 401 without revoking any session
    for (const tok of [unknownRt, badSig, expiredRt]) {
      const r = makeRes();
      await refreshAccessToken({ cookies: { refreshToken: tok } }, r);
      assert.equal(r.statusCode, 401);
      assert.equal(dbUser.sessions.length, 2);
    }

    // 3. Outside grace window -> revokes ONLY fid-1, keeps fid-2 intact
    dbUser.sessions[0].graceExpiresAt = new Date(Date.now() - 1000);
    const replayRes = makeRes();
    await refreshAccessToken({ cookies: { refreshToken: oldRt } }, replayRes);
    assert.equal(replayRes.statusCode, 401);
    assert.deepEqual(dbUser.sessions.map((s) => s.fid), ['fid-2']);

    // 4. Concurrent race: if fid-2 already rotated to rt3 before replay $pull runs, $pull must NOT revoke fid-2
    dbUser.sessions.push({
      fid: 'fid-race',
      tokenHash: hashToken('rt-race-2'),
      prevTokenHash: hashToken(oldRt),
      graceExpiresAt: null, // missing graceExpiresAt boundary
      rm: true,
      expiresAt: new Date(Date.now() + 90 * 86400 * 1000),
    });
    // Simulate concurrent rotation updating prevTokenHash before updateOne executes
    const origUpdateOneInner = User.updateOne;
    User.updateOne = async (filter, update) => {
      const target = dbUser.sessions.find((s) => s.fid === 'fid-race');
      target.prevTokenHash = hashToken('rt-race-2');
      target.tokenHash = hashToken('rt-race-3');
      target.graceExpiresAt = new Date(Date.now() + 60000);
      return origUpdateOneInner(filter, update);
    };
    const raceRes = makeRes();
    await refreshAccessToken({ cookies: { refreshToken: oldRt } }, raceRes);
    assert.equal(raceRes.statusCode, 401);
    assert.ok(dbUser.sessions.some((s) => s.fid === 'fid-race'), 'Newly rotated session must NOT be revoked');
    User.updateOne = origUpdateOneInner;
  } finally {
    User.findById = origFindById;
    User.updateOne = origUpdateOne;
  }
});
