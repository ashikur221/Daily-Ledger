import { v4 as uuidv4 } from 'uuid';
import db, { getScopedRecords } from '../db/localDb';
import { queueSync, getActiveUserId } from './syncService';
import { stampOwnership, preserveOwnership } from '../db/userScope';
import { isServerDerivedAccount } from '../utils/balanceRules';
import { resolveAccountRef } from '../utils/accountResolution';
import { addMoney, isValidMoneyAmount, roundMoney } from '../utils/money';

/**
 * Fetch all active accounts from local Dexie database for the active user
 */
export async function getAllAccounts() {
  try {
    return await getScopedRecords('accounts', getActiveUserId());
  } catch (err) {
    console.error('Error getting accounts:', err);
    return [];
  }
}

/**
 * Adjust the balance of an account by a delta amount.
 *
 * The account is resolved by its stable `accountLocalId` when supplied, falling
 * back to the display name only for legacy records — and only when that name is
 * unambiguous (see `resolveAccountRef`). If the account does not exist yet the
 * caller may opt into auto-creation (`allowCreate`, default true).
 *
 * @param {string} accountName - Name of the account (e.g. "bKash", "Cash in Hand", "City Bank")
 * @param {number} delta - Positive to add money, negative to subtract money
 * @param {string} defaultType - 'cash' | 'bank' | 'mfs' | 'fdr' | 'asset'
 * @param {{ accountLocalId?: string|null, allowCreate?: boolean }} [options]
 *   - `accountLocalId`: stable reference; preferred over the name.
 *   - `allowCreate`: when false, a missing account is NOT created (used while
 *     reverting a transaction so a renamed/deleted account can never spawn a
 *     phantom account). Defaults to true.
 */
export async function adjustAccountBalance(accountName, delta, defaultType = 'bank', options = {}) {
  const { accountLocalId = null, allowCreate = true } = options;
  const name = (accountName || '').trim();
  const providedLocalId = Boolean(accountLocalId && String(accountLocalId).trim());
  if ((!name && !providedLocalId) || !delta) return null;
  // Round the delta once, at the write boundary. A non-finite, sub-minor-unit
  // or zero delta is a no-op rather than a balance-corrupting write.
  const numDelta = roundMoney(delta);
  if (numDelta === 0) return null;

  try {
    const myUserId = getActiveUserId();
    const all = await getScopedRecords('accounts', myUserId);
    const { account: existing, reason } = resolveAccountRef(all, { accountLocalId, name });

    // Never guess and never silently create a phantom account: an ambiguous name,
    // a reference to a deleted account, or a revert (`allowCreate: false`) is
    // surfaced instead of writing a balance to the wrong/new account.
    if (!existing && (reason !== 'missing' || !allowCreate || providedLocalId)) {
      window.dispatchEvent(new CustomEvent('daily_ledger:account_unresolved', {
        detail: { name, accountLocalId, reason, delta: numDelta },
      }));
      return null;
    }

    let updatedAccount;
    const now = new Date();

    if (existing) {
      // Phase 4B: a ledger_derived / quarantined account's balance is owned by
      // the server ledger. A client-written balance would be refused by the
      // server and must never be trusted locally, so no local balance is
      // written or queued; the authoritative value is applied by reconciliation
      // after sync.
      if (isServerDerivedAccount(existing)) {
        return existing;
      }

      const newBal = addMoney(existing.balance, numDelta);
      updatedAccount = preserveOwnership({
        ...existing,
        balance: newBal,
        synced: false,
        clientUpdatedAt: now,
      }, existing);
      await db.accounts.put(updatedAccount);
      await queueSync('accounts', updatedAccount.localId, 'update', updatedAccount);
    } else {
      // Determine probable type from name
      let detectedType = defaultType;
      const lower = name.toLowerCase();
      if (lower.includes('cash')) detectedType = 'cash';
      else if (lower.includes('bkash') || lower.includes('nagad') || lower.includes('rocket') || lower.includes('upay')) {
        detectedType = 'mfs';
      } else if (lower.includes('fdr') || lower.includes('dps') || lower.includes('deposit')) {
        detectedType = 'fdr';
      } else if (lower.includes('gold') || lower.includes('land') || lower.includes('asset') || lower.includes('property')) {
        detectedType = 'asset';
      }

      updatedAccount = stampOwnership({
        localId: uuidv4(),
        name,
        type: detectedType,
        balance: numDelta,
        institution: '',
        accountNumber: '',
        notes: '',
        synced: false,
        isDeleted: 0,
        clientUpdatedAt: now,
      }, myUserId);
      await db.accounts.add(updatedAccount);
      await queueSync('accounts', updatedAccount.localId, 'create', updatedAccount);
    }

    window.dispatchEvent(new CustomEvent('daily_ledger:data_updated', { detail: { account: updatedAccount } }));
    return updatedAccount;
  } catch (err) {
    console.error('Error adjusting account balance:', err);
    throw err;
  }
}

