/**
 * Phase 4C — Resolve a transaction's account reference to a concrete account.
 *
 * Pure, dependency-free so the resolution rules can be exercised directly by
 * unit tests (no IndexedDB / React needed).
 *
 * A transaction may reference an account by its stable `accountLocalId` (new
 * records) or, for legacy records written before local IDs were stamped, only by
 * its display `name`. Rules:
 *   - A stable localId always wins; it survives renames.
 *   - A name is a fallback for legacy records ONLY when it is unambiguous. If
 *     several active accounts share the name, the reference is rejected rather
 *     than guessed — a wrong pick would move the wrong account's balance.
 *   - A reference that matches nothing is reported as `missing` so callers can
 *     decide (e.g. never auto-create a phantom account while reverting).
 *
 * @param {object[]} accounts  active (non-deleted) accounts for the user
 * @param {{ accountLocalId?: string|null, name?: string|null }} ref
 * @returns {{ account: object|null, reason: 'localId'|'name'|'ambiguous'|'missing' }}
 */
export function resolveAccountRef(accounts, { accountLocalId, name } = {}) {
  const list = Array.isArray(accounts) ? accounts.filter((a) => a && !a.isDeleted) : [];

  const id = accountLocalId ? String(accountLocalId).trim() : '';
  if (id) {
    const byId = list.filter((a) => String(a.localId) === id);
    if (byId.length === 1) return { account: byId[0], reason: 'localId' };
    // A supplied localId is the durable reference: if it no longer resolves, the
    // account was deleted. Falling back to a same-named account could silently
    // target the wrong one, so this is reported as missing.
    return { account: null, reason: 'missing' };
  }

  const trimmed = String(name || '').trim();
  if (!trimmed) return { account: null, reason: 'missing' };

  const lower = trimmed.toLowerCase();
  const byName = list.filter((a) => String(a.name || '').trim().toLowerCase() === lower);
  if (byName.length === 1) return { account: byName[0], reason: 'name' };
  if (byName.length > 1) return { account: null, reason: 'ambiguous' };
  return { account: null, reason: 'missing' };
}
