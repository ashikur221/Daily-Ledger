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
const { restoreLocalBackup, LocalRestoreError, MERGE, REPLACE } = await import(
  '../src/services/localRestoreService.js'
);
const {
  computeChecksum,
  verifyBackupEnvelope,
  canonicalJson,
  BACKUP_FORMAT,
  BACKUP_SCHEMA_VERSION,
  BACKUP_COLLECTIONS,
} = await import('../src/services/backupFormat.js');

/**
 * Phase 3C — Offline Import/Restore Safety (runtime coverage).
 *
 * These tests drive the *real* offline restore engine (`localRestoreService`)
 * against a *real* IndexedDB (`fake-indexeddb`), asserting the safety contract:
 * integrity verification (the authoritative SHA-256-over-canonical-JSON
 * checksum), fail-closed validation, revision-aware deduplicated merge,
 * durable-side-table preservation, `synced` gating, atomic rollback and
 * cross-user isolation.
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

// Build a genuine, correctly-checksummed `daily-ledger-backup` envelope for the
// fixtures below, using the client mirror of the authoritative format.
async function makeEnvelope(partial = {}) {
  const envelope = {
    format: BACKUP_FORMAT,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    snapshotId: 'snap-test',
    exportedAt: '2026-01-01T00:00:00.000Z',
    source: 'server',
    userId: partial.userId === undefined ? 'user-a' : partial.userId,
    userEmail: 'a@example.com',
    counts: {},
    excluded: { collections: [], note: 'test' },
    manifest: { algorithm: 'sha256', canonicalization: 'json-sorted-keys-v1', checksum: '' },
    transactions: partial.transactions || [],
    accounts: partial.accounts || [],
    tools: partial.tools || [],
    balanceLedger: partial.balanceLedger || [],
    deviceSyncState: partial.deviceSyncState || [],
    uploadReceipts: partial.uploadReceipts || [],
    legacySnapshotWrites: partial.legacySnapshotWrites || [],
  };
  for (const collection of BACKUP_COLLECTIONS) envelope.counts[collection] = envelope[collection].length;
  envelope.manifest.checksum = await computeChecksum(envelope);
  return envelope;
}

const tx = (localId, extra = {}) => ({
  localId,
  type: 'expense',
  amount: 10,
  date: '2026-01-01T00:00:00.000Z',
  isDeleted: false,
  revision: 1,
  ledgerStatus: 'legacy',
  ...extra,
});

// ---------------------------------------------------------------------------
// 1. Successful merge: unsynced rows, queued uploads, side-tables preserved
// ---------------------------------------------------------------------------

test('3C offline merge restores rows unsynced + queued and preserves queue/conflicts/notifications/other users (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  // Pre-existing state a restore must NEVER disturb.
  await db.table('transactions').bulkPut([
    { localId: 'a-existing', userId: 'user-a', amount: 5, revision: 2, baseRevision: 2, synced: true, isDeleted: 0 },
    { localId: 'b-only', userId: 'user-b', amount: 9, revision: 1, baseRevision: 1, synced: true, isDeleted: 0 },
  ]);
  await db.table('syncQueue').add({
    userId: 'user-a', entity: 'transactions', localId: 'a-existing', operation: 'upsert', retries: 0, createdAt: new Date(),
  });
  await db.table('syncConflicts').add({
    userId: 'user-a', entity: 'transactions', localId: 'a-x', code: 'REVISION_CONFLICT', createdAt: new Date(),
  });
  await db.table('notifications').add({
    id: 'n-1', userId: 'user-a', type: 'budget', isRead: 0, createdAt: new Date(),
  });

  const envelope = await makeEnvelope({
    userId: 'user-a',
    transactions: [tx('a-new', { amount: 20 })],
    accounts: [{ localId: 'acc-1', name: 'Cash', type: 'cash', balance: 100, revision: 1, isDeleted: false }],
    tools: [{ localId: 'tool-1', toolType: 'savings_goal', data: { target: 500 }, isDeleted: false }],
  });

  const outcome = await restoreLocalBackup({ envelope, mode: MERGE, userId: 'user-a' });
  assert.equal(outcome.totals.inserted, 3, 'one transaction + one account + one tool');

  // Restored rows belong to the active user and are NOT marked synced (no proof
  // of server acceptance was supplied).
  const aNew = await db.table('transactions').get('a-new');
  assert.equal(aNew.userId, 'user-a');
  assert.equal(aNew.synced, false, 'an unverified restore is never marked synced');
  assert.equal((await db.table('accounts').get('acc-1')).synced, false);
  assert.equal((await db.table('tools').get('tool-1')).synced, false);

  // Restored rows are queued as pending uploads; the pre-existing queue row survives.
  const queued = await db.table('syncQueue').where('userId').equals('user-a').toArray();
  const keys = queued.map((q) => `${q.entity}:${q.localId}`).sort();
  assert.deepEqual(
    keys,
    ['accounts:acc-1', 'tools:tool-1', 'transactions:a-existing', 'transactions:a-new'].sort(),
    'restored rows are queued and the existing queue row is preserved'
  );

  // Existing record + other user's record + durable side-tables are untouched.
  assert.equal((await db.table('transactions').get('a-existing')).amount, 5);
  assert.equal((await db.table('transactions').get('b-only')).amount, 9);
  assert.equal(await db.table('syncConflicts').count(), 1, 'syncConflicts is preserved');
  assert.equal(await db.table('notifications').count(), 1, 'notifications are preserved');
});

// ---------------------------------------------------------------------------
// 2. Server acceptance is the ONLY reason a restored row is marked synced
// ---------------------------------------------------------------------------

test('3C a server-accepted restore marks rows synced and does not queue them (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  const envelope = await makeEnvelope({
    userId: 'user-a',
    transactions: [tx('a-ok', { type: 'income', amount: 3, revision: 4 })],
  });

  const outcome = await restoreLocalBackup({ envelope, mode: MERGE, userId: 'user-a', serverAccepted: true });
  assert.equal(outcome.totals.inserted, 1);

  const row = await db.table('transactions').get('a-ok');
  assert.equal(row.synced, true, 'server acceptance is the only reason a row is synced');
  assert.equal(await db.table('syncQueue').count(), 0, 'an accepted restore is not queued for upload');
});

// ---------------------------------------------------------------------------
// 3. Fail-closed validation: a tampered/invalid file writes NOTHING
// ---------------------------------------------------------------------------

test('3C a tampered or invalid envelope is refused and no local data is modified (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  const valid = await makeEnvelope({ userId: 'user-a', transactions: [tx('a-1')] });
  assert.equal((await verifyBackupEnvelope(valid)).valid, true, 'the fixture checksum verifies');

  const cases = [];

  // (a) tampered payload AFTER the checksum was computed -> checksum mismatch
  const tampered = structuredClone(valid);
  tampered.transactions[0].amount = 999;
  cases.push([tampered, 'INVALID_BACKUP', 'tampered payload']);

  // (b) wrong format marker
  const badFormat = structuredClone(valid);
  badFormat.format = 'legacy-backup';
  cases.push([badFormat, 'INVALID_BACKUP', 'format']);

  // (c) a self-consistent envelope that simply omits a required collection
  const missing = structuredClone(valid);
  delete missing.balanceLedger;
  missing.manifest.checksum = await computeChecksum(missing);
  cases.push([missing, 'MISSING_COLLECTION', 'missing collection']);

  // (d) duplicate stable identifiers
  const dup = await makeEnvelope({ userId: 'user-a', transactions: [tx('dup'), tx('dup', { amount: 2 })] });
  cases.push([dup, 'DUPLICATE_RECORDS', 'duplicate localId']);

  for (const [envelope, code, label] of cases) {
    await assert.rejects(
      restoreLocalBackup({ envelope, mode: MERGE, userId: 'user-a' }),
      (e) => e instanceof LocalRestoreError && e.code === code,
      `${label} must be refused with ${code}`
    );
  }

  // (e) ownership mismatch: the backup belongs to a different user
  await assert.rejects(
    restoreLocalBackup({ envelope: valid, mode: MERGE, userId: 'user-b' }),
    (e) => e instanceof LocalRestoreError && e.code === 'OWNERSHIP_MISMATCH' && e.status === 403
  );

  // NONE of the refused restores wrote a single row.
  assert.equal(await db.table('transactions').count(), 0);
  assert.equal(await db.table('accounts').count(), 0);
  assert.equal(await db.table('tools').count(), 0);
  assert.equal(await db.table('syncQueue').count(), 0);
});

// ---------------------------------------------------------------------------
// 4. Duplicate prevention / idempotency
// ---------------------------------------------------------------------------

test('3C re-applying an identical backup is idempotent — no duplicate transactions (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  const envelope = await makeEnvelope({
    userId: 'user-a',
    transactions: [tx('a-1', { revision: 3 })],
    accounts: [{ localId: 'acc-1', name: 'Cash', type: 'cash', balance: 50, revision: 2, isDeleted: false }],
    tools: [{ localId: 't-1', toolType: 'budget', data: { limit: 100 }, isDeleted: false, clientUpdatedAt: '2026-01-01T00:00:00.000Z' }],
  });

  const first = await restoreLocalBackup({ envelope, mode: MERGE, userId: 'user-a' });
  assert.equal(first.totals.inserted, 3);

  const second = await restoreLocalBackup({ envelope, mode: MERGE, userId: 'user-a' });
  assert.equal(second.totals.inserted, 0, 'a re-applied backup inserts nothing');
  assert.equal(second.totals.unchanged, 3, 'identical revision+content is unchanged');
  assert.equal(await db.table('transactions').count(), 1, 'no duplicate transaction');
  assert.equal(await db.table('accounts').count(), 1);
  assert.equal(await db.table('tools').count(), 1);
});

// ---------------------------------------------------------------------------
// 5. Replace: opt-in, scoped to the active user, side-tables preserved
// ---------------------------------------------------------------------------

test("3C replace is gated behind confirmation and touches only the active user's ledger (runtime)", async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  await db.table('transactions').bulkPut([
    { localId: 'a-old', userId: 'user-a', amount: 1, revision: 1, isDeleted: 0 },
    { localId: 'b-old', userId: 'user-b', amount: 2, revision: 1, isDeleted: 0 },
  ]);
  await db.table('accounts').bulkPut([
    { localId: 'a-acc-old', userId: 'user-a', name: 'Old', type: 'cash', balance: 1, revision: 1, isDeleted: 0 },
    { localId: 'b-acc', userId: 'user-b', name: 'B', type: 'bank', balance: 3, revision: 1, isDeleted: 0 },
  ]);
  await db.table('tools').put({ localId: 'b-tool', userId: 'user-b', toolType: 'budget', data: {}, isDeleted: 0 });
  await db.table('syncQueue').add({
    userId: 'user-a', entity: 'transactions', localId: 'a-old', operation: 'upsert', retries: 0, createdAt: new Date(),
  });
  await db.table('syncConflicts').add({ userId: 'user-a', entity: 'transactions', localId: 'a-old', code: 'X', createdAt: new Date() });
  await db.table('notifications').add({ id: 'n', userId: 'user-a', isRead: 0, createdAt: new Date() });

  const envelope = await makeEnvelope({ userId: 'user-a', transactions: [tx('a-repl', { amount: 7 })] });

  // Replace without an explicit confirmation is refused and changes nothing.
  await assert.rejects(
    restoreLocalBackup({ envelope, mode: REPLACE, userId: 'user-a' }),
    (e) => e instanceof LocalRestoreError && e.code === 'REPLACE_CONFIRMATION_REQUIRED'
  );
  assert.ok(await db.table('transactions').get('a-old'), 'a refused replace leaves the ledger intact');

  await restoreLocalBackup({ envelope, mode: REPLACE, confirm: true, userId: 'user-a' });

  // The active user's stale financial rows are gone; the backup's rows are in.
  assert.equal(await db.table('transactions').get('a-old'), undefined);
  assert.ok(await db.table('transactions').get('a-repl'));
  assert.equal(await db.table('accounts').get('a-acc-old'), undefined);

  // Another user's data is completely untouched.
  assert.equal((await db.table('transactions').get('b-old')).amount, 2);
  assert.equal((await db.table('accounts').get('b-acc')).balance, 3);
  assert.ok(await db.table('tools').get('b-tool'));

  // Durable side-tables are never cleared by a replace.
  assert.equal(
    await db.table('syncQueue').where({ userId: 'user-a', entity: 'transactions', localId: 'a-old' }).count(),
    1,
    'the existing queue row survives a replace'
  );
  assert.equal(await db.table('syncConflicts').count(), 1);
  assert.equal(await db.table('notifications').count(), 1);
});

// ---------------------------------------------------------------------------
// 6. Atomicity / rollback: a mid-restore failure leaves no partial state
// ---------------------------------------------------------------------------

test('3C a failure mid-restore rolls the whole thing back — no partial financial state (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  await db.table('transactions').put({ localId: 'a-keep', userId: 'user-a', amount: 1, revision: 1, isDeleted: 0 });

  const envelope = await makeEnvelope({
    userId: 'user-a',
    transactions: [tx('a-new')],
    accounts: [{ localId: 'acc-new', name: 'New', type: 'cash', balance: 10, revision: 1, isDeleted: false }],
    tools: [{ localId: 'tool-new', toolType: 'budget', data: {}, isDeleted: false }],
  });

  // Fail the LAST write step, after transactions + accounts have already been
  // written inside the single rw transaction.
  const originalBulkPut = db.tools.bulkPut;
  db.tools.bulkPut = () => {
    throw new Error('simulated storage failure');
  };
  try {
    await assert.rejects(
      restoreLocalBackup({ envelope, mode: MERGE, userId: 'user-a' }),
      (e) => e instanceof LocalRestoreError && e.code === 'RESTORE_ROLLED_BACK'
    );
  } finally {
    db.tools.bulkPut = originalBulkPut;
  }

  // The earlier writes were rolled back: nothing partial survives.
  assert.equal(await db.table('transactions').get('a-new'), undefined, 'no partial transaction survives');
  assert.equal(await db.table('accounts').get('acc-new'), undefined, 'no partial account survives');
  assert.ok(await db.table('transactions').get('a-keep'), 'pre-existing data is intact');
  assert.equal(await db.table('syncQueue').count(), 0, 'no pending upload was enqueued by the failed restore');
});

// ---------------------------------------------------------------------------
// 7. Financial integrity: an inconsistent ledger_derived account is refused
// ---------------------------------------------------------------------------

test('3C a ledger_derived account that does not reconcile with its ledger is refused (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  const inconsistent = await makeEnvelope({
    userId: 'user-a',
    accounts: [
      { localId: 'acc-ld', name: 'Ledger', type: 'bank', balance: 999, revision: 1, isDeleted: false, balanceMode: 'ledger_derived', openingBalance: 0 },
    ],
    balanceLedger: [
      { eventId: 'e1', idempotencyKey: 'k1', accountLocalId: 'acc-ld', eventType: 'income', delta: 100, seq: 1 },
    ],
  });

  await assert.rejects(
    restoreLocalBackup({ envelope: inconsistent, mode: MERGE, userId: 'user-a' }),
    (e) => e instanceof LocalRestoreError && e.code === 'LEDGER_INCONSISTENCY'
  );
  assert.equal(await db.table('accounts').count(), 0, 'an inconsistent snapshot is never applied');

  // The same account with a reconciling ledger restores cleanly.
  const consistent = await makeEnvelope({
    userId: 'user-a',
    accounts: [
      { localId: 'acc-ld', name: 'Ledger', type: 'bank', balance: 100, revision: 1, isDeleted: false, balanceMode: 'ledger_derived', openingBalance: 0 },
    ],
    balanceLedger: [
      { eventId: 'e1', idempotencyKey: 'k1', accountLocalId: 'acc-ld', eventType: 'income', delta: 100, seq: 1 },
    ],
  });
  const outcome = await restoreLocalBackup({ envelope: consistent, mode: MERGE, userId: 'user-a' });
  assert.equal(outcome.accounts.inserted, 1);
  assert.equal((await db.table('accounts').get('acc-ld')).balance, 100);
});

// ---------------------------------------------------------------------------
// 8. Identity safety: no active user => fail closed
// ---------------------------------------------------------------------------

test('3C an unresolvable identity fails closed with NO_ACTIVE_USER and writes nothing (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId(null);
  localStorage.clear();

  assert.equal(getActiveUserId(), null);

  const envelope = await makeEnvelope({ userId: 'user-a', transactions: [tx('a-1')] });
  await assert.rejects(
    restoreLocalBackup({ envelope, mode: MERGE }),
    (e) => e instanceof LocalRestoreError && e.code === 'NO_ACTIVE_USER' && e.status === 401
  );
  assert.equal(await db.table('transactions').count(), 0, 'no ownerless row is ever written');
});

// ---------------------------------------------------------------------------
// 9. Multi-user isolation: a restore for one user never writes another's rows
// ---------------------------------------------------------------------------

test('3C restoring one user’s backup leaves every other user’s rows untouched (runtime)', async () => {
  await db.delete();
  await db.open();
  setActiveUserId('user-a');

  await db.table('transactions').bulkPut([
    { localId: 'b-1', userId: 'user-b', amount: 1, revision: 1, isDeleted: 0 },
    { localId: 'c-1', userId: 'user-c', amount: 2, revision: 1, isDeleted: 0 },
  ]);

  const envelope = await makeEnvelope({ userId: 'user-a', transactions: [tx('a-iso')] });
  const outcome = await restoreLocalBackup({ envelope, mode: MERGE, userId: 'user-a' });

  assert.equal(outcome.totals.inserted, 1);
  assert.equal((await db.table('transactions').get('a-iso')).userId, 'user-a');
  // The other users' rows are bit-for-bit unchanged and were not reassigned.
  assert.equal((await db.table('transactions').get('b-1')).userId, 'user-b');
  assert.equal((await db.table('transactions').get('c-1')).userId, 'user-c');
  assert.equal(await db.table('transactions').count(), 3);
});

// ---------------------------------------------------------------------------
// 10. Format parity with the authoritative server contract
// ---------------------------------------------------------------------------

test('3C the client format mirror stays in lock-step with the server contract (runtime)', async () => {
  // The client checksum uses Web Crypto; the server uses Node crypto. Both must
  // produce the identical digest for the same canonical JSON, or a legitimate
  // backup would be rejected (or, worse, a tampered one accepted) offline.
  const envelope = await makeEnvelope({ userId: 'user-a', transactions: [tx('x')] });
  const { manifest, ...withoutManifest } = envelope;
  void manifest;
  const nodeChecksum = crypto.createHash('sha256').update(canonicalJson(withoutManifest), 'utf8').digest('hex');
  assert.equal(nodeChecksum, envelope.manifest.checksum, 'Web Crypto checksum must equal the Node crypto checksum');

  // The constants and the canonical collection set are shared verbatim.
  const serverSrc = fs.readFileSync(SERVER_BACKUP_FORMAT, 'utf8');
  assert.match(serverSrc, /BACKUP_FORMAT = 'daily-ledger-backup'/, 'server format string matches');
  assert.match(serverSrc, /BACKUP_SCHEMA_VERSION = 1/, 'server schema version matches');
  assert.match(serverSrc, /CANONICALIZATION = 'json-sorted-keys-v1'/, 'server canonicalization matches');
  for (const collection of BACKUP_COLLECTIONS) {
    assert.match(serverSrc, new RegExp(`'${collection}'`), `server must know the "${collection}" collection`);
  }
  assert.equal(BACKUP_COLLECTIONS.length, 7);

  // And the client source itself only ever reads the authoritative contract —
  // no divergent ad-hoc backup shape.
  const clientSrc = fs.readFileSync(path.join(CLIENT_SRC, 'services/backupFormat.js'), 'utf8');
  assert.match(clientSrc, /BACKUP_FORMAT = 'daily-ledger-backup'/);
});