/**
 * Execute an inter-account transfer (e.g. Bank to bKash, ATM withdrawal to Cash)
 *
 * @param {Object} params
 * @param {string} params.fromAccount - Source account name
 * @param {string} params.toAccount - Destination account name
 * @param {number} params.amount - Principal transfer amount
 * @param {number} [params.fee=0] - Optional transfer fee (e.g. bKash cash out fee)
 * @param {Date|string} [params.date=new Date()] - Date of transfer
 * @param {string} [params.note=''] - Optional note
 */
export async function recordInterAccountTransfer({
  fromAccount,
  toAccount,
  amount,
  fee = 0,
  date = new Date(),
  note = '',
}) {
  const fromName = (fromAccount || '').trim();
  const toName = (toAccount || '').trim();
  // Round both principal and fee once, at the boundary, so the debit
  // (amount + fee) and the credit (amount) are computed at currency precision.
  const numAmount = roundMoney(amount);
  const numFee = roundMoney(Math.max(0, Number(fee) || 0));

  if (!fromName || !toName) {
    throw new Error('Please select both source and destination accounts.');
  }
  if (fromName.toLowerCase() === toName.toLowerCase()) {
    throw new Error('Source and destination accounts must be different.');
  }
  if (!isValidMoneyAmount(amount)) {
    throw new Error('Please enter a valid transfer amount.');
  }

  const now = new Date();
  const txDate = date ? new Date(date) : now;

  const myUserId = getActiveUserId();

  // Resolve both accounts up front. A transfer references existing accounts, so
  // an ambiguous name or a missing account is rejected rather than silently
  // spawning a phantom account. The resolved localIds are then stamped on the
  // transaction so every later reference (incl. reversal) is stable and survives
  // a rename.
  const all = await getScopedRecords('accounts', myUserId);
  const fromRef = resolveAccountRef(all, { name: fromName });
  const toRef = resolveAccountRef(all, { name: toName });
  if (!fromRef.account) {
    throw new Error(fromRef.reason === 'ambiguous'
      ? `Source account name "${fromName}" is ambiguous.`
      : `Source account "${fromName}" was not found.`);
  }
  if (!toRef.account) {
    throw new Error(toRef.reason === 'ambiguous'
      ? `Destination account name "${toName}" is ambiguous.`
      : `Destination account "${toName}" was not found.`);
  }
  const fromId = fromRef.account.localId;
  const toId = toRef.account.localId;

  // 1. Deduct (amount + fee) from source
  await adjustAccountBalance(fromName, -addMoney(numAmount, numFee), 'bank', { accountLocalId: fromId, allowCreate: false });

  // 2. Add amount to destination
  await adjustAccountBalance(toName, numAmount, 'bank', { accountLocalId: toId, allowCreate: false });

  // 3. Create a single audit transaction record of type 'transfer'
  const transferTx = stampOwnership({
    localId: uuidv4(),
    type: 'transfer',
    amount: numAmount,
    fee: numFee,
    category: 'Transfer',
    account: fromName,
    toAccount: toName,
    accountLocalId: fromId,
    toAccountLocalId: toId,
    date: txDate,
    note: note ? note.trim() : `Transfer from ${fromName} to ${toName}${numFee > 0 ? ` (Fee: ৳${numFee})` : ''}`,
    synced: false,
    isDeleted: 0,
    clientUpdatedAt: now,
  }, myUserId);

  await db.transactions.add(transferTx);
  await queueSync('transactions', transferTx.localId, 'create', transferTx);

  window.dispatchEvent(new CustomEvent('daily_ledger:data_updated', { detail: { transferTx } }));
  return transferTx;
}
