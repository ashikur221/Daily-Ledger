import api from './api';

/**
 * Batch 4 (F5) — read/recovery client for server-side parked writes.
 *
 * These endpoints are authenticated and user-scoped (the server derives the
 * owner from the access token). The client only ever:
 *   - lists parked writes and their available action, and
 *   - acknowledges a refused balance snapshot.
 * It never applies a balance or promotes the ledger — a parked transaction is
 * surfaced as blocked by the server and can only be inspected.
 */

/**
 * List the active user's parked writes (refused balance snapshots and parked
 * transactions), each with a `resolution` descriptor describing whether a safe
 * action is available.
 */
export const listParkedWrites = async () => {
  const { data } = await api.get('/recovery/pending');
  return data;
};

/**
 * Acknowledge (close) a refused balance snapshot. Idempotent: a repeat call
 * preserves the original resolution. `kind` must be 'refused_balance_snapshot';
 * a parked transaction is rejected by the server as blocked.
 */
export const resolveParkedWrite = async ({ kind, id, action = 'acknowledge', note } = {}) => {
  const { data } = await api.post(`/recovery/pending/${encodeURIComponent(id)}/resolve`, {
    kind,
    action,
    note: note ?? null,
  });
  return data;
};
