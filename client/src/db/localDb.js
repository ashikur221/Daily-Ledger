import Dexie from 'dexie';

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

export const QUARANTINED_USER_ID = '__quarantined__';

export async function getScopedRecords(tableName, userId) {
  if (!userId || userId === QUARANTINED_USER_ID) return [];
  return db[tableName]
    .where('userId')
    .equals(String(userId))
    .filter((r) => !r.isDeleted)
    .toArray();
}

export async function migrateV2ToV3(tx) {
  const tables = ['transactions', 'accounts', 'tools', 'syncQueue'];
  for (const tableName of tables) {
    await tx.table(tableName).toCollection().modify((record) => {
      if (typeof record.userId !== 'string' || !record.userId.trim()) {
        record.userId = QUARANTINED_USER_ID;
      }
      if (tableName === 'transactions' || tableName === 'accounts') {
        if (record.baseRevision === undefined) {
          record.baseRevision = typeof record.revision === 'number' ? record.revision : null;
        }
      }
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
