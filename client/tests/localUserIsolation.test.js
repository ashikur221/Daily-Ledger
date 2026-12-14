import test from 'node:test';
import assert from 'node:assert/strict';

import {
  QUARANTINED_USER_ID,
  AUTH_STORAGE_KEY,
  ACTIVE_USER_STORAGE_KEY,
  OFFLINE_VERIFIER_STORAGE_KEY,
  normalizeUserId,
  isUsableUserId,
  resolvePersistedUserId,
  isRecordVisibleToUser,
  scopeRecords,
  stampOwnership,
  preserveOwnership,
  migrateRecordOwnership,
} from '../src/db/userScope.js';
import { saveOfflineVerifier, verifyOfflinePassword } from '../src/utils/offlineAuth.js';

/**
 * Behavioral tests for Batch 2B-1A local user isolation (C1/C2/C5/C6).
 *
 * userScope.js is the single source of truth consumed by the Dexie layer
 * (localDb.getScopedRecords), the auth layer (AuthContext) and the notification
 * service, so exercising its contract directly verifies the isolation behaviour
 * of those layers without needing an IndexedDB runtime.
 */

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

// 1. Local transaction write -> scoped read.
test('a locally written transaction is stamped with the active user and reads back scoped', () => {
  const written = stampOwnership(
    { localId: 'tx-1', type: 'expense', amount: 100, isDeleted: 0 },
    'user-a'
  );

  assert.equal(written.userId, 'user-a');
  assert.equal(isRecordVisibleToUser(written, 'user-a'), true);

  const back = scopeRecords([written], 'user-a');
  assert.deepEqual(back.map((r) => r.localId), ['tx-1']);

  // Soft-deleted rows never read back.
  assert.equal(isRecordVisibleToUser({ ...written, isDeleted: 1 }, 'user-a'), false);
});

// 2. User A cannot read User B's transactions.
test("user A cannot read user B's transactions", () => {
  const aTx = stampOwnership({ localId: 'a-1', amount: 10 }, 'user-a');
  const bTx = stampOwnership({ localId: 'b-1', amount: 20 }, 'user-b');
  const table = [aTx, bTx];

  assert.deepEqual(scopeRecords(table, 'user-a').map((r) => r.localId), ['a-1']);
  assert.deepEqual(scopeRecords(table, 'user-b').map((r) => r.localId), ['b-1']);
  assert.equal(isRecordVisibleToUser(bTx, 'user-a'), false);
  assert.equal(isRecordVisibleToUser(aTx, 'user-b'), false);
});

// 3. Account and transfer ownership.
test('account and transfer records are stamped on create and keep their owner on update', () => {
  const account = stampOwnership({ localId: 'acc-1', name: 'Cash', balance: 0 }, 'user-a');
  assert.equal(account.userId, 'user-a');

  // A stale or hostile update cannot reassign ownership.
  const updated = preserveOwnership(
    { ...account, balance: 500, userId: 'user-b' },
    account
  );
  assert.equal(updated.userId, 'user-a');
  assert.equal(updated.balance, 500);

  const transfer = stampOwnership(
    { localId: 'tr-1', type: 'transfer', amount: 50, isDeleted: 0 },
    'user-a'
  );
  assert.equal(transfer.userId, 'user-a');
  assert.equal(isRecordVisibleToUser(transfer, 'user-b'), false);
  assert.equal(isRecordVisibleToUser(transfer, 'user-a'), true);
});

// 4. Cold offline startup with persisted identity.
test('cold offline startup re-establishes the persisted identity before scoped reads', () => {
  const fromAuth = makeStorage({
    [AUTH_STORAGE_KEY]: JSON.stringify({ refreshToken: 'r', user: { _id: 'user-a' } }),
  });
  assert.equal(resolvePersistedUserId(fromAuth), 'user-a');

  const fromActiveId = makeStorage({ [ACTIVE_USER_STORAGE_KEY]: 'user-c' });
  assert.equal(resolvePersistedUserId(fromActiveId), 'user-c');

  // Remembered session wins over the bare active-user pointer.
  const both = makeStorage({
    [AUTH_STORAGE_KEY]: JSON.stringify({ user: { id: 'user-a' } }),
    [ACTIVE_USER_STORAGE_KEY]: 'user-b',
  });
  assert.equal(resolvePersistedUserId(both), 'user-a');
});

// 5. Signed-out cold startup must fail closed (the offline verifier is a
//    credential, not proof of an authenticated session).
test('a signed-out cold startup does not bind identity from the offline verifier', () => {
  const verifierOnly = makeStorage({
    [OFFLINE_VERIFIER_STORAGE_KEY]: JSON.stringify({ user: { _id: 'user-v' } }),
  });
  assert.equal(resolvePersistedUserId(verifierOnly), null);

  // A remembered session without a usable user id must not fall through to it either.
  const blankAuth = makeStorage({
    [AUTH_STORAGE_KEY]: JSON.stringify({ refreshToken: 'r' }),
    [OFFLINE_VERIFIER_STORAGE_KEY]: JSON.stringify({ user: { _id: 'user-v' } }),
  });
  assert.equal(resolvePersistedUserId(blankAuth), null);
  assert.equal(isUsableUserId(resolvePersistedUserId(blankAuth)), false);
});

