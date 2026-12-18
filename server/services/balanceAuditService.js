const Account = require('../models/Account');
const Transaction = require('../models/Transaction');
const BalanceLedger = require('../models/BalanceLedger');
const { roundMoney, sumMoney, nearlyEqualMoney } = require('./money');

/**
 * Strictly read-only balance integrity audit for a user.
 * Never repairs, writes, or mutates any database records.
 */
async function auditUserBalances(userId, deps = {}) {
  const AccModel = deps.Account || Account;
  const TxModel = deps.Transaction || Transaction;
  const LedgerModel = deps.BalanceLedger || BalanceLedger;

  const [accounts, ledgerEvents, pendingReviewTxs] = await Promise.all([
    AccModel.find({ userId, isDeleted: false }),
    LedgerModel.find({ userId }),
    TxModel.find({ userId, ledgerStatus: 'pre_cutover_pending_review', isDeleted: false }),
  ]);

  const eventsByAccount = new Map();
  const seenIdempotencyKeys = new Set();
  const duplicateKeys = [];
  const transferPairs = new Map();

  for (const ev of ledgerEvents) {
    if (seenIdempotencyKeys.has(ev.idempotencyKey)) {
      duplicateKeys.push({ eventId: ev.eventId, idempotencyKey: ev.idempotencyKey });
    } else {
      seenIdempotencyKeys.add(ev.idempotencyKey);
    }

    const accKey = String(ev.accountLocalId);
    if (!eventsByAccount.has(accKey)) eventsByAccount.set(accKey, []);
    eventsByAccount.get(accKey).push(ev);

    if (ev.eventType === 'transfer_debit' || ev.eventType === 'transfer_credit') {
      const pairKey = `${ev.txLocalId}:${ev.txRevision}`;
      if (!transferPairs.has(pairKey)) transferPairs.set(pairKey, { debits: 0, credits: 0, txLocalId: ev.txLocalId, txRevision: ev.txRevision });
      const pair = transferPairs.get(pairKey);
      if (ev.eventType === 'transfer_debit') pair.debits += 1;
      else pair.credits += 1;
    }
  }

  const discrepancies = [];
  const quarantinedAccounts = [];

  for (const acc of accounts) {
    if (acc.balanceMode === 'quarantined') {
      quarantinedAccounts.push({ localId: acc.localId, name: acc.name, balance: acc.balance });
      continue;
    }
    if (acc.balanceMode !== 'ledger_derived') continue;

    const evs = eventsByAccount.get(String(acc.localId)) || [];
    // The expected balance is `openingBalance + Σ(delta)`, summed unrounded and
    // rounded once. Comparison tolerates sub-cent binary drift so a correct
    // ledger is never reported as a discrepancy.
    const ledgerSum = sumMoney(evs.map((e) => e.delta));
    const expectedBalance = roundMoney((Number(acc.openingBalance) || 0) + ledgerSum);

    if (!nearlyEqualMoney(expectedBalance, acc.balance)) {
      discrepancies.push({
        accountLocalId: acc.localId,
        name: acc.name,
        storedBalance: Number(acc.balance),
        expectedBalance,
        diff: roundMoney(Number(acc.balance) - expectedBalance),
      });
    }
  }

  const incompleteTransfers = [];
  for (const pair of transferPairs.values()) {
    if (pair.debits !== pair.credits) {
      incompleteTransfers.push(pair);
    }
  }

  return {
    ok:
      discrepancies.length === 0 &&
      duplicateKeys.length === 0 &&
      incompleteTransfers.length === 0 &&
      quarantinedAccounts.length === 0 &&
      pendingReviewTxs.length === 0,
    discrepancies,
    duplicateKeys,
    incompleteTransfers,
    quarantinedAccounts,
    pendingReviewCount: pendingReviewTxs.length,
  };
}

module.exports = { auditUserBalances };
