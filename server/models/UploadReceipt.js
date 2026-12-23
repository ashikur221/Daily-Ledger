const mongoose = require('mongoose');

const uploadReceiptSchema = new mongoose.Schema(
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
    },
    deviceId: {
      type: String,
      default: null,
    },
    txRevision: {
      type: Number,
      required: true,
    },
    receivedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: false }
);

uploadReceiptSchema.index({ userId: 1, localId: 1, txRevision: 1 }, { unique: true });

module.exports = mongoose.model('UploadReceipt', uploadReceiptSchema);
