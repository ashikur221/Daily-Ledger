const mongoose = require('mongoose');
const LegacySnapshotWrite = require('../models/LegacySnapshotWrite');
const Transaction = require('../models/Transaction');

/**
 * Batch 4 (F5) — operator recovery surface for server-side parked writes.
 *
 * Two families of records are surfaced, strictly scoped to the authenticated
 * user:
 *   1. `refused_balance_snapshot` — a `LegacySnapshotWrite`: a client tried to
 *      overwrite the balance of a non-`snapshot` (server-authoritative) account
 *      and the write was refused. Reason is `PROTOCOL_UPGRADE_REQUIRED` (v1) or
 *      `BALANCE_NOT_CLIENT_AUTHORITATIVE` (v2).
 *   2. `parked_transaction` — a `Transaction` with
 *      `ledgerStatus === 'pre_cutover_pending_review'`: durably stored, but its
 *      balance effect was deliberately NOT applied.
 *
 * The surface can ONLY do what the existing financial-integrity rules allow:
 *
 *   - A refused balance snapshot is dismissed by an explicit, idempotent
 *     acknowledgement. Nothing financial happens — the server-authoritative
 *     balance simply stands, and the refused value is never silently applied.
 *
 *   - A parked transaction is reported as BLOCKED. Applying its balance effect
 *     from here would be ledger reconciliation / promotion. That requires an
 *     explicit offline-device reconciliation policy decision, which this surface
 *     must not invent — so the record is preserved untouched and the caller is
 *     told it is blocked.
 *
 * No endpoint here ever writes an `Account.balance`, a `BalanceLedger` event, or
 * deletes a record. Resolution is idempotent and its audit trail is retained.
 */

const KIND_REFUSED_SNAPSHOT = 'refused_balance_snapshot';
const KIND_PARKED_TRANSACTION = 'parked_transaction';

// A parked transaction cannot be safely resolved without an operator-level
// policy decision about offline-device reconciliation. Report, do not guess.
const BLOCKED_REASON = 'OFFLINE_DEVICE_POLICY_DECISION_REQUIRED';

const REFUSAL_EXPLANATIONS = {
  PROTOCOL_UPGRADE_REQUIRED:
    'A legacy (v1) client tried to overwrite a server-authoritative balance. The value was refused; upgrade the client to stop the retry.',
  BALANCE_NOT_CLIENT_AUTHORITATIVE:
    'The account balance is server-authoritative; the client-supplied value was not applied.',
};

const normalizeReason = (reason) => reason || 'PROTOCOL_UPGRADE_REQUIRED';

const toIsoOrNull = (value) => (value ? new Date(value).toISOString() : null);

/**
 * GET /api/recovery/pending
 * List the authenticated user's parked writes, categorised and with an explicit
 * `resolution` descriptor describing whether a safe action exists.
 */
const listParkedWrites = async (req, res) => {
  try {
    const userId = req.user._id;

    const [snapshots, parkedTx] = await Promise.all([
      LegacySnapshotWrite.find({ userId, state: 'pending_review' })
        .sort({ receivedAt: -1 })
        .lean(),
      // A parked tombstone has no balance effect to reconcile; only live rows are
      // surfaced for review.
      Transaction.find({ userId, ledgerStatus: 'pre_cutover_pending_review', isDeleted: false })
        .sort({ updatedAt: -1 })
        .lean(),
    ]);

    const refusedBalanceSnapshots = snapshots.map((row) => {
      const reason = normalizeReason(row.reason);
      return {
        kind: KIND_REFUSED_SNAPSHOT,
        id: String(row._id),
        localId: row.localId,
        status: 'pending_review',
        reason,
        explanation: REFUSAL_EXPLANATIONS[reason] || 'Refused balance snapshot.',
        protocolVersion: row.protocolVersion ?? 1,
        deviceId: row.deviceId ?? null,
        serverBalanceMode: row.serverBalanceMode ?? null,
        serverRevision: row.serverRevision ?? null,
        // The exact value the client sent — kept verbatim for inspection.
        clientValue: row.payload ?? null,
        receivedAt: toIsoOrNull(row.receivedAt || row.createdAt),
        // Resolving this is safe: it only closes the review record. It never
        // writes a balance.
        resolution: {
          safe: true,
          action: 'acknowledge',
          blocked: false,
          blockedReason: null,
        },
      };
    });

    const parkedTransactions = parkedTx.map((tx) => ({
      kind: KIND_PARKED_TRANSACTION,
      id: String(tx._id),
      localId: tx.localId,
      status: 'pending_review',
      reason: 'PENDING_LEDGER_REVIEW',
      explanation:
        'Durably stored, but its balance effect was deliberately not applied. Applying it now would be ledger reconciliation, which requires an explicit offline-device policy decision.',
      type: tx.type,
      amount: tx.amount,
      account: tx.account || null,
      ledgerStatus: tx.ledgerStatus,
      serverRevision: tx.revision ?? null,
      receivedAt: toIsoOrNull(tx.clientUpdatedAt || tx.updatedAt),
      // Blocked: no safe action is available from this surface.
      resolution: {
        safe: false,
        action: null,
        blocked: true,
        blockedReason: BLOCKED_REASON,
      },
    }));

    // Flat, newest-first view so a caller can render a single inspection list
    // while still being able to tell the two families apart via `kind`.
    const items = [...refusedBalanceSnapshots, ...parkedTransactions].sort(
      (a, b) => new Date(b.receivedAt || 0) - new Date(a.receivedAt || 0)
    );

    res.json({
      generatedAt: new Date().toISOString(),
      summary: {
        total: items.length,
        refusedBalanceSnapshots: refusedBalanceSnapshots.length,
        parkedTransactions: parkedTransactions.length,
        blocked: parkedTransactions.length,
      },
      refusedBalanceSnapshots,
      parkedTransactions,
      items,
    });
  } catch (err) {
    console.error('Recovery list error:', err);
    res.status(500).json({ message: 'Error listing parked writes' });
  }
};

