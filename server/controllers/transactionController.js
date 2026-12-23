const Transaction = require('../models/Transaction');
const Account = require('../models/Account');
const { applyAtomicTransaction, ConflictError } = require('../services/balanceLedgerService');
const { parseProtocolVersion } = require('../middleware/ledgerWriteMode');
const { isSafeMoney } = require('../services/money');

// Phase 4D: a monetary amount must be a finite, non-negative, safe number. An
// Infinity/NaN/absurd value is rejected at the boundary instead of being stored
// and allowed to poison a balance.
function isRejectedAmount(value) {
  return !isSafeMoney(value) || Number(value) < 0;
}

// GET /api/transactions
// Query: ?page=1&limit=50&type=expense&account=bKash&startDate=&endDate=&search=
const getTransactions = async (req, res) => {
  try {
    const { page = 1, limit = 100, type, account, startDate, endDate, search } = req.query;

    const filter = { userId: req.user._id, isDeleted: false };
    if (type) filter.type = type;
    if (account) filter.account = account;
    if (startDate || endDate) {
      filter.date = {};
      if (startDate) filter.date.$gte = new Date(startDate);
      if (endDate) filter.date.$lte = new Date(endDate);
    }
    if (search) {
      filter.$or = [
        { note: { $regex: search, $options: 'i' } },
        { category: { $regex: search, $options: 'i' } },
        { account: { $regex: search, $options: 'i' } },
      ];
    }

    const total = await Transaction.countDocuments(filter);
    const transactions = await Transaction.find(filter)
      .sort({ date: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(Number(limit));

    res.json({ transactions, total, page: Number(page), pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ message: 'Error fetching transactions' });
  }
};

// POST /api/transactions
const createTransaction = async (req, res) => {
  try {
    const { localId, type, amount, date } = req.body;

    if (!localId || !type || amount === undefined || !date) {
      return res.status(400).json({ message: 'localId, type, amount, and date are required' });
    }

    if (isRejectedAmount(amount)) {
      return res.status(400).json({ message: 'amount must be a finite, non-negative number' });
    }

    const { transaction, pendingReview } = await applyAtomicTransaction({
      userId: req.user._id,
      txData: req.body,
      operation: 'create',
      protocolVersion: parseProtocolVersion(req),
      deviceId: req.headers['x-device-id'] || req.body?.deviceId || null,
    });

    // Phase 0: a parked write is durable but its balance effect was intentionally
    // not applied. Report that explicitly so no caller can mistake it for applied.
    res.status(201).json({
      transaction,
      pendingReview: Boolean(pendingReview),
      ledgerStatus: transaction?.ledgerStatus,
    });
  } catch (err) {
    if (err instanceof ConflictError || err?.status === 409) {
      return res.status(409).json({
        code: err.code,
        message: err.message,
        serverRecord: err.serverRecord,
        serverRevision: err.serverRevision,
      });
    }
    console.error('Create transaction error:', err);
    res.status(500).json({ message: 'Error creating transaction' });
  }
};

// PUT /api/transactions/:localId
const updateTransaction = async (req, res) => {
  try {
    const { localId } = req.params;
    const updates = { ...req.body };
    const expectedRevision = updates.expectedRevision;
    delete updates.userId; // never allow changing owner
    delete updates.expectedRevision;
    delete updates.revision;

    if (updates.amount !== undefined && isRejectedAmount(updates.amount)) {
      return res.status(400).json({ message: 'amount must be a finite, non-negative number' });
    }

    const existing = await Transaction.findOne({ userId: req.user._id, localId });
    if (!existing) return res.status(404).json({ message: 'Transaction not found' });

    const { transaction } = await applyAtomicTransaction({
      userId: req.user._id,
      txData: { ...updates, localId },
      operation: 'update',
      expectedRevision,
      // C7: forward the negotiated protocol version so legacy (v1) clients that
      // omit expectedRevision keep working, while v2 clients still get full
      // optimistic-concurrency enforcement (expectedRevision required).
      protocolVersion: parseProtocolVersion(req),
    });

    res.json({ transaction });
  } catch (err) {
    if (err instanceof ConflictError || err?.status === 409) {
      return res.status(409).json({
        code: err.code,
        message: err.message,
        serverRecord: err.serverRecord,
        serverRevision: err.serverRevision,
      });
    }
    res.status(500).json({ message: 'Error updating transaction' });
  }
};

// DELETE /api/transactions/:localId
const deleteTransaction = async (req, res) => {
  try {
    const { localId } = req.params;
    const expectedRevision = req.body?.expectedRevision ?? req.query?.expectedRevision;

    const existing = await Transaction.findOne({ userId: req.user._id, localId });
    if (!existing) return res.status(404).json({ message: 'Transaction not found' });

    const { transaction } = await applyAtomicTransaction({
      userId: req.user._id,
      txData: { localId },
      operation: 'delete',
      expectedRevision,
      // C7: same backward-compatibility contract as updateTransaction — legacy
      // v1 deletes without expectedRevision must not be rejected.
      protocolVersion: parseProtocolVersion(req),
    });

    res.json({ message: 'Transaction deleted', transaction });
  } catch (err) {
    if (err instanceof ConflictError || err?.status === 409) {
      return res.status(409).json({
        code: err.code,
        message: err.message,
        serverRecord: err.serverRecord,
        serverRevision: err.serverRevision,
      });
    }
    res.status(500).json({ message: 'Error deleting transaction' });
  }
};

// POST /api/transactions/sync
// Accepts an array of local records; atomically upserts each one — used for offline sync flush
const syncTransactions = async (req, res) => {
  try {
    const { records } = req.body; // array of transaction objects
    if (!Array.isArray(records) || records.length === 0) {
      return res.status(400).json({ message: 'records array is required' });
    }

    const synced = [];
    const syncedItems = [];
    const conflicts = [];
    // Phase 0: writes the server durably stored but deliberately did NOT apply
    // (parked for ledger review). They must never be reported as `synced`.
    const pendingReview = [];
    let failed = 0;

    const protocolVersion = parseProtocolVersion(req);
    const deviceId = req.headers['x-device-id'] || req.body?.deviceId || null;

    for (const r of records) {
      try {
        const { transaction, revision, deduplicated, pendingReview: isParked } = await applyAtomicTransaction({
          userId: req.user._id,
          txData: r,
          operation: r.isDeleted ? 'delete' : 'upsert',
          expectedRevision: r.expectedRevision,
          protocolVersion,
          deviceId,
        });
        if (transaction) {
          if (isParked) {
            pendingReview.push({
              localId: transaction.localId,
              code: 'PENDING_LEDGER_REVIEW',
              serverRevision: revision ?? transaction.revision,
              serverRecord: transaction,
            });
          } else {
            synced.push(transaction.localId);
            syncedItems.push({
              localId: transaction.localId,
              revision: revision ?? transaction.revision,
              deduplicated: Boolean(deduplicated),
              serverRecord: transaction,
              ledgerStatus: transaction.ledgerStatus,
            });
          }
        }
      } catch (err) {
        failed += 1;
        if (err instanceof ConflictError || err?.status === 409) {
          conflicts.push({
            localId: r.localId,
            code: err.code,
            serverRevision: err.serverRevision,
            serverRecord: err.serverRecord,
          });
        }
      }
    }

    res.json({ synced, syncedItems, failed, conflicts, pendingReview });
  } catch (err) {
    res.status(500).json({ message: 'Sync error' });
  }
};

// POST /api/transactions/purge-seed
// Deletes legacy dummy seed transactions and accounts for the authenticated user
const purgeSeedData = async (req, res) => {
  try {
    const userId = req.user._id;

    const [txRes, accRes] = await Promise.all([
      Transaction.deleteMany({
        userId,
        localId: { $regex: '^seed_' },
      }),
      Account.deleteMany({
        userId,
        localId: { $in: ['acc_cash', 'acc_islami_bank', 'acc_prime_bank', 'acc_bkash', 'acc_nagad', 'acc_rocket'] },
      }),
    ]);

    res.json({
      message: 'Seed dummy data successfully purged from cloud',
      deletedTransactions: txRes.deletedCount,
      deletedAccounts: accRes.deletedCount,
    });
  } catch (err) {
    console.error('Purge seed data error:', err);
    res.status(500).json({ message: 'Error purging seed data' });
  }
};

module.exports = { getTransactions, createTransaction, updateTransaction, deleteTransaction, syncTransactions, purgeSeedData };
