const mongoose = require('mongoose');

/**
 * Immutable, auditable ledger of balance-affecting events.
 *
 * Event representation without double-counting:
 * - opening_balance: Verified baseline at cutover (only for ledger_derived accounts).
 * - income / expense / fee: Signed delta applied once per (txLocalId, txRevision, eventType).
 * - transfer_debit / transfer_credit: Paired events sharing txLocalId & txRevision.
 * - adjustment: Explicit manual reconciliation event.
 * - reversal: Negates a prior event (references reversesEventId) on edit or soft-delete.
 */
const balanceLedgerSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Account',
      default: null,
    },
    accountLocalId: {
      type: String,
      required: true,
    },
    eventId: {
      type: String,
      required: true,
    },
    txLocalId: {
      type: String,
      default: null,
    },
    txRevision: {
      type: Number,
      default: null,
    },
    eventType: {
      type: String,
      enum: [
        'opening_balance',
        'income',
        'expense',
        'transfer_debit',
        'transfer_credit',
        'fee',
        'adjustment',
        'reversal',
      ],
      required: true,
    },
    delta: {
      type: Number,
      required: true,
    },
    seq: {
      type: Number,
      required: true,
    },
    idempotencyKey: {
      type: String,
      required: true,
    },
    reversesEventId: {
      type: String,
      default: null,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

balanceLedgerSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
balanceLedgerSchema.index({ userId: 1, eventId: 1 }, { unique: true });
balanceLedgerSchema.index({ userId: 1, accountLocalId: 1, seq: 1 });
balanceLedgerSchema.index({ userId: 1, txLocalId: 1, txRevision: 1 });

module.exports = mongoose.model('BalanceLedger', balanceLedgerSchema);
