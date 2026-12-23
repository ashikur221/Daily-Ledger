const crypto = require('node:crypto');
const mongoose = require('mongoose');
const Account = require('../models/Account');
const Transaction = require('../models/Transaction');
const BalanceLedger = require('../models/BalanceLedger');
const UploadReceipt = require('../models/UploadReceipt');
const DeviceSyncState = require('../models/DeviceSyncState');
const { roundMoney } = require('./money');

class ConflictError extends Error {
  constructor(message, code, serverRecord = null) {
    super(message);
    this.name = 'ConflictError';
    this.status = 409;
    this.code = code;
    this.serverRecord = serverRecord;
    this.serverRevision = serverRecord?.revision ?? null;
  }
}

function isSameFinancialPayload(existing, incoming) {
  return (
    existing.type === incoming.type &&
    // Compare at currency precision: a replayed write whose amount differs only
    // below the minor unit is the same financial payload, not a conflict.
    roundMoney(existing.amount) === roundMoney(incoming.amount) &&
    roundMoney(existing.fee || 0) === roundMoney(incoming.fee || 0) &&
    String(existing.account || '') === String(incoming.account || '') &&
    String(existing.toAccount || '') === String(incoming.toAccount || '') &&
    (existing.accountLocalId || null) === (incoming.accountLocalId || null) &&
    (existing.toAccountLocalId || null) === (incoming.toAccountLocalId || null) &&
    String(existing.category || '') === String(incoming.category || '') &&
    String(existing.note || '') === String(incoming.note || '')
  );
}

function computeTxEffects(tx) {
  if (!tx || tx.isDeleted) return [];
  // Round the money once, at the ledger boundary: a non-finite / invalid amount
  // collapses to 0 and therefore produces no balance effect at all.
  const amount = roundMoney(tx.amount);
  if (!(amount > 0)) return [];

  if (tx.type === 'income') {
    return [{ accountRef: tx.accountLocalId || tx.account, eventType: 'income', delta: amount }];
  }
  if (tx.type === 'expense') {
    return [{ accountRef: tx.accountLocalId || tx.account, eventType: 'expense', delta: -amount }];
  }
  if (tx.type === 'transfer') {
    const effects = [];
    const fee = roundMoney(tx.fee);
    if (tx.accountLocalId || tx.account) {
      effects.push({ accountRef: tx.accountLocalId || tx.account, eventType: 'transfer_debit', delta: -amount });
      // The transfer fee is a cost borne by the source account. It is recorded as
      // its own `fee` event so the source ledger balance includes it exactly once
      // (idempotent per revision, and reversed cleanly on edit/delete) while the
      // destination credit stays exactly `amount`.
      if (fee > 0) {
        effects.push({ accountRef: tx.accountLocalId || tx.account, eventType: 'fee', delta: -fee });
      }
    }
    if (tx.toAccountLocalId || tx.toAccount) {
      effects.push({ accountRef: tx.toAccountLocalId || tx.toAccount, eventType: 'transfer_credit', delta: amount });
    }
    return effects;
  }
  return [];
}

async function resolveAccount({ userId, accountRef, session, AccountModel = Account }) {
  if (!accountRef) return null;
  const trimmed = String(accountRef).trim();
  if (!trimmed) return null;

  // Prefer the stable account localId — a name is not a durable reference and
  // may have been renamed, reused, or duplicated.
  const byId = await AccountModel.findOne({ userId, localId: trimmed, isDeleted: false }).session(session);
  if (byId) return byId;

  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const byName = await AccountModel.find({
    userId,
    name: new RegExp(`^${escaped}$`, 'i'),
    isDeleted: false,
  }).session(session);
  // A name-only reference is accepted ONLY when it is unambiguous. If several
  // accounts share the name, guessing would post the balance effect to the wrong
  // account, so the reference is rejected (null) rather than resolved.
  if (Array.isArray(byName) && byName.length === 1) return byName[0];
  return null;
}

/**
 * Execute an atomic transaction + BalanceLedger + Account balance update
 * inside a MongoDB replica-set transaction.
 */
