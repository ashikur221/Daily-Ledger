const mongoose = require('mongoose');

/**
 * Phase 3B — durable, verified pre-restore safety snapshot.
 *
 * A destructive restore (`mode: 'replace'`) is the ONLY backup operation allowed
 * to discard existing records. Before anything is deleted, the server captures
 * the user's current complete state, verifies it, and stores it here so the
 * replace is always recoverable. If the snapshot cannot be produced or verified
 * the replace is aborted BEFORE any record is touched ("abort safely if recovery
 * cannot be guaranteed").
 *
 * The stored `envelope` is exactly the authoritative backup envelope produced by
 * services/backupFormat.js — the same shape an export download has — so recovery
 * is an ordinary restore of this row's envelope.
 *
 * Retention: TTL-expired (PRE_RESTORE_RETENTION_DAYS) so safety copies do not
 * accumulate without bound. This collection is NOT part of BACKUP_COLLECTIONS,
 * so it is never itself exported or recursively snapshotted.
 */
const PRE_RESTORE_RETENTION_DAYS = 30;

const preRestoreSnapshotSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    snapshotId: {
      type: String,
      required: true,
    },
    // Which operation produced this safety copy (currently always 'replace').
    mode: {
      type: String,
      default: 'replace',
    },
    // Verified SHA-256 of the captured envelope.
    checksum: {
      type: String,
      default: null,
    },
    counts: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    // The complete, verified pre-replace envelope.
    envelope: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: false }
);

preRestoreSnapshotSchema.index({ userId: 1, snapshotId: 1 }, { unique: true });
preRestoreSnapshotSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: PRE_RESTORE_RETENTION_DAYS * 24 * 60 * 60 }
);

const PreRestoreSnapshot = mongoose.model('PreRestoreSnapshot', preRestoreSnapshotSchema);
PreRestoreSnapshot.PRE_RESTORE_RETENTION_DAYS = PRE_RESTORE_RETENTION_DAYS;

module.exports = PreRestoreSnapshot;