// 6. A successful offline login restores and binds the verified identity.
test('a successful offline login restores and binds the verified identity', async () => {
  const prevLocalStorage = globalThis.localStorage;
  const prevSessionStorage = globalThis.sessionStorage;
  globalThis.localStorage = makeStorage();
  globalThis.sessionStorage = makeStorage();
  try {
    await saveOfflineVerifier('user@example.com', 'correct horse battery', {
      _id: 'user-a',
      email: 'user@example.com',
    });

    // A wrong password must not authenticate (existing offline-auth behaviour preserved).
    await assert.rejects(() => verifyOfflinePassword('user@example.com', 'wrong password'));

    const { user } = await verifyOfflinePassword('user@example.com', 'correct horse battery');
    const key = normalizeUserId(user._id);
    assert.equal(key, 'user-a');

    // The verified identity is immediately usable for scoped writes/reads.
    assert.equal(isUsableUserId(key), true);
    const record = stampOwnership({ localId: 'tx-offline', amount: 5 }, key);
    assert.equal(isRecordVisibleToUser(record, 'user-a'), true);

    // Persisted state written by a successful offline login resolves on the next start.
    globalThis.localStorage.setItem(ACTIVE_USER_STORAGE_KEY, 'user-a');
    assert.equal(resolvePersistedUserId(globalThis.localStorage), 'user-a');
  } finally {
    globalThis.localStorage = prevLocalStorage;
    globalThis.sessionStorage = prevSessionStorage;
  }
});

// 7. Account switching and data isolation.
test('switching accounts re-scopes reads so neither user sees the other rows', () => {
  const table = [
    stampOwnership({ localId: 'a-1' }, 'user-a'),
    stampOwnership({ localId: 'b-1' }, 'user-b'),
  ];

  let active = 'user-a';
  assert.deepEqual(scopeRecords(table, active).map((r) => r.localId), ['a-1']);

  active = 'user-b';
  assert.deepEqual(scopeRecords(table, active).map((r) => r.localId), ['b-1']);

  // Signing out (no usable identity) exposes nothing.
  active = null;
  assert.deepEqual(scopeRecords(table, active), []);
});

// 8. Per-user notification reads and clearing.
test("notifications are read and cleared only for the active user", () => {
  const store = [
    stampOwnership({ id: 'n-a', title: 'A alert', isRead: 0 }, 'user-a'),
    stampOwnership({ id: 'n-b', title: 'B alert', isRead: 0 }, 'user-b'),
  ];

  const visibleToA = store.filter((n) => isRecordVisibleToUser(n, 'user-a'));
  assert.deepEqual(visibleToA.map((n) => n.id), ['n-a']);

  // "Clear all" for A must preserve B's notifications.
  const remainingAfterClearForA = store.filter((n) => !isRecordVisibleToUser(n, 'user-a'));
  assert.deepEqual(remainingAfterClearForA.map((n) => n.id), ['n-b']);

  // And the mirror image when B clears their own notifications.
  const remainingAfterClearForB = store.filter((n) => !isRecordVisibleToUser(n, 'user-b'));
  assert.deepEqual(remainingAfterClearForB.map((n) => n.id), ['n-a']);
});

// 9. Legacy notification preservation.
test('legacy records without an owner are quarantined and preserved, never reassigned', () => {
  const legacy = migrateRecordOwnership({ id: 'n-legacy', title: 'old alert', isDeleted: 0 });
  assert.equal(legacy.userId, QUARANTINED_USER_ID);
  // Preserved: the record object survives with its payload intact.
  assert.equal(legacy.id, 'n-legacy');
  assert.equal(legacy.title, 'old alert');
  // Never exposed to any user.
  assert.equal(isRecordVisibleToUser(legacy, 'user-a'), false);
  assert.equal(isRecordVisibleToUser(legacy, 'user-b'), false);
  assert.equal(isRecordVisibleToUser(legacy, null), false);

  // A legacy row that already carried a real owner keeps it.
  const owned = migrateRecordOwnership({ id: 'n-owned', userId: 'user-b' });
  assert.equal(owned.userId, 'user-b');
  assert.equal(isRecordVisibleToUser(owned, 'user-b'), true);
});

// 10. Missing identity fails closed.
test('missing or invalid identity fails closed for every operation', () => {
  const owned = { localId: 'tx-1', userId: 'user-a', amount: 5 };

  assert.equal(isUsableUserId(null), false);
  assert.equal(isUsableUserId(''), false);
  assert.equal(isUsableUserId('   '), false);
  assert.equal(isUsableUserId(QUARANTINED_USER_ID), false);
  assert.equal(isUsableUserId(` ${QUARANTINED_USER_ID} `), false);
  assert.equal(isUsableUserId(normalizeUserId('user-a')), true);

  assert.equal(isRecordVisibleToUser(owned, null), false);
  assert.equal(isRecordVisibleToUser(owned, ''), false);
  assert.equal(isRecordVisibleToUser(owned, QUARANTINED_USER_ID), false);
  assert.deepEqual(scopeRecords([owned], null), []);

  assert.throws(() => stampOwnership({ localId: 'x' }, null));
  assert.throws(() => stampOwnership({ localId: 'x' }, QUARANTINED_USER_ID));
  assert.throws(() => preserveOwnership({ localId: 'x' }, { localId: 'x' }));
  assert.throws(() =>
    preserveOwnership({ localId: 'x' }, { localId: 'x', userId: QUARANTINED_USER_ID })
  );

  assert.equal(resolvePersistedUserId(null), null);
  assert.equal(resolvePersistedUserId(makeStorage({})), null);
});
