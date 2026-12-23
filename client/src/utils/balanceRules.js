/**
 * Phase 4B — Authoritative account-balance rules.
 *
 * Pure, dependency-free so the money rules can be exercised directly by unit
 * tests (no IndexedDB / React / network needed).
 *
 * Owner-confirmed product definition:
 *   - Cash in Hand is the *actual* balance of the designated Money Bag / Cash
 *     account(s) — never inferred from total income minus total expenses.
 *   - Liquid Balance is the sum of all liquid accounts (bank / mfs / cash / other).
 *   - Bank balance stays separate and is counted only inside Liquid Balance.
 *   - Physical assets (asset) and fixed deposits (fdr) are non-liquid.
 *
 * Balance authority (`balanceMode`, mirrors the server Account enum):
 *   - `snapshot`       — the stored balance is client-authoritative.
 *   - `ledger_derived` — the stored balance is owned by the server ledger; a
 *                        client-written value must never be trusted.
 *   - `quarantined`    — accepts no deltas; the server value is authoritative.
 */

import { sumMoney, toMoney } from './money';

export const BALANCE_MODES = ['snapshot', 'ledger_derived', 'quarantined'];

const NON_LIQUID_TYPES = ['fdr', 'asset'];
// Client-editable account fields that a server reconciliation may adopt.
const SERVER_OWNED_FIELDS = [
  'name', 'type', 'institution', 'accountNumber', 'maturityDate',
  'notes', 'documentUrl', 'documentName', 'documentType',
];
// Immutable ledger metadata the client never owns.
const LEDGER_METADATA_FIELDS = ['balanceMode', 'openingBalance', 'ledgerCutoverAt', 'ledgerSeq'];

/**
 * Coerce any stored balance to a finite number. Missing / non-numeric / NaN /
 * non-finite values count as 0 so a single corrupt account cannot poison the
 * summary. (Delegates to the canonical money coercion.)
 */
export function toBalance(value) {
  return toMoney(value);
}

/** Liquid capital accounts (everything except physical assets and fixed deposits). */
export function isLiquidAccount(account) {
  return Boolean(account) && !NON_LIQUID_TYPES.includes(account.type);
}

/** The designated Money Bag / Cash account(s): type `cash` or a name mentioning cash. */
export function isCashAccount(account) {
  if (!account) return false;
  if (account.type === 'cash') return true;
  return /cash/i.test(String(account.name || ''));
}

/** True when the account's balance is owned by the server ledger, not the client. */
export function isServerDerivedAccount(account) {
  return account?.balanceMode === 'ledger_derived' || account?.balanceMode === 'quarantined';
}

/**
 * Compute the authoritative balance summary from the accounts alone.
 * Never derives a balance from transaction totals.
 *
 * @param {object[]} accounts
 * @returns {{ liquidBalance:number, cashInHand:number, hasCashAccount:boolean,
 *             hasLiquidAccount:boolean, liquidAccounts:object[], cashAccounts:object[] }}
 */
export function computeBalanceSummary(accounts) {
  const list = Array.isArray(accounts) ? accounts.filter(Boolean) : [];
  const liquidAccounts = list.filter(isLiquidAccount);
  const cashAccounts = liquidAccounts.filter(isCashAccount);
  // Sum unrounded and round once, at the boundary, so many accounts cannot
  // accumulate binary drift into the presented totals.
  const liquidBalance = sumMoney(liquidAccounts.map((a) => a.balance));
  const cashInHand = sumMoney(cashAccounts.map((a) => a.balance));
  return {
    liquidBalance,
    cashInHand,
    hasCashAccount: cashAccounts.length > 0,
    hasLiquidAccount: liquidAccounts.length > 0,
    liquidAccounts,
    cashAccounts,
  };
}

/**
 * Merge an authoritative server account into the local copy.
 *
 * Guarantees:
 *   - A queued (unpushed) local edit is never clobbered — its client-editable
 *     fields are preserved.
 *   - A client-written balance is never trusted for a `ledger_derived` /
 *     `quarantined` account: the authoritative server balance is adopted even
 *     while a local write is queued.
 *   - Server-owned ledger metadata is always adopted.
 *   - Tombstones (`isDeleted`) and revisions track the server.
 *
 * @param {object|null|undefined} local  current local record
 * @param {object} server                authoritative server record (must have localId)
 * @param {{ hasQueuedWrite?: boolean }} [options]
 * @returns {object} the record to persist locally
 */
export function mergeServerAccountRecord(local, server, { hasQueuedWrite = false } = {}) {
  if (!server || !server.localId) return local;
  const merged = { ...(local || {}) };

  for (const field of LEDGER_METADATA_FIELDS) {
    if (server[field] !== undefined) merged[field] = server[field];
  }

  if (hasQueuedWrite) {
    // An unpushed local edit owns every client-editable field; only the
    // server-owned ledger metadata (above) is adopted. The balance is adopted
    // solely when the server — not the client — owns it.
    if (isServerDerivedAccount(merged)) merged.balance = toBalance(server.balance);
    return merged;
  }

  for (const field of SERVER_OWNED_FIELDS) {
    if (server[field] !== undefined) merged[field] = server[field];
  }
  if (server.isDeleted !== undefined) merged.isDeleted = server.isDeleted ? 1 : 0;
  merged.balance = toBalance(server.balance);
  const revision = server.revision ?? merged.revision ?? 1;
  merged.revision = revision;
  merged.baseRevision = revision;
  merged.synced = true;
  return merged;
}
