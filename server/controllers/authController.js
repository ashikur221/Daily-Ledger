const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const User = require('../models/User');
const {
  hashToken,
  resolveGraceWrappingKey,
  encryptGraceToken,
  decryptGraceToken,
  getLegacyCutoffMs,
} = require('../utils/tokenHash');

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const NINETY_DAYS_MS = 90 * ONE_DAY_MS;
const GRACE_TTL_MS = 60 * 1000;

function computeSessionExpiresAt(rememberMe, nowMs = Date.now()) {
  return new Date(nowMs + (rememberMe ? NINETY_DAYS_MS : ONE_DAY_MS));
}

function inferLegacyRememberMe(decoded) {
  if (typeof decoded?.rm === 'boolean') return decoded.rm;
  const iat = Number(decoded?.iat);
  const exp = Number(decoded?.exp);
  if (!Number.isFinite(iat) || !Number.isFinite(exp)) return null;
  const ttlSec = exp - iat;
  if (ttlSec >= 86100 && ttlSec <= 86700) return false;
  if (ttlSec >= 7775700 && ttlSec <= 7776300) return true;
  return null;
}

async function insertSessionAtomically(userId, newSession, extraSet = {}, now = new Date()) {
  await User.updateOne(
    { _id: userId },
    { $pull: { sessions: { expiresAt: { $lte: now } } } }
  );

  const updateOp = { $push: { sessions: newSession } };
  if (Object.keys(extraSet).length > 0) {
    updateOp.$set = extraSet;
  }

  return User.findOneAndUpdate(
    {
      _id: userId,
      $expr: { $lt: [{ $size: { $ifNull: ['$sessions', []] } }, 10] },
    },
    updateOp,
    { new: true }
  );
}

// Generate access + refresh tokens
const generateTokens = (userId, rememberMe = true) => {
  const accessToken = jwt.sign({ id: userId }, process.env.JWT_ACCESS_SECRET, {
    expiresIn: process.env.JWT_ACCESS_EXPIRES || '15m',
  });
  const refreshExpires = rememberMe ? (process.env.JWT_REFRESH_EXPIRES || '90d') : '1d';
  const refreshToken = jwt.sign({ id: userId, jti: uuidv4() }, process.env.JWT_REFRESH_SECRET, {
    expiresIn: refreshExpires,
  });
  return { accessToken, refreshToken };
};

const setRefreshCookie = (res, token, rememberMe = true) => {
  const maxAge = rememberMe ? 90 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000; // 90 days or 1 day
  res.cookie('refreshToken', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
    maxAge,
  });
};

// POST /api/auth/register
// Body: { name, email, password, inviteToken }
const register = async (req, res) => {
  try {
    const { name, email, password, inviteToken } = req.body;

    if (!name || !email || !password || !inviteToken) {
      return res.status(400).json({ message: 'All fields are required including invite token' });
    }

    // Check invite token
    const invitee = await User.findOne({ inviteToken, inviteUsed: false });
    if (!invitee || invitee.email !== email.toLowerCase()) {
      return res.status(400).json({ message: 'Invalid or expired invite token' });
    }

    if (password.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }

    // Update the pre-created user record with the actual password
    invitee.name = name;
    invitee.passwordHash = password; // will be hashed by pre-save hook
    invitee.inviteUsed = true;
    invitee.inviteToken = null;
    await invitee.save();

    const { accessToken, refreshToken } = generateTokens(invitee._id, true);
    const now = new Date();
    const newSession = {
      fid: uuidv4(),
      tokenHash: hashToken(refreshToken),
      prevTokenHash: null,
      graceEncRt: null,
      graceExpiresAt: null,
      rm: true,
      updatedAt: now,
      expiresAt: computeSessionExpiresAt(true, now.getTime()),
    };

    const updatedInvitee = await insertSessionAtomically(
      invitee._id,
      newSession,
      { lastLoginAt: now },
      now
    );
    if (!updatedInvitee) {
      return res.status(409).json({
        message: 'Maximum active sessions (10) reached. Please sign out from another device first.',
        code: 'MAX_SESSIONS_REACHED',
      });
    }

    setRefreshCookie(res, refreshToken);
    res.status(201).json({ accessToken, user: updatedInvitee });
  } catch (err) {
    console.error('Register error:', err);
    res.status(500).json({ message: 'Server error during registration' });
  }
};

