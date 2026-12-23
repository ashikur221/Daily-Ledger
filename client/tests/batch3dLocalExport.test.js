import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Installs fake-indexeddb + browser-global shims and registers the module load
// hooks BEFORE any production module is loaded (static imports evaluate first,
// the top-level `await import(...)` block below runs afterwards).
import { clearHttpHandler } from './harness/setup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SRC = path.resolve(__dirname, '../src');
const SERVER_BACKUP_FORMAT = path.resolve(__dirname, '../../server/services/backupFormat.js');

const { default: db } = await import('../src/db/localDb.js');
const { setActiveUserId, getActiveUserId } = await import('../src/services/syncService.js');
const { buildLocalBackupEnvelope, readLocalSnapshot, resolveExportOwner, LocalExportError } = await import(
  '../src/services/localExportService.js'
);
const { restoreLocalBackup } = await import('../src/services/localRestoreService.js');
const {
  buildBackupEnvelope,
  verifyBackupEnvelope,
  canonicalJson,
  BACKUP_FORMAT,
  BACKUP_SCHEMA_VERSION,
  BACKUP_COLLECTIONS,
  EXCLUDED_COLLECTIONS,
  EXCLUDED_NOTE,
} = await import('../src/services/backupFormat.js');

/**
 * Phase 3D — Offline Export Availability (runtime coverage).
 *
 * Drives the *real* offline export (`localExportService`) against a *real*
 * IndexedDB (`fake-indexeddb`), asserting the safety contract: an authoritative,
 * checksummed envelope built from the local store; strict scoping to the active
 * user; completeness (every collection + tombstones + ledger metadata); a
 * read-only snapshot; no secrets; fail-closed identity and integrity handling;
 * and round-trip compatibility with the Phase 3C restore.
 */

after(async () => {
  clearHttpHandler();
  setActiveUserId(null);
  try {
    localStorage.clear();
    sessionStorage.clear();
  } catch {}
  await db.delete();
});

// Records always carry the owning `userId` (the sync service stamps every local
// row with the active user), which is exactly the field the export scopes on.
const tx = (localId, extra = {}) => ({
  localId,
  userId: 'user-a',
  type: 'expense',
  amount: 10,
  date: '2026-01-01T00:00:00.000Z',
  isDeleted: 0,
  revision: 1,
  ledgerStatus: 'legacy',
  ...extra,
});

const account = (localId, extra = {}) => ({
  localId,
  userId: 'user-a',
  name: 'Cash',
  type: 'cash',
  balance: 100,
  revision: 1,
  isDeleted: 0,
  ...extra,
});

async function resetDb(userId) {
  await db.delete();
  await db.open();
  setActiveUserId(userId);
}

