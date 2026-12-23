const mongoose = require('mongoose');

const transactionSchema = new mongoose.Schema(
  {
    // The user who owns this transaction
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    // localId is a UUID generated on the client device — used for offline sync deduplication
    localId: {
      type: String,
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: ['expense', 'income', 'bank', 'transfer'],
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    // Optional transfer fee (e.g. a bKash cash-out fee). Persisted so the source
    // account's ledger debit includes the fee exactly once. 0 for non-transfers
    // and for legacy records (default keeps historical transactions unchanged).
    fee: {
      type: Number,
      default: 0,
      min: 0,
    },
    category: {
      type: String,
      trim: true,
      default: '',
    },
    // The account this transaction belongs to (e.g., "bKash", "Dutch-Bangla", "Cash")
    account: {
      type: String,
      trim: true,
      default: '',
    },
    // For transfers: the destination account
    toAccount: {
      type: String,
      trim: true,
      default: '',
    },
    date: {
      type: Date,
      required: true,
    },
    note: {
      type: String,
      trim: true,
      default: '',
    },
    // Receipt image stored as a base64 data URL (small images only)
    receiptImage: {
      type: String,
      default: null,
    },
    // Soft delete — deleted records are marked rather than removed (preserves sync history)
    isDeleted: {
      type: Boolean,
      default: false,
    },
    // Timestamp from the client device (used for display/audit, not conflict authority)
    clientUpdatedAt: {
      type: Date,
      default: null,
    },
    revision: {
      type: Number,
      default: 1,
      min: 1,
    },
    accountLocalId: {
      type: String,
      default: null,
      index: true,
    },
    toAccountLocalId: {
      type: String,
      default: null,
      index: true,
    },
    ledgerStatus: {
      type: String,
      enum: ['legacy', 'historical_baseline', 'ledger_applied', 'pre_cutover_pending_review'],
      default: 'legacy',
    },
  },
  { timestamps: true }
);

// Compound indexes for optimal query performance
transactionSchema.index({ userId: 1, localId: 1 }, { unique: true });
transactionSchema.index({ userId: 1, isDeleted: 1, date: -1 });
transactionSchema.index({ userId: 1, isDeleted: 1, type: 1, date: -1 });
transactionSchema.index({ userId: 1, isDeleted: 1, account: 1, date: -1 });
transactionSchema.index({ userId: 1, isDeleted: 1, category: 1 });
transactionSchema.index({ userId: 1, isDeleted: 1, updatedAt: -1 });
// Phase 6C: covers the recovery controller's parked-transaction query
//   Transaction.find({ userId, ledgerStatus:'pre_cutover_pending_review', isDeleted:false })
//             .sort({ updatedAt:-1 })
// The filter uses all three equality fields; the sort uses updatedAt. Without
// this index MongoDB scans the full (userId,isDeleted) subset, filters on
// ledgerStatus, then performs an in-memory sort. With it the scan is limited to
// the matching ledgerStatus value and the result is already ordered.
transactionSchema.index({ userId: 1, ledgerStatus: 1, isDeleted: 1, updatedAt: -1 });

// Text index for fast multi-field note/category searches
transactionSchema.index({ note: 'text', category: 'text' });

module.exports = mongoose.model('Transaction', transactionSchema);