// POST /api/auth/login
// Body: { email, password, rememberMe }
const login = async (req, res) => {
  try {
    const { email, password, rememberMe = true } = req.body;
    if (!email || !password) {
      console.log('Login failed: missing email or password');
      return res.status(400).json({ message: 'Email and password are required' });
    }

    const cleanEmail = email.toLowerCase().trim();
    console.log(`[AUTH] Login attempt for: "${cleanEmail}" (raw: "${email}", rememberMe: ${rememberMe})`);

    const user = await User.findOne({ email: cleanEmail });
    if (!user) {
      console.log(`[AUTH] User not found for email: "${cleanEmail}"`);
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    if (!user.isActive) {
      console.log(`[AUTH] User account is inactive: "${cleanEmail}"`);
      return res.status(401).json({ message: 'Account is deactivated' });
    }

    // Reject if invite not yet accepted (no password set)
    if (!user.inviteUsed && user.role !== 'admin') {
      console.log(`[AUTH] Invite not accepted for: "${cleanEmail}"`);
      return res.status(401).json({ message: 'Please complete registration via your invite link first' });
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const { accessToken, refreshToken } = generateTokens(user._id, rememberMe);
    const now = new Date();
    const newSession = {
      fid: uuidv4(),
      tokenHash: hashToken(refreshToken),
      prevTokenHash: null,
      graceEncRt: null,
      graceExpiresAt: null,
      rm: Boolean(rememberMe),
      updatedAt: now,
      expiresAt: computeSessionExpiresAt(Boolean(rememberMe), now.getTime()),
    };

    const updatedUser = await insertSessionAtomically(
      user._id,
      newSession,
      { lastLoginAt: now },
      now
    );
    if (!updatedUser) {
      return res.status(409).json({
        message: 'Maximum active sessions (10) reached. Please sign out from another device first.',
        code: 'MAX_SESSIONS_REACHED',
      });
    }

    setRefreshCookie(res, refreshToken, rememberMe);
    // LOW-1 fix: refreshToken is set as an httpOnly cookie above.
    // It is intentionally NOT returned in the response body to prevent
    // XSS-reachable localStorage exposure. The /auth/refresh endpoint
    // continues to return the rotated token in the body as a fallback
    // for cookie-blocked environments (e.g. cross-site iframe contexts).
    res.json({ accessToken, user: updatedUser });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ message: 'Server error during login' });
  }
};