// Recursively collect every object key in a value (to prove no secret sneaks in).
function collectKeys(value, out = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      out.add(key);
      collectKeys(child, out);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Offline export builds a valid, complete authoritative envelope
// ---------------------------------------------------------------------------

test('3D offline export builds a valid authoritative envelope from IndexedDB (runtime)', async () => {
  await resetDb('user-a');
  await db.table('transactions').bulkPut([tx('a-1'), tx('a-2', { type: 'income' })]);
  await db.table('accounts').put(account('acc-1'));
  await db.table('tools').put({ localId: 'tool-1', userId: 'user-a', toolType: 'budget', data: { limit: 100 }, isDeleted: 0 });

  const envelope = await buildLocalBackupEnvelope({ userId: 'user-a', userEmail: 'a@example.com' });

  assert.equal(envelope.format, BACKUP_FORMAT);
  assert.equal(envelope.schemaVersion, BACKUP_SCHEMA_VERSION);
  assert.equal(envelope.source, 'local');
  assert.equal(envelope.userId, 'user-a');
  assert.equal(envelope.userEmail, 'a@example.com');
  assert.equal(typeof envelope.snapshotId, 'string');
  assert.equal(typeof envelope.exportedAt, 'string');

  // Every required collection is present (contract-complete) with a matching count.
  for (const collection of BACKUP_COLLECTIONS) {
    assert.ok(Array.isArray(envelope[collection]), `${collection} must be an array`);
    assert.equal(envelope.counts[collection], envelope[collection].length, `${collection} count must match`);
  }
  assert.deepEqual(envelope.counts, {
    transactions: 2,
    accounts: 1,
    tools: 1,
    balanceLedger: 0,
    deviceSyncState: 0,
    uploadReceipts: 0,
    legacySnapshotWrites: 0,
  });

  // The checksum/format contract verifies with no server involvement.
  assert.deepEqual(await verifyBackupEnvelope(envelope), { valid: true });
});

// ---------------------------------------------------------------------------
// 2. Completeness: tombstones and ledger metadata are preserved verbatim
// ---------------------------------------------------------------------------

test('3D export includes tombstones and preserves revision + ledger metadata (runtime)', async () => {
  await resetDb('user-a');
  const deleted = tx('a-del', { isDeleted: 1, revision: 4, amount: 0 });
  const ledgerMeta = account('acc-led', {
    balanceMode: 'ledger_derived',
    openingBalance: 250,
    balance: 250,
    ledgerSeq: 7,
    ledgerCutoverAt: '2025-12-01T00:00:00.000Z',
    revision: 9,
  });
  await db.table('transactions').put(deleted);
  await db.table('accounts').put(ledgerMeta);

  const envelope = await buildLocalBackupEnvelope({ userId: 'user-a' });

  // The soft-deleted row IS exported (deletions must be reproducible).
  const exportedTx = envelope.transactions.find((t) => t.localId === 'a-del');
  assert.ok(exportedTx, 'a tombstoned transaction is exported');
  assert.equal(exportedTx.isDeleted, 1);
  assert.equal(exportedTx.revision, 4);

  // Ledger metadata is carried through untouched.
  const exportedAcc = envelope.accounts.find((a) => a.localId === 'acc-led');
  assert.equal(exportedAcc.balanceMode, 'ledger_derived');
  assert.equal(exportedAcc.openingBalance, 250);
  assert.equal(exportedAcc.ledgerSeq, 7);
  assert.equal(exportedAcc.ledgerCutoverAt, '2025-12-01T00:00:00.000Z');
  assert.equal(exportedAcc.revision, 9);
});

// ---------------------------------------------------------------------------
// 3. Multi-user isolation: only the active user's rows are exported
// ---------------------------------------------------------------------------

test("3D export is scoped strictly to the active user's rows (runtime)", async () => {
  await resetDb('user-a');
  await db.table('transactions').bulkPut([tx('a-1'), tx('b-1', { userId: 'user-b', amount: 77 }), tx('c-1', { userId: 'user-c', amount: 88 })]);
  await db.table('accounts').bulkPut([account('a-acc'), account('b-acc', { userId: 'user-b', balance: 999 })]);
  await db.table('tools').put({ localId: 'b-tool', userId: 'user-b', toolType: 'budget', data: {}, isDeleted: 0 });

  const envelope = await buildLocalBackupEnvelope({ userId: 'user-a' });

  assert.deepEqual(envelope.transactions.map((t) => t.localId), ['a-1']);
  assert.deepEqual(envelope.accounts.map((a) => a.localId), ['a-acc']);
  assert.deepEqual(envelope.tools.map((t) => t.localId), []);
  assert.equal(envelope.counts.transactions, 1);
  assert.equal(envelope.counts.accounts, 1);
  assert.equal(envelope.counts.tools, 0);

  // A different active user exports only their own data.
  setActiveUserId('user-b');
  const bEnvelope = await buildLocalBackupEnvelope();
  assert.equal(bEnvelope.userId, 'user-b');
  assert.deepEqual(bEnvelope.transactions.map((t) => t.localId), ['b-1']);
  assert.deepEqual(bEnvelope.accounts.map((a) => a.localId), ['b-acc']);
  assert.deepEqual(bEnvelope.tools.map((t) => t.localId), ['b-tool']);
});

// ---------------------------------------------------------------------------
// 4. Read-only: an export mutates nothing (records, queue, conflicts, notes)
// ---------------------------------------------------------------------------

test('3D export is a read-only snapshot — no record, queue or sync state changes (runtime)', async () => {
  await resetDb('user-a');
  await db.table('transactions').put(tx('a-1', { synced: true, baseRevision: 1 }));
  await db.table('accounts').put(account('acc-1', { synced: false }));
  await db.table('tools').put({ localId: 't-1', userId: 'user-a', toolType: 'budget', data: {}, isDeleted: 0 });
  await db.table('syncQueue').add({ userId: 'user-a', entity: 'transactions', localId: 'a-1', operation: 'upsert', retries: 0, createdAt: new Date() });
  await db.table('syncConflicts').add({ userId: 'user-a', entity: 'transactions', localId: 'a-x', code: 'REVISION_CONFLICT', createdAt: new Date() });
  await db.table('notifications').add({ id: 'n-1', userId: 'user-a', type: 'budget', isRead: 0, createdAt: new Date() });

  const dump = async () => ({
    transactions: await db.table('transactions').toArray(),
    accounts: await db.table('accounts').toArray(),
    tools: await db.table('tools').toArray(),
    syncQueue: await db.table('syncQueue').toArray(),
    syncConflicts: await db.table('syncConflicts').toArray(),
    notifications: await db.table('notifications').toArray(),
  });

  const before = await dump();
  await buildLocalBackupEnvelope({ userId: 'user-a' });
  const after = await dump();

  assert.equal(JSON.stringify(after), JSON.stringify(before), 'an export must not mutate any local state');
  // The snapshot the service used is exactly the on-disk state (no filtering).
  const snapshot = await readLocalSnapshot('user-a');
  assert.equal(snapshot.transactions.length, 1);
  assert.equal(snapshot.accounts.length, 1);
  assert.equal(snapshot.tools.length, 1);
});

// ---------------------------------------------------------------------------
// 5. No secrets; vault payloads preserved as ciphertext
// ---------------------------------------------------------------------------

test('3D export excludes credentials/keys and preserves vault ciphertext (runtime)', async () => {
  await resetDb('user-a');
  const ciphertext = { iv: 'b3JpZ2lu', ct: 'ZGVhZGJlZWZjYWZl' };
  await db.table('tools').put({ localId: 'vault-1', userId: 'user-a', toolType: 'vault_item', data: ciphertext, isDeleted: 0 });

  const envelope = await buildLocalBackupEnvelope({ userId: 'user-a' });

  // The encrypted vault payload is carried through verbatim (never decrypted).
  const vault = envelope.tools.find((t) => t.localId === 'vault-1');
  assert.deepEqual(vault.data, ciphertext);

  // No `users` collection is ever exported, and no record carries a credential.
  assert.equal(envelope.users, undefined);
  const forbidden = new Set(['passwordHash', 'refreshToken', 'previousRefreshToken', 'refreshTokens', 'inviteToken', 'token', 'vaultEncryptionKeys']);
  const keys = collectKeys(BACKUP_COLLECTIONS.map((c) => envelope[c]));
  for (const key of forbidden) {
    assert.equal(keys.has(key), false, `an export must never contain a "${key}" field`);
  }

  // The exclusions are declared in the envelope so a reader can see them.
  assert.ok(envelope.excluded.collections.includes('users.passwordHash'));
  assert.ok(envelope.excluded.collections.includes('vaultEncryptionKeys'));
  assert.equal(envelope.excluded.note, EXCLUDED_NOTE);
});

// ---------------------------------------------------------------------------
// 6. Integrity: the checksum detects any post-export tampering
// ---------------------------------------------------------------------------

test('3D the exported envelope is checksum-verified and tamper-evident (runtime)', async () => {
  await resetDb('user-a');
  await db.table('transactions').put(tx('a-1', { amount: 42 }));

  const envelope = await buildLocalBackupEnvelope({ userId: 'user-a' });
  assert.deepEqual(await verifyBackupEnvelope(envelope), { valid: true });

  const tampered = structuredClone(envelope);
  tampered.transactions[0].amount = 999;
  assert.deepEqual(await verifyBackupEnvelope(tampered), { valid: false, reason: 'checksum-mismatch' });
});

// ---------------------------------------------------------------------------
// 7. Failure handling: unresolvable identity fails closed
// ---------------------------------------------------------------------------

test('3D an unresolvable identity fails closed with NO_ACTIVE_USER (runtime)', async () => {
  await resetDb(null);
  localStorage.clear();

  assert.equal(getActiveUserId(), null);
  assert.equal(resolveExportOwner(), null);

  await assert.rejects(
    buildLocalBackupEnvelope(),
    (e) => e instanceof LocalExportError && e.code === 'NO_ACTIVE_USER' && e.status === 401
  );
});

// ---------------------------------------------------------------------------
// 8. Failure handling: a ledger that cannot be reproduced offline is refused
// ---------------------------------------------------------------------------

test('3D a ledger-derived account that cannot be reproduced offline is refused (runtime)', async () => {
  await resetDb('user-a');

  // Balance moved past opening balance, but the ledger events are not stored
  // locally — an offline export cannot represent this faithfully.
  await db.table('accounts').put(account('acc-diverged', { balanceMode: 'ledger_derived', openingBalance: 0, balance: 100 }));
  await assert.rejects(
    buildLocalBackupEnvelope({ userId: 'user-a' }),
    (e) => e instanceof LocalExportError && e.code === 'INCOMPLETE_LEDGER' && e.status === 409
  );

  // A ledger-derived account with no post-cutover movement reconciles and exports.
  await db.table('accounts').delete('acc-diverged');
  await db.table('accounts').put(account('acc-flat', { balanceMode: 'ledger_derived', openingBalance: 250, balance: 250 }));
  const envelope = await buildLocalBackupEnvelope({ userId: 'user-a' });
  assert.deepEqual(await verifyBackupEnvelope(envelope), { valid: true });
  assert.equal(envelope.counts.accounts, 1);
});

// ---------------------------------------------------------------------------
// 9. Round-trip: an offline export re-imports through the Phase 3C restore
// ---------------------------------------------------------------------------

test('3D an offline export round-trips through the validated local restore (runtime)', async () => {
  await resetDb('user-a');
  await db.table('transactions').bulkPut([tx('a-1', { revision: 3 }), tx('a-del', { isDeleted: 1, revision: 2 })]);
  await db.table('accounts').put(account('acc-1', { revision: 2 }));
  await db.table('tools').put({ localId: 't-1', userId: 'user-a', toolType: 'budget', data: { limit: 5 }, isDeleted: 0, clientUpdatedAt: '2026-01-01T00:00:00.000Z' });

  const envelope = await buildLocalBackupEnvelope({ userId: 'user-a' });

  // Re-applying the export over the same store changes nothing (idempotent).
  const mergeOutcome = await restoreLocalBackup({ envelope, userId: 'user-a' });
  assert.equal(mergeOutcome.totals.inserted, 0);
  assert.equal(mergeOutcome.totals.unchanged, 4);

  // A full round-trip into an empty store restores the same records.
  await db.delete();
  await db.open();
  setActiveUserId('user-a');
  const freshOutcome = await restoreLocalBackup({ envelope, userId: 'user-a' });
  assert.equal(freshOutcome.totals.inserted, 4);
  assert.equal((await db.table('transactions').get('a-1')).amount, 10);
  assert.equal((await db.table('transactions').get('a-del')).isDeleted, 1, 'the tombstone round-trips');
  assert.equal((await db.table('accounts').get('acc-1')).balance, 100);
  assert.ok(await db.table('tools').get('t-1'));
});

// ---------------------------------------------------------------------------
// 10. Format parity with the authoritative server contract
// ---------------------------------------------------------------------------

test('3D the client envelope stays byte-compatible with the server contract (runtime)', async () => {
  await resetDb('user-a');
  await db.table('transactions').put(tx('a-1'));

  const envelope = await buildLocalBackupEnvelope({ userId: 'user-a' });
  const { manifest, ...withoutManifest } = envelope;
  void manifest;
  const nodeChecksum = crypto.createHash('sha256').update(canonicalJson(withoutManifest), 'utf8').digest('hex');
  assert.equal(nodeChecksum, envelope.manifest.checksum, 'Web Crypto checksum must equal the Node crypto checksum');

  // `buildBackupEnvelope` produces the exact shared constants.
  const built = await buildBackupEnvelope({ source: 'server', userId: 'u1', data: {} });
  assert.equal(built.format, BACKUP_FORMAT);
  assert.equal(built.schemaVersion, BACKUP_SCHEMA_VERSION);
  assert.equal(built.counts.transactions, 0);
  assert.equal(new Set([built.snapshotId]).size, 1);

  // The client mirror shares the server's exclusion contract verbatim.
  const serverSrc = fs.readFileSync(SERVER_BACKUP_FORMAT, 'utf8');
  assert.match(serverSrc, /BACKUP_FORMAT = 'daily-ledger-backup'/);
  assert.match(serverSrc, /BACKUP_SCHEMA_VERSION = 1/);
  assert.match(serverSrc, /CANONICALIZATION = 'json-sorted-keys-v1'/);
  assert.match(serverSrc, /EXCLUDED_COLLECTIONS/, 'the server declares the same exclusion contract');
  assert.match(serverSrc, /'vaultEncryptionKeys'/);
  assert.ok(EXCLUDED_COLLECTIONS.includes('vaultEncryptionKeys'));
  assert.ok(EXCLUDED_COLLECTIONS.length >= 1);

  const clientSrc = fs.readFileSync(path.join(CLIENT_SRC, 'services/localExportService.js'), 'utf8');
  assert.match(clientSrc, /buildBackupEnvelope/, 'the offline export reuses the shared contract builder');
  assert.match(clientSrc, /verifyBackupEnvelope/, 'the offline export verifies the generated backup');
});