/**
 * POST /api/recovery/pending/:id/resolve
 * Body: { kind, action?, note? }
 *
 * Only `refused_balance_snapshot` can be resolved, and only with the
 * `acknowledge` action (idempotent). A `parked_transaction` is reported blocked.
 */
const resolveParkedWrite = async (req, res) => {
  try {
    const userId = req.user._id;
    const { id } = req.params;
    const { kind, action = 'acknowledge', note = null } = req.body || {};

    if (!id) return res.status(400).json({ message: 'id is required' });
    if (!mongoose.isValidObjectId(id)) {
      return res.status(404).json({ message: 'Parked write not found' });
    }

    if (kind === KIND_REFUSED_SNAPSHOT) {
      if (action !== 'acknowledge') {
        return res.status(400).json({
          code: 'UNSUPPORTED_RESOLUTION_ACTION',
          message: 'Only the "acknowledge" action is permitted for a refused balance snapshot.',
        });
      }

      const row = await LegacySnapshotWrite.findOne({ _id: id, userId });
      if (!row) return res.status(404).json({ message: 'Parked write not found' });

      // Idempotent: a second resolve preserves the original resolution audit
      // record instead of overwriting it.
      if (row.state === 'resolved') {
        return res.json({
          resolved: true,
          idempotent: true,
          kind,
          id: String(row._id),
          resolvedAt: row.resolvedAt,
          resolvedBy: row.resolvedBy,
        });
      }

      row.state = 'resolved';
      row.resolvedAt = new Date();
      row.resolvedBy = userId;
      row.resolutionAction = 'acknowledged';
      row.resolutionNote = note ?? null;
      await row.save();

      return res.json({
        resolved: true,
        idempotent: false,
        kind,
        id: String(row._id),
        resolvedAt: row.resolvedAt,
        resolvedBy: row.resolvedBy,
      });
    }

    if (kind === KIND_PARKED_TRANSACTION) {
      const tx = await Transaction.findOne({ _id: id, userId });
      if (!tx) return res.status(404).json({ message: 'Parked write not found' });

      // Deliberately no mutation: applying the parked balance effect (or
      // promoting the ledger) is out of scope and must not be guessed.
      return res.status(409).json({
        code: 'RESOLUTION_BLOCKED',
        blockedReason: BLOCKED_REASON,
        message:
          'This parked transaction cannot be resolved from the recovery surface: applying its balance effect requires an explicit offline-device reconciliation policy. The record is preserved.',
        kind,
        id: String(tx._id),
      });
    }

    return res.status(400).json({
      message: 'kind must be "refused_balance_snapshot" or "parked_transaction"',
    });
  } catch (err) {
    console.error('Recovery resolve error:', err);
    res.status(500).json({ message: 'Error resolving parked write' });
  }
};

module.exports = { listParkedWrites, resolveParkedWrite, BLOCKED_REASON };
