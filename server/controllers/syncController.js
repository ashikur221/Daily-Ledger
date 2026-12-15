const Transaction = require('../models/Transaction');
const Account = require('../models/Account');
const Tool = require('../models/Tool');
const { recordDeviceAck, DeviceAckError } = require('../services/deviceSyncService');

/**
 * GET /api/sync/pull?since=<ISO_TIMESTAMP>
 * Returns all records updated or created after `since` across transactions, accounts, and tools.
 * Includes soft-deleted items so clients can remove them locally.
 */
const pullDeltas = async (req, res) => {
  try {
    const userId = req.user._id;
    const { since } = req.query;

    const queryFilter = { userId };
    if (since) {
      const sinceDate = new Date(since);
      if (!isNaN(sinceDate.getTime())) {
        queryFilter.updatedAt = { $gt: sinceDate };
      }
    }

    const [transactions, accounts, tools] = await Promise.all([
      Transaction.find(queryFilter).lean(),
      Account.find(queryFilter).lean(),
      Tool.find(queryFilter).lean(),
    ]);

    const serverTime = new Date().toISOString();

    res.json({
      serverTime,
      transactions: transactions.map((t) => {
        // Phase 0: a write parked for ledger review is durable but its balance
        // effect was deliberately NOT applied. It must never be represented as
        // a normally applied/synced record on any other device.
        const parked = t.ledgerStatus === 'pre_cutover_pending_review';
        return {
          localId: t.localId,
          type: t.type,
          amount: t.amount,
          category: t.category,
          account: t.account,
          toAccount: t.toAccount,
          date: t.date,
          note: t.note,
          receiptImage: t.receiptImage,
          isDeleted: t.isDeleted ? 1 : 0,
          synced: !parked,
          ledgerStatus: t.ledgerStatus ?? 'legacy',
          // C3: the authoritative server revision MUST be returned so the client can
          // store it as `baseRevision` and echo it back as `expectedRevision` on the
          // next push. Omitting it forced the client to guess (default 1) and produced
          // spurious 409 REVISION_CONFLICT errors for any record at revision > 1.
          revision: t.revision ?? 1,
          clientUpdatedAt: t.clientUpdatedAt || t.updatedAt,
        };
      }),
      accounts: accounts.map((a) => ({
        localId: a.localId,
        name: a.name,
        type: a.type,
        balance: a.balance,
        institution: a.institution || '',
        accountNumber: a.accountNumber || '',
        maturityDate: a.maturityDate || null,
        notes: a.notes || '',
        documentUrl: a.documentUrl || null,
        documentName: a.documentName || '',
        documentType: a.documentType || '',
        isDeleted: a.isDeleted ? 1 : 0,
        synced: true,
        // C3: account revisions are preserved for the same reason as transactions.
        revision: a.revision ?? 1,
        clientUpdatedAt: a.clientUpdatedAt || a.updatedAt,
      })),
      tools: tools.map((tool) => ({
        localId: tool.localId,
        toolType: tool.toolType,
        data: tool.data,
        isDeleted: tool.isDeleted ? 1 : 0,
        synced: true,
        clientUpdatedAt: tool.clientUpdatedAt || tool.updatedAt,
      })),
    });
  } catch (err) {
    console.error('Pull deltas error:', err);
    res.status(500).json({ message: 'Error pulling delta changes' });
  }
};

const deviceAck = async (req, res) => {
  try {
    const result = await recordDeviceAck({
      userId: req.user._id,
      deviceId: req.body?.deviceId,
      protocolVersion: req.body?.protocolVersion ?? req.headers['x-ledger-protocol-version'],
      ackSeq: req.body?.ackSeq,
      lastSyncAt: req.body?.lastSyncAt,
      pendingCount: req.body?.pendingCount,
      pendingTxRefs: req.body?.pendingTxRefs,
    });
    res.json(result);
  } catch (err) {
    if (err instanceof DeviceAckError || err?.status) {
      return res.status(err.status).json({ code: err.code, message: err.message, ...(err.extra || {}) });
    }
    res.status(500).json({ message: 'Error recording device acknowledgement' });
  }
};

module.exports = { pullDeltas, deviceAck };