// POST /api/auth/refresh
const refreshAccessToken = async (req, res) => {
  try {
    const token = req.cookies.refreshToken || req.body?.refreshToken || req.headers['x-refresh-token'];
    if (!token) return res.status(401).json({ message: 'No refresh token' });

    const decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET);
    const user = await User.findById(decoded.id);

    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }

    const now = new Date();
    const tokenHash = hashToken(token);
    const sessions = Array.isArray(user.sessions) ? user.sessions : [];

    // 1. Check active hashed session -> atomic rotation
    const activeSession = sessions.find(
      (s) => s.tokenHash === tokenHash && (!s.expiresAt || new Date(s.expiresAt) > now)
    );
    if (activeSession) {
      const fid = activeSession.fid;
      const rm = Boolean(activeSession.rm);
      const { accessToken, refreshToken: newRefreshToken } = generateTokens(user._id, rm);
      const newHash = hashToken(newRefreshToken);
      const newExpiresAt = computeSessionExpiresAt(rm, now.getTime());
      const wrappingKey = resolveGraceWrappingKey();
      const graceEncRt = encryptGraceToken(
        newRefreshToken,
        { userId: user._id, fid, prevTokenHash: tokenHash },
        wrappingKey
      );

      const rotatedUser = await User.findOneAndUpdate(
        {
          _id: user._id,
          sessions: {
            $elemMatch: {
              fid,
              tokenHash,
              $or: [{ expiresAt: { $gt: now } }, { expiresAt: null }],
            },
          },
        },
        {
          $set: {
            'sessions.$.prevTokenHash': tokenHash,
            'sessions.$.tokenHash': newHash,
            'sessions.$.graceEncRt': graceEncRt,
            'sessions.$.graceExpiresAt': new Date(now.getTime() + GRACE_TTL_MS),
            'sessions.$.updatedAt': now,
            'sessions.$.expiresAt': newExpiresAt,
          },
        },
        { new: true }
      );

      if (rotatedUser) {
        setRefreshCookie(res, newRefreshToken, rm);
        return res.json({ accessToken, refreshToken: newRefreshToken, user: rotatedUser });
      }

      // Concurrent rotation loser -> re-read and recover from grace cache
      const freshUser = await User.findById(user._id);
      const winnerSession = (freshUser?.sessions || []).find(
        (s) =>
          s.fid === fid &&
          s.prevTokenHash === tokenHash &&
          s.graceEncRt &&
          s.graceExpiresAt &&
          new Date(s.graceExpiresAt) > now
      );
      if (!winnerSession) {
        return res.status(401).json({ message: 'Invalid refresh token' });
      }
      const recoveredRt = decryptGraceToken(
        winnerSession.graceEncRt,
        { userId: user._id, fid, prevTokenHash: tokenHash },
        wrappingKey
      );
      setRefreshCookie(res, recoveredRt, Boolean(winnerSession.rm));
      return res.json({ accessToken, refreshToken: recoveredRt, user: freshUser });
    }

    // 2. Check idempotent grace-window recovery (concurrent migration loser)
    const graceSession = sessions.find(
      (s) =>
        s.prevTokenHash === tokenHash &&
        s.graceEncRt &&
        s.graceExpiresAt &&
        new Date(s.graceExpiresAt) > now
    );
    if (graceSession) {
      const wrappingKey = resolveGraceWrappingKey();
      const recoveredRt = decryptGraceToken(
        graceSession.graceEncRt,
        { userId: user._id, fid: graceSession.fid, prevTokenHash: tokenHash },
        wrappingKey
      );
      const { accessToken } = generateTokens(user._id, Boolean(graceSession.rm));
      setRefreshCookie(res, recoveredRt, Boolean(graceSession.rm));
      return res.json({ accessToken, refreshToken: recoveredRt, user });
    }

    // 2b. Scoped replay detection: prevTokenHash outside expired grace window -> revoke only that fid
    const replaySession = sessions.find(
      (s) =>
        s.prevTokenHash === tokenHash &&
        (!s.graceExpiresAt || new Date(s.graceExpiresAt) <= now)
    );
    if (replaySession) {
      await User.updateOne(
        { _id: user._id },
        {
          $pull: {
            sessions: {
              fid: replaySession.fid,
              prevTokenHash: tokenHash,
              $or: [{ graceExpiresAt: { $lte: now } }, { graceExpiresAt: null }],
            },
          },
        }
      );
      return res.status(401).json({ message: 'Refresh token replay detected; session revoked' });
    }

    // 3. Legacy plaintext token migration
    const isLegacyCurrent = user.refreshToken === token;
    const isLegacyInList = Array.isArray(user.refreshTokens) && user.refreshTokens.includes(token);
    const isLegacyRecentPrev =
      user.previousRefreshToken === token &&
      Date.now() - new Date(user.refreshTokenUpdatedAt || 0).getTime() < GRACE_TTL_MS;

    if (!isLegacyCurrent && !isLegacyInList && !isLegacyRecentPrev) {
      return res.status(401).json({ message: 'Invalid refresh token' });
    }

    const cutoffMs = getLegacyCutoffMs();
    if (Number(decoded.iat) * 1000 > cutoffMs) {
      return res.status(401).json({ message: 'Legacy refresh token rejected after migration cutoff' });
    }

    const rememberMe = inferLegacyRememberMe(decoded);
    if (rememberMe === null) {
      return res.status(401).json({ message: 'Invalid legacy refresh token lifetime' });
    }

    const legacyFid = `legacy-${tokenHash.slice(0, 24)}`;
    const { accessToken, refreshToken: newRefreshToken } = generateTokens(user._id, rememberMe);
    const newHash = hashToken(newRefreshToken);
    const wrappingKey = resolveGraceWrappingKey();
    const graceEncRt = encryptGraceToken(
      newRefreshToken,
      { userId: user._id, fid: legacyFid, prevTokenHash: tokenHash },
      wrappingKey
    );

    const newSession = {
      fid: legacyFid,
      tokenHash: newHash,
      prevTokenHash: tokenHash,
      graceEncRt,
      graceExpiresAt: new Date(now.getTime() + GRACE_TTL_MS),
      rm: rememberMe,
      updatedAt: now,
      expiresAt: computeSessionExpiresAt(rememberMe, now.getTime()),
    };

    await User.updateOne(
      { _id: user._id },
      { $pull: { sessions: { expiresAt: { $lte: now } } } }
    );

    const migrateUpdate = {
      $pull: { refreshTokens: token },
      $push: { sessions: newSession },
    };
    if (isLegacyCurrent) {
      migrateUpdate.$set = { refreshToken: null };
    }

    const migratedUser = await User.findOneAndUpdate(
      {
        _id: user._id,
        $or: [
          { refreshToken: token },
          { refreshTokens: token },
          { previousRefreshToken: token },
        ],
        $expr: { $lt: [{ $size: { $ifNull: ['$sessions', []] } }, 10] },
      },
      migrateUpdate,
      { new: true }
    );

    if (!migratedUser) {
      const freshUser = await User.findById(user._id);
      const existingMigrated = (freshUser?.sessions || []).find(
        (s) =>
          s.fid === legacyFid &&
          s.prevTokenHash === tokenHash &&
          s.graceEncRt &&
          s.graceExpiresAt &&
          new Date(s.graceExpiresAt) > now
      );
      if (existingMigrated) {
        const recoveredRt = decryptGraceToken(
          existingMigrated.graceEncRt,
          { userId: user._id, fid: legacyFid, prevTokenHash: tokenHash },
          wrappingKey
        );
        setRefreshCookie(res, recoveredRt, Boolean(existingMigrated.rm));
        return res.json({ accessToken, refreshToken: recoveredRt, user: freshUser });
      }
      if ((freshUser?.sessions || []).length >= 10) {
        return res.status(409).json({
          message: 'Maximum active sessions (10) reached. Please sign out from another device first.',
          code: 'MAX_SESSIONS_REACHED',
        });
      }
      return res.status(401).json({ message: 'Invalid refresh token' });
    }

    setRefreshCookie(res, newRefreshToken, rememberMe);
    res.json({ accessToken, refreshToken: newRefreshToken, user: migratedUser });
  } catch (err) {
    res.status(401).json({ message: 'Refresh token expired or invalid' });
  }
};

// POST /api/auth/logout
const logout = async (req, res) => {
  try {
    const token = req.cookies?.refreshToken || req.body?.refreshToken || req.headers?.['x-refresh-token'];
    if (token && typeof token === 'string') {
      const tokenHash = hashToken(token);
      await User.updateMany(
        {
          $or: [
            { 'sessions.tokenHash': tokenHash },
            { 'sessions.prevTokenHash': tokenHash },
            { refreshToken: token },
            { refreshTokens: token },
          ],
        },
        {
          $pull: {
            sessions: { $or: [{ tokenHash }, { prevTokenHash: tokenHash }] },
            refreshTokens: token,
          },
        }
      );
      await User.updateMany({ refreshToken: token }, { $set: { refreshToken: null } });
    }
    res.clearCookie('refreshToken');
    res.json({ message: 'Logged out successfully' });
  } catch (err) {
    res.status(500).json({ message: 'Logout error' });
  }
};

// GET /api/auth/me
const getMe = (req, res) => {
  res.json({ user: req.user });
};

module.exports = { register, login, refreshAccessToken, logout, getMe };
