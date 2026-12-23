import Dexie from 'dexie';
import {
  QUARANTINED_USER_ID,
  isUsableUserId,
  normalizeUserId,
  migrateRecordOwnership,
} from './userScope';

// Re-exported so callers keep a single import surface for the DB layer.
export { QUARANTINED_USER_ID };

// Local IndexedDB database — the offline-first local store
export const db = new Dexie('DailyLedgerDB');

db.version(1).stores({
  // localId is the primary key for all tables
  transactions: 'localId, type, date, account, synced, isDeleted',
  accounts:     'localId, name, type, synced, isDeleted',
  tools:        'localId, toolType, synced, isDeleted',

  // Queue of pending sync operations to send to the server
  syncQueue:    '++id, entity, operation, localId, retries, createdAt',
});

db.version(2).stores({
  transactions:  'localId, type, date, account, synced, isDeleted',
  accounts:      'localId, name, type, synced, isDeleted',
  tools:         'localId, toolType, synced, isDeleted',
  syncQueue:     '++id, entity, operation, localId, retries, createdAt',
  notifications: 'id, type, isRead, createdAt, dedupeKey, relatedTransactionId',
});

export async function getScopedRecords(tableName, userId) {
  const owner = normalizeUserId(userId);
  if (!isUsableUserId(owner)) return [];
  return db[tableName]
    .where('userId')
    .equals(owner)
    .filter((r) => !r.isDeleted)
    .toArray();
}

export async function migrateV2ToV3(tx) {
  // notifications are included so legacy rows are quarantined rather than left
  // ownerless (which would make them leak into, or vanish from, user views).
  const tables = ['transactions', 'accounts', 'tools', 'notifications', 'syncQueue'];
  for (const tableName of tables) {
    const withRevision = tableName === 'transactions' || tableName === 'accounts';
    await tx.table(tableName).toCollection().modify((record) => {
      migrateRecordOwnership(record, { withRevision });
    });
  }
}

db.version(3)
  .stores({
    transactions:  'localId, userId, type, date, account, synced, isDeleted, baseRevision',
    accounts:      'localId, userId, name, type, synced, isDeleted, baseRevision',
    tools:         'localId, userId, toolType, synced, isDeleted',
    syncQueue:     '++id, userId, entity, operation, localId, retries, createdAt',
    notifications: 'id, userId, type, isRead, createdAt, dedupeKey, relatedTransactionId',
    syncConflicts: '++id, userId, entity, localId, code, createdAt',
  })
  .upgrade(migrateV2ToV3);

export default db;