async function applyAtomicTransaction({
  userId,
  txData,
  operation = 'upsert', // 'create' | 'update' | 'delete' | 'upsert'
  expectedRevision = undefined,
  protocolVersion = 2,
  deviceId = null,
  deps = {},
}) {
  const conn = deps.mongoose || mongoose;
  const TxModel = deps.Transaction || Transaction;
  const AccModel = deps.Account || Account;
  const LedgerModel = deps.BalanceLedger || BalanceLedger;
  const ReceiptModel = deps.UploadReceipt || UploadReceipt;
  const DeviceModel = deps.DeviceSyncState || DeviceSyncState;

  const session = await conn.startSession();
  let result = null;

  try {
    await session.withTransaction(async () => {
      const existing = await TxModel.findOne({ userId, localId: txData.localId }).session(session);

      if (existing) {
        if ((operation === 'create' || operation === 'upsert') && (expectedRevision === undefined || expectedRevision === null)) {
          if (!existing.isDeleted && isSameFinancialPayload(existing, txData)) {
            result = {
              transaction: existing,
              revision: existing.revision,
              deduplicated: true,
              pendingReview: existing.ledgerStatus === 'pre_cutover_pending_review',
            };
            return;
          }
          throw new ConflictError(
            'Duplicate localId with conflicting transaction payload',
            'REVISION_CONFLICT',
            existing
          );
        }
        if (existing.isDeleted && operation !== 'delete') {
          throw new ConflictError('Cannot modify a deleted transaction tombstone', 'TOMBSTONE_FINAL', existing);
        }
        if (Number(protocolVersion) >= 2 && (expectedRevision === undefined || expectedRevision === null)) {
          throw new ConflictError(
            'expectedRevision is required for protocol v2 updates',
            'REVISION_CONFLICT',
            existing
          );
        }
        if (expectedRevision !== undefined && expectedRevision !== null && existing.revision !== Number(expectedRevision)) {
          throw new ConflictError(
            `Revision conflict: expected ${expectedRevision}, server has ${existing.revision}`,
            'REVISION_CONFLICT',
            existing
          );
        }
      }

      const nextRevision = existing ? existing.revision + 1 : 1;
      const isDelete = operation === 'delete' || Boolean(txData.isDeleted);

      // Park — never silently drop — any transaction whose balance effect cannot
      // be applied. Two cases:
      //   * `quarantined` accounts accept no deltas from ANY client, so a v2
      //     write would otherwise be stored with the effect silently dropped.
      //   * legacy (< v2) clients are not trusted to drive `ledger_derived`
      //     deltas, so their writes are parked for review instead.
      const draftEffects = computeTxEffects({
        type: txData.type ?? existing?.type,
        amount: txData.amount ?? existing?.amount,
        fee: txData.fee ?? existing?.fee,
        account: txData.account ?? existing?.account,
        toAccount: txData.toAccount ?? existing?.toAccount,
        accountLocalId: txData.accountLocalId ?? existing?.accountLocalId,
        toAccountLocalId: txData.toAccountLocalId ?? existing?.toAccountLocalId,
        isDeleted: false,
      });
      let isPreCutoverPendingReview = false;
      for (const eff of draftEffects) {
        const targetAcc = await resolveAccount({ userId, accountRef: eff.accountRef, session, AccountModel: AccModel });
        if (!targetAcc) continue;
        if (targetAcc.balanceMode === 'quarantined') {
          isPreCutoverPendingReview = true;
          break;
        }
        if (Number(protocolVersion) < 2 && targetAcc.balanceMode === 'ledger_derived') {
          isPreCutoverPendingReview = true;
          break;
        }
      }

      // Reverse any prior active ledger events for this transaction on update/delete
      if (existing) {
        const priorEvents = await LedgerModel.find({
          userId,
          txLocalId: existing.localId,
          eventType: { $ne: 'reversal' },
        }).session(session);

        const existingReversals = await LedgerModel.find({
          userId,
          txLocalId: existing.localId,
          eventType: 'reversal',
        }).session(session);

        const reversedIds = new Set(existingReversals.map((r) => r.reversesEventId).filter(Boolean));

        for (const ev of priorEvents) {
          if (reversedIds.has(ev.eventId)) continue;
          const acc = await resolveAccount({ userId, accountRef: ev.accountLocalId, session, AccountModel: AccModel });
          if (acc && acc.balanceMode === 'ledger_derived') {
            const nextSeq = (acc.ledgerSeq || 0) + 1;
            const revKey = `${existing.localId}:rev:${nextRevision}:reversal:${ev.eventId}`;
            const alreadyReversed = await LedgerModel.findOne({ userId, idempotencyKey: revKey }).session(session);
            if (!alreadyReversed) {
              await LedgerModel.create(
                [
                  {
                    userId,
                    accountId: acc._id,
                    accountLocalId: acc.localId,
                    eventId: crypto.randomUUID(),
                    txLocalId: existing.localId,
                    txRevision: nextRevision,
                    eventType: 'reversal',
                    delta: -ev.delta,
                    seq: nextSeq,
                    idempotencyKey: revKey,
                    reversesEventId: ev.eventId,
                  },
                ],
                { session }
              );
              await AccModel.updateOne(
                { _id: acc._id, userId },
                { $inc: { balance: -ev.delta, ledgerSeq: 1, revision: 1 } },
                { session }
              );
            }
          }
        }
      }

      const updatedTx = await TxModel.findOneAndUpdate(
        { userId, localId: txData.localId },
        {
          $set: {
            type: txData.type ?? existing?.type,
            // Persist at currency precision so the stored amount, the ledger
            // delta and every later sum agree exactly (round once, at the write).
            amount: roundMoney(txData.amount ?? existing?.amount),
            fee: roundMoney(txData.fee ?? existing?.fee ?? 0),
            category: txData.category ?? existing?.category ?? '',
            account: txData.account ?? existing?.account ?? '',
            toAccount: txData.toAccount ?? existing?.toAccount ?? '',
            accountLocalId: txData.accountLocalId ?? existing?.accountLocalId ?? null,
            toAccountLocalId: txData.toAccountLocalId ?? existing?.toAccountLocalId ?? null,
            date: txData.date ?? existing?.date,
            note: txData.note ?? existing?.note ?? '',
            receiptImage: txData.receiptImage ?? existing?.receiptImage ?? null,
            clientUpdatedAt: txData.clientUpdatedAt ?? new Date(),
            isDeleted: isDelete,
            revision: nextRevision,
            ledgerStatus: isPreCutoverPendingReview ? 'pre_cutover_pending_review' : 'ledger_applied',
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true, session }
      );

      // Create durable UploadReceipt + transition DeviceSyncState reportedPendingRefs atomically
      const existingReceipt = await ReceiptModel.findOne({
        userId,
        localId: updatedTx.localId,
        txRevision: nextRevision,
      }).session(session);

      let receipt = existingReceipt;
      if (!receipt) {
        const createdReceipts = await ReceiptModel.create(
          [{ userId, localId: updatedTx.localId, deviceId: deviceId || null, txRevision: nextRevision }],
          { session }
        );
        receipt = createdReceipts[0];
      }

      if (DeviceModel && typeof DeviceModel.updateMany === 'function') {
        await DeviceModel.updateMany(
          { userId, 'reportedPendingRefs.localId': updatedTx.localId },
          {
            $set: {
              'reportedPendingRefs.$[elem].state': 'uploaded',
              'reportedPendingRefs.$[elem].uploadedAt': new Date(),
              'reportedPendingRefs.$[elem].receiptId': receipt?._id || null,
            },
          },
          { arrayFilters: [{ 'elem.localId': updatedTx.localId }], session }
        );
      }

      if (!isDelete && !isPreCutoverPendingReview) {
        const effects = computeTxEffects(updatedTx);
        for (const eff of effects) {
          const acc = await resolveAccount({ userId, accountRef: eff.accountRef, session, AccountModel: AccModel });
          if (acc && acc.balanceMode === 'ledger_derived') {
            const nextSeq = (acc.ledgerSeq || 0) + 1;
            const idempotencyKey = `${updatedTx.localId}:rev:${nextRevision}:${eff.eventType}`;
            const alreadyApplied = await LedgerModel.findOne({ userId, idempotencyKey }).session(session);
            if (!alreadyApplied) {
              await LedgerModel.create(
                [
                  {
                    userId,
                    accountId: acc._id,
                    accountLocalId: acc.localId,
                    eventId: crypto.randomUUID(),
                    txLocalId: updatedTx.localId,
                    txRevision: nextRevision,
                    eventType: eff.eventType,
                    delta: eff.delta,
                    seq: nextSeq,
                    idempotencyKey,
                  },
                ],
                { session }
              );
              await AccModel.updateOne(
                { _id: acc._id, userId },
                { $inc: { balance: eff.delta, ledgerSeq: 1, revision: 1 } },
                { session }
              );
            }
          }
        }
      }

      result = {
        transaction: updatedTx,
        revision: nextRevision,
        deduplicated: false,
        // Phase 0: the caller must surface a parked write separately instead of
        // reporting it as synced — the row is durable but its balance effect was
        // intentionally not applied.
        pendingReview: isPreCutoverPendingReview,
      };
    });
  } catch (err) {
    // Concurrent duplicate request hit E11000 and aborted cleanly: return canonical existing record
    if (err?.code === 11000) {
      const canonical = await TxModel.findOne({ userId, localId: txData.localId });
      if (canonical) {
        return {
          transaction: canonical,
          revision: canonical.revision,
          deduplicated: true,
          pendingReview: canonical.ledgerStatus === 'pre_cutover_pending_review',
        };
      }
    }
    throw err;
  } finally {
    await session.endSession();
  }

  return result;
}

module.exports = {
  ConflictError,
  computeTxEffects,
  resolveAccount,
  applyAtomicTransaction,
};
