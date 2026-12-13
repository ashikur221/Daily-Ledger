const crypto = require('node:crypto');
const mongoose = require('mongoose');
const Account = require('../models/Account');
const Transaction = require('../models/Transaction');
const BalanceLedger = require('../models/BalanceLedger');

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

function computeTxEffects(tx) {
  if (!tx || tx.isDeleted) return [];
  const amount = Number(tx.amount) || 0;
  if (amount <= 0) return [];

  if (tx.type === 'income') {
    return [{ accountRef: tx.accountLocalId || tx.account, eventType: 'income', delta: amount }];
  }
  if (tx.type === 'expense') {
    return [{ accountRef: tx.accountLocalId || tx.account, eventType: 'expense', delta: -amount }];
  }
  if (tx.type === 'transfer') {
    const effects = [];
    if (tx.accountLocalId || tx.account) {
      effects.push({ accountRef: tx.accountLocalId || tx.account, eventType: 'transfer_debit', delta: -amount });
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

  let acc = await AccountModel.findOne({ userId, localId: trimmed, isDeleted: false }).session(session);
  if (acc) return acc;

  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  acc = await AccountModel.findOne({
    userId,
    name: new RegExp(`^${escaped}$`, 'i'),
    isDeleted: false,
  }).session(session);
  return acc;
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
  deps = {},
}) {
  const conn = deps.mongoose || mongoose;
  const TxModel = deps.Transaction || Transaction;
  const AccModel = deps.Account || Account;
  const LedgerModel = deps.BalanceLedger || BalanceLedger;

  const session = await conn.startSession();
  let result = null;

  try {
    await session.withTransaction(async () => {
      const existing = await TxModel.findOne({ userId, localId: txData.localId }).session(session);

      if (existing) {
        if (existing.isDeleted && operation !== 'delete') {
          throw new ConflictError('Cannot modify a deleted transaction tombstone', 'TOMBSTONE_FINAL', existing);
        }
        if (expectedRevision !== undefined && existing.revision !== Number(expectedRevision)) {
          throw new ConflictError(
            `Revision conflict: expected ${expectedRevision}, server has ${existing.revision}`,
            'REVISION_CONFLICT',
            existing
          );
        }
      }

      const nextRevision = existing ? existing.revision + 1 : 1;
      const isDelete = operation === 'delete' || Boolean(txData.isDeleted);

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
            amount: txData.amount ?? existing?.amount,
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
            ledgerStatus: 'ledger_applied',
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true, session }
      );

      if (!isDelete) {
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

      result = { transaction: updatedTx, revision: nextRevision };
    });
  } catch (err) {
    // Concurrent duplicate request hit E11000 and aborted cleanly: return canonical existing record
    if (err?.code === 11000) {
      const canonical = await TxModel.findOne({ userId, localId: txData.localId });
      if (canonical) {
        return { transaction: canonical, revision: canonical.revision, deduplicated: true };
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
