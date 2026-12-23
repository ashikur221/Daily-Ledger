const mongoose = require('mongoose');

/**
 * Batch 2C Phase 0 / Batch 3 — durable record of a REFUSED balance snapshot.
 *
 * When a client tries to rewrite the `balance` of an account whose balance is no
 * longer client-authoritative (balanceMode !== 'snapshot'), the write is refused.
 * Previously the balance was dropped while the record was still reported as
 * synced — a silent, unrecoverable loss.
 *
 * The rejected payload is retained here so the value survives on the server too
 * (not only in the pushing device's local `syncConflicts` row) and can be
 * reconciled manually. One row per (userId, localId) so repeated retries of the
 * same record update in place instead of growing without bound.
 *
 * Both protocol versions are parked here (Batch 3 / L1). The `reason` field
 * distinguishes them: `PROTOCOL_UPGRADE_REQUIRED` (v1) and
 * `BALANCE_NOT_CLIENT_AUTHORITATIVE` (v2). The model/collection name is kept for
 * backward compatibility (renaming it would create a new collection).
 */
const legacySnapshotWriteSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    localId: {
      type: String,
      required: true,
      index: true,
    },
    deviceId: {
      type: String,
      default: null,
    },
    protocolVersion: {
      type: Number,
      default: 1,
    },
    reason: {
      type: String,
      default: 'PROTOCOL_UPGRADE_REQUIRED',
    },
    serverBalanceMode: {
      type: String,
      default: null,
    },
    serverRevision: {
      type: Number,
      default: null,
    },
    // The exact record the client sent, kept verbatim for manual recovery.
    payload: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    state: {
      type: String,
      enum: ['pending_review', 'resolved'],
      default: 'pending_review',
    },
    receivedAt: {
      type: Date,
      default: Date.now,
    },
    // Batch 4 (F5) — resolution audit. A refused snapshot is NEVER auto-applied;
    // the only permitted action is an explicit, idempotent acknowledgement that
    // the server-authoritative balance stands. The row is retained (never
    // deleted) so the full decision history survives. If the same record is
    // refused again later it is re-parked (`state` back to `pending_review`) but
    // these fields keep the previous resolution as audit history.
    resolvedAt: {
      type: Date,
      default: null,
    },
    resolvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    resolutionAction: {
      type: String,
      default: null,
    },
    resolutionNote: {
      type: String,
      default: null,
    },
  },
  { timestamps: true }
);

legacySnapshotWriteSchema.index({ userId: 1, localId: 1 }, { unique: true });
// Phase 6C: covers the recovery controller's list query
//   LegacySnapshotWrite.find({ userId, state:'pending_review' }).sort({ receivedAt:-1 })
// Without this index MongoDB scans all rows for the user and applies a filter on
// state. With it, only pending_review rows are scanned, ordered without a sort
// stage.
legacySnapshotWriteSchema.index({ userId: 1, state: 1, receivedAt: -1 });

module.exports = mongoose.model('LegacySnapshotWrite', legacySnapshotWriteSchema);
