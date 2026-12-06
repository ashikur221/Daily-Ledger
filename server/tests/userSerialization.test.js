const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const User = require('../models/User');
const { protect } = require('../middleware/auth');
const { getMe } = require('../controllers/authController');
const { getUsers, deactivateUser } = require('../controllers/adminController');
const Transaction = require('../models/Transaction');
const Account = require('../models/Account');
const Tool = require('../models/Tool');

const SENSITIVE_FIELDS = [
  'passwordHash',
  'refreshToken',
  'refreshTokens',
  'previousRefreshToken',
  'refreshTokenUpdatedAt',
  'sessions',
  'inviteToken',
];

function assertNoSensitiveUserFields(userObj, label) {
  for (const field of SENSITIVE_FIELDS) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(userObj, field),
      false,
      `${label} must not expose "${field}"`
    );
  }
}

test('User.toJSON() strips all sensitive fields while preserving internal doc properties', () => {
  const doc = new User({
    name: 'Test User',
    email: 'test@example.com',
    passwordHash: '$2b$12$abcdefghijklmnopqrstuvwxyz123456',
    role: 'member',
    inviteToken: 'invite-secret-123',
    refreshToken: 'rt-current',
    refreshTokens: ['rt-1', 'rt-current'],
    previousRefreshToken: 'rt-prev',
    refreshTokenUpdatedAt: new Date('2026-12-06T00:00:00Z'),
    sessions: [
      {
        fid: 'fid-1',
        tokenHash: 'hash-1',
        prevTokenHash: 'prev-1',
        graceEncRt: 'iv:tag:ct',
        graceExpiresAt: new Date('2026-12-06T00:01:00Z'),
        rm: true,
        updatedAt: new Date('2026-12-06T00:00:00Z'),
        expiresAt: new Date('2027-03-06T00:00:00Z'),
      },
    ],
  });

  // Internal properties remain accessible for auth/rotation
  assert.equal(doc.passwordHash, '$2b$12$abcdefghijklmnopqrstuvwxyz123456');
  assert.equal(doc.refreshToken, 'rt-current');
  assert.deepEqual(doc.refreshTokens, ['rt-1', 'rt-current']);
  assert.equal(doc.previousRefreshToken, 'rt-prev');

  // Serialized JSON omits all sensitive fields
  const serialized = JSON.parse(JSON.stringify(doc));
  assert.equal(serialized.email, 'test@example.com');
  assert.equal(serialized.name, 'Test User');
  assertNoSensitiveUserFields(serialized, 'User.toJSON()');
});

test('protect middleware excludes all sensitive fields and /auth/me returns sanitized user', async () => {
  process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-access-secret';
  const token = jwt.sign({ id: '507f1f77bcf86cd799439011' }, process.env.JWT_ACCESS_SECRET);

  let capturedSelect = '';
  const origFindById = User.findById;
  User.findById = () => ({
    select(sel) {
      capturedSelect = sel;
      return Promise.resolve({
        _id: '507f1f77bcf86cd799439011',
        name: 'Me User',
        email: 'me@example.com',
        role: 'member',
        isActive: true,
      });
    },
  });

  try {
    const req = { headers: { authorization: `Bearer ${token}` } };
    let nextCalled = false;
    await protect(req, { status: () => ({ json: () => {} }) }, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    for (const field of SENSITIVE_FIELDS) {
      assert.ok(capturedSelect.includes(`-${field}`), `protect .select() must exclude -${field}`);
    }

    let mePayload = null;
    getMe(req, { json: (body) => { mePayload = body; } });
    assertNoSensitiveUserFields(mePayload.user, 'GET /api/auth/me');
  } finally {
    User.findById = origFindById;
  }
});

test('admin getUsers() omits passwordHash fragments and refresh token fields', async () => {
  const origUserFind = User.find;
  const origTxFind = Transaction.find;
  const origAccFind = Account.find;
  const origToolFind = Tool.find;

  let capturedSelect = '';
  User.find = () => ({
    select(sel) {
      capturedSelect = sel;
      return {
        sort: () => ({
          lean: async () => [
            {
              _id: '507f1f77bcf86cd799439012',
              name: 'Admin Target',
              email: 'target@example.com',
              role: 'member',
              isActive: true,
              passwordHash: '$2b$12$SecretHashFragmentShouldNeverAppear',
              createdAt: new Date(),
              lastLoginAt: null,
            },
          ],
        }),
      };
    },
  });
  Transaction.find = () => ({ lean: async () => [] });
  Account.find = () => ({ lean: async () => [] });
  Tool.find = () => ({ lean: async () => [] });

  try {
    let payload = null;
    await getUsers({}, { json: (body) => { payload = body; }, status: () => ({ json: () => {} }) });

    assert.ok(capturedSelect.includes('-refreshTokens'));
    assert.ok(capturedSelect.includes('-previousRefreshToken'));
    assert.equal(payload.users.length, 1);
    const u = payload.users[0];
    assertNoSensitiveUserFields(u, 'GET /api/users');
    assert.equal(u.passwordStatus, 'Configured (bcrypt)');
    assert.equal(JSON.stringify(u).includes('$2b$'), false);
  } finally {
    User.find = origUserFind;
    Transaction.find = origTxFind;
    Account.find = origAccFind;
    Tool.find = origToolFind;
  }
});

test('admin deactivateUser() returns sanitized user without sensitive fields', async () => {
  const origFindById = User.findById;
  const origFindByIdAndUpdate = User.findByIdAndUpdate;

  const updatedDoc = new User({
    name: 'Deactivated User',
    email: 'deact@example.com',
    passwordHash: '$2b$12$SecretHash',
    refreshToken: 'rt-secret',
    refreshTokens: ['rt-secret'],
    previousRefreshToken: 'rt-prev',
    inviteToken: 'inv-secret',
    isActive: false,
  });

  User.findById = async () => ({ _id: '507f1f77bcf86cd799439013', isActive: true });
  User.findByIdAndUpdate = async () => updatedDoc;

  try {
    let payload = null;
    await deactivateUser(
      { params: { id: '507f1f77bcf86cd799439013' }, user: { _id: { toString: () => 'admin-id' } } },
      { json: (body) => { payload = body; }, status: () => ({ json: () => {} }) }
    );

    const serialized = JSON.parse(JSON.stringify(payload));
    assert.equal(serialized.user.isActive, false);
    assertNoSensitiveUserFields(serialized.user, 'PATCH /api/users/:id/deactivate');
  } finally {
    User.findById = origFindById;
    User.findByIdAndUpdate = origFindByIdAndUpdate;
  }
});
