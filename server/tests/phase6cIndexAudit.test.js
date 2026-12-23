'use strict';
/**
 * Phase 6C — Database Index Audit.
 *
 * Source-contract assertions: confirm that the two missing indexes identified
 * during the Phase 6C audit are now declared in the Mongoose schemas.
 *
 * These tests do NOT require a live MongoDB connection. They inspect the schema
 * index definitions at the Mongoose model layer, which is the authoritative
 * source for `ensureIndexes()` / `syncIndexes()` behaviour.
 *
 * Changes made during Phase 6C:
 *
 *  1. Transaction.js — added { userId:1, ledgerStatus:1, isDeleted:1, updatedAt:-1 }
 *     Covers the recovery controller query:
 *       Transaction.find({ userId, ledgerStatus:'pre_cutover_pending_review',
 *                          isDeleted:false }).sort({ updatedAt:-1 })
 *     Without this index MongoDB scans the full (userId,isDeleted) subset,
 *     filters on ledgerStatus, then sorts in memory. With it, only the matching
 *     ledgerStatus rows are scanned and results are already ordered.
 *
 *  2. LegacySnapshotWrite.js — added { userId:1, state:1, receivedAt:-1 }
 *     Covers the recovery controller query:
 *       LegacySnapshotWrite.find({ userId, state:'pending_review' })
 *                           .sort({ receivedAt:-1 })
 *     Without this index MongoDB scans all user rows and filters on state.
 *
 * Existing indexes confirmed correct during audit (no changes required):
 *   Account, BalanceLedger, Tool, DeviceSyncState, UploadReceipt,
 *   PreRestoreSnapshot, User, AiConversation.
 *
 * Documented limitation: AiConversation has a redundant standalone { isDeleted }
 * field-level index (always queried with userId, so the compound index covers
 * it). Not safe to drop in production without an explicit migration; recorded
 * as a known waste but left unchanged.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

// Load the models. This registers them with Mongoose and runs schema definition
// code but does NOT connect to MongoDB.
const Transaction = require('../models/Transaction');
const LegacySnapshotWrite = require('../models/LegacySnapshotWrite');

/** Return all index definitions for a model as plain objects for assertion. */
function getIndexes(Model) {
  return Model.schema.indexes().map(([fields]) => fields);
}

/** Check that an index with matching fields is present among the schema indexes. */
function hasIndex(Model, expected) {
  return getIndexes(Model).some((fields) =>
    Object.keys(expected).every((k) => fields[k] === expected[k]) &&
    Object.keys(fields).length === Object.keys(expected).length
  );
}

test('Transaction has the Phase 6C parked-transaction recovery index', () => {
  assert.ok(
    hasIndex(Transaction, { userId: 1, ledgerStatus: 1, isDeleted: 1, updatedAt: -1 }),
    'Transaction must declare { userId:1, ledgerStatus:1, isDeleted:1, updatedAt:-1 } index'
  );
});

test('Transaction still has all pre-existing indexes', () => {
  assert.ok(hasIndex(Transaction, { userId: 1, localId: 1 }), '{userId,localId} unique');
  assert.ok(hasIndex(Transaction, { userId: 1, isDeleted: 1, date: -1 }), '{userId,isDeleted,date}');
  assert.ok(hasIndex(Transaction, { userId: 1, isDeleted: 1, updatedAt: -1 }), '{userId,isDeleted,updatedAt}');
  assert.ok(hasIndex(Transaction, { userId: 1, isDeleted: 1, type: 1, date: -1 }), '{userId,isDeleted,type,date}');
});

test('LegacySnapshotWrite has the Phase 6C recovery-list index', () => {
  assert.ok(
    hasIndex(LegacySnapshotWrite, { userId: 1, state: 1, receivedAt: -1 }),
    'LegacySnapshotWrite must declare { userId:1, state:1, receivedAt:-1 } index'
  );
});

test('LegacySnapshotWrite still has the pre-existing unique index', () => {
  assert.ok(
    hasIndex(LegacySnapshotWrite, { userId: 1, localId: 1 }),
    '{userId,localId} unique must still be present'
  );
});
