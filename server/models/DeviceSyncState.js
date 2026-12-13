const mongoose = require('mongoose');

const reportedPendingRefSchema = new mongoose.Schema(
  {
    localId: { type: String, required: true },
    entity: { type: String, enum: ['transactions', 'accounts', 'tools'], default: 'transactions' },
    firstReportedAt: { type: Date, default: Date.now },
    state: {
      type: String,
      enum: ['reported', 'uploaded', 'missing_on_server'],
      default: 'reported',
    },
    uploadedAt: { type: Date, default: null },
    receiptId: { type: mongoose.Schema.Types.ObjectId, ref: 'UploadReceipt', default: null },
  },
  { _id: false }
);

const deviceSyncStateSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    deviceId: {
      type: String,
      required: true,
      trim: true,
    },
    protocolVersion: {
      type: Number,
      default: 1,
      min: 1,
    },
    ackSeq: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastSyncAt: {
      type: Date,
      default: null,
    },
    lastAckAt: {
      type: Date,
      default: null,
    },
    pendingCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    reportedPendingRefs: {
      type: [reportedPendingRefSchema],
      default: [],
    },
    status: {
      type: String,
      enum: ['active', 'revoked'],
      default: 'active',
    },
  },
  { timestamps: true }
);

deviceSyncStateSchema.index({ userId: 1, deviceId: 1 }, { unique: true });
deviceSyncStateSchema.index({ userId: 1, status: 1, lastAckAt: -1 });

module.exports = mongoose.model('DeviceSyncState', deviceSyncStateSchema);
