import db from '../db/localDb';
import api from './api';
import { mergeServerAccountRecord } from '../utils/balanceRules';

const LAST_SYNC_KEY = 'daily_ledger_last_sync_time';

// Batch 2 — bounded retry policy for the offline write queue. A write that
// cannot be applied is retried with exponential backoff up to MAX_SYNC_RETRIES
// attempts; after that it is durably flagged `needsAttention` (the queue row is
// NEVER deleted) so it stops auto-retrying but stays recoverable.
const MAX_SYNC_RETRIES = 5;
const RETRY_BASE_DELAY_MS = 1000;
const RETRY_MAX_DELAY_MS = 60000;

let _activeUserId = null;
let _syncEpoch = 0;

/**
 * Compute the next retry state for a queue row (the patch to persist). Bounded:
 * after MAX_SYNC_RETRIES the row is flagged `needsAttention` and left in place —
 * a financial write is never dropped, only parked until the user retries it.
 */
const nextRetryState = (item) => {
  const retries = (item.retries || 0) + 1;
  if (retries >= MAX_SYNC_RETRIES) {
    return { retries, needsAttention: true, nextAttemptAt: null };
  }
  const delay = Math.min(RETRY_BASE_DELAY_MS * 2 ** (retries - 1), RETRY_MAX_DELAY_MS);
  return { retries, needsAttention: false, nextAttemptAt: Date.now() + delay };
};

export const setActiveUserId = (userId) => {
  const next = userId ? String(userId) : null;
  if (_activeUserId !== next) {
    _syncEpoch += 1;
    _activeUserId = next;
  }
};

export const getActiveUserId = () => _activeUserId;
export const getSyncEpoch = () => _syncEpoch;
export const bumpSyncEpoch = () => {
  _syncEpoch += 1;
  return _syncEpoch;
};

/**
 * Fence in-flight syncs and clear session-level sync cursor without
 * deleting any user's pending syncQueue or unresolved syncConflicts.
 */
export const clearLocalUserData = async () => {
  bumpSyncEpoch();
  setActiveUserId(null);
  localStorage.removeItem(LAST_SYNC_KEY);
  window.dispatchEvent(new CustomEvent('daily_ledger:data_updated', { detail: { cleared: true } }));
  window.dispatchEvent(new CustomEvent('daily_ledger:notifications_updated'));
};

/**
 * Batch 2C Phase 0: persist a server-reported rejection and only then de-queue
 * the local write. A rejection is one of:
 *   - a conflict (`REVISION_CONFLICT`, `TOMBSTONE_FINAL`, ...),
 *   - a refused legacy snapshot (`PROTOCOL_UPGRADE_REQUIRED`),
 *   - a write the server durably stored but did not apply
 *     (`PENDING_LEDGER_REVIEW` — parked for ledger review).
 * The rejected local version is always retained in `syncConflicts`, so the
 * record is recoverable and nothing is silently discarded. The queue row is
 * deleted LAST: if this throws, the write stays queued and retryable.
 */
const persistServerRejection = async ({ entity, conflict, myUserId }) => {
  const localRecord = await db[entity].get(conflict.localId);

  // Dedupe: a rejection that recurs across retries updates its single row
  // instead of piling up duplicates. The first captured local snapshot is
  // never replaced by null, so the original rejected edit is always kept.
  const existingConflict = await db.syncConflicts
    .where({ userId: myUserId, entity, localId: conflict.localId })
    .first();

  const conflictRow = {
    userId: myUserId,
    entity,
    localId: conflict.localId,
    code: conflict.code || 'REVISION_CONFLICT',
    serverRevision: conflict.serverRevision ?? null,
    serverRecord: conflict.serverRecord || null,
    localRecord: localRecord || existingConflict?.localRecord || null,
    resolution: conflict.serverRecord ? 'server_wins' : 'pending',
    createdAt: new Date(),
  };

  // Persist the conflict FIRST so the rejected local version is durable
  // before the live record is touched. If this throws, the queue row is
  // left intact and the write stays retryable — nothing is lost.
  if (existingConflict) {
    await db.syncConflicts.update(existingConflict.id, conflictRow);
  } else {
    await db.syncConflicts.add(conflictRow);
  }

  // Guard against a missing server record: only converge when an
  // authoritative copy exists. A missing server record must never
  // overwrite or drop the preserved local edit.
  //
  // M1: this write was REFUSED or PARKED — it was never applied. Converging the
  // local copy to the authoritative server record must therefore keep it
  // `synced: false`; a parked/refused write must never be represented as
  // `synced: true`, which any `synced`-keyed consumer would misread as applied.
  if (conflict.serverRecord) {
    await db[entity].put({
      ...conflict.serverRecord,
      userId: myUserId,
      synced: false,
      baseRevision: conflict.serverRecord.revision ?? conflict.serverRevision ?? 1,
    });
  } else {
    console.warn('Sync conflict without a server record; local edit preserved for review:', conflict.localId);
  }

  // De-queue only AFTER the conflict (and its local snapshot) is safely
  // persisted. This stops the infinite retry loop while keeping the record
  // recoverable from syncConflicts.
  await db.syncQueue
    .where({ userId: myUserId, entity, localId: conflict.localId })
    .delete();
};

/**
 * 1. PUSH: Flush local changes to the server
 */
export const flushSyncQueue = async () => {
  const myUserId = getActiveUserId();
  const myEpoch = getSyncEpoch();
  if (!myUserId) return { synced: 0, failed: 0, conflicts: 0, pendingReview: 0, needsAttention: 0 };

  const pending = await db.syncQueue.where('userId').equals(myUserId).toArray();

  // Batch 2 (L4): a write already flagged `needsAttention`, or still inside its
  // backoff window, is NOT eligible this pass. It stays durably queued as the
  // `failed/needsAttention` outcome (retried automatically once the backoff
  // elapses, or explicitly via `retryNeedsAttention`) — never deleted here.
  const now = Date.now();
  const due = pending.filter(
    (item) => !item.needsAttention && (!item.nextAttemptAt || item.nextAttemptAt <= now)
  );
  if (due.length === 0) return { synced: 0, failed: 0, conflicts: 0, pendingReview: 0, needsAttention: 0 };

  const byEntity = due.reduce((acc, item) => {
    if (!acc[item.entity]) acc[item.entity] = [];
    acc[item.entity].push(item);
    return acc;
  }, {});

  let totalSynced = 0;
  let totalFailed = 0;
  let totalConflicts = 0;
  let totalPendingReview = 0;
  let totalNeedsAttention = 0;
  let totalOrphanedRemoved = 0;

  for (const [entity, items] of Object.entries(byEntity)) {
    if (myEpoch !== getSyncEpoch() || myUserId !== getActiveUserId()) {
      return { synced: totalSynced, failed: totalFailed, aborted: true };
    }
    try {
      const orphanedIds = [];
      const records = await Promise.all(
        items.map(async (item) => {
          const record = await db[entity].get(item.localId);
          if (!record) {
            orphanedIds.push(item.id);
            return null;
          }
          return {
            ...record,
            expectedRevision: record.baseRevision ?? record.revision ?? null,
          };
        })
      );

      if (orphanedIds.length > 0) {
        await Promise.all(orphanedIds.map((id) => db.syncQueue.delete(id)));
        totalOrphanedRemoved += orphanedIds.length;
      }

      const validRecords = records.filter(Boolean);
      if (validRecords.length === 0) continue;

      const { data } = await api.post(
        `/${entity}/sync`,
        { records: validRecords },
        { headers: { 'X-Ledger-Protocol-Version': '2' } }
      );

      // Fence: discard stale response if user logged out or switched accounts while in flight
      if (myEpoch !== getSyncEpoch() || myUserId !== getActiveUserId()) {
        return { synced: totalSynced, failed: totalFailed, aborted: true };
      }

      const itemByLocalId = new Map((data.syncedItems || []).map((si) => [si.localId, si]));
      await Promise.all(
        (data.synced || []).map(async (localId) => {
          const si = itemByLocalId.get(localId);
          const patch = { synced: true };
          if (si?.revision !== undefined) {
            patch.revision = si.revision;
            patch.baseRevision = si.revision;
            patch.localEditCount = 0;
          }
          await db[entity].update(localId, patch);
          await db.syncQueue.where({ userId: myUserId, entity, localId }).delete();
        })
      );

      // C4 + Phase 0: persist and resolve server-reported rejections. Without
      // this the rejected records stayed in the syncQueue and were retried
      // forever. The server is authoritative, so the local copy is converged to
      // the server record (server-wins) while the rejected local version is
      // retained in syncConflicts for later review — nothing is silently
      // discarded.
      const conflicts = Array.isArray(data.conflicts) ? data.conflicts : [];
      // Phase 0: server-parked writes (durable but deliberately not applied).
      // They must not be reported as synced, but they are durable server-side,
      // so they are surfaced as recoverable conflicts rather than retried forever.
      const pendingReview = Array.isArray(data.pendingReview) ? data.pendingReview : [];
      // Only these two sources may de-queue a write. Any other response shape
      // (unknown body, `upgradeRequired` without a per-record rejection, an
      // unrecognised 4xx) leaves the queue row intact.
      const rejections = [...conflicts, ...pendingReview];

      for (const conflict of rejections) {
        try {
          await persistServerRejection({ entity, conflict, myUserId });
        } catch (conflictErr) {
          // A failure applying one rejection must not discard anything: the queue
          // row is only removed after persistence succeeded, so on error the write
          // remains queued and the local record is untouched.
          console.error('Failed to persist sync conflict:', conflictErr);
        }
      }

      if (conflicts.length > 0) {
        window.dispatchEvent(
          new CustomEvent('daily_ledger:conflicts_updated', { detail: { count: conflicts.length } })
        );
      }
      if (pendingReview.length > 0) {
        console.warn(
          `${pendingReview.length} write(s) parked by the server for ledger review:`,
          pendingReview.map((p) => p.localId)
        );
        window.dispatchEvent(
          new CustomEvent('daily_ledger:conflicts_updated', { detail: { count: pendingReview.length } })
        );
      }

      totalSynced += (data.synced || []).length;
      totalFailed += data.failed || 0;
      totalConflicts += conflicts.length;
      totalPendingReview += pendingReview.length;

      // Batch 2 (L2/L4): a write the server neither applied nor durably rejected
      // (e.g. an account concurrent-revision race) is left queued. Apply the
      // bounded retry/backoff so it can never retry forever; after exhaustion it
      // becomes a durable `needsAttention` write rather than being discarded.
      for (const item of items) {
        const stillQueued = await db.syncQueue.get(item.id);
        if (!stillQueued) continue; // applied or durably rejected -> resolved
        const patch = nextRetryState(stillQueued);
        if (patch.needsAttention) totalNeedsAttention += 1;
        await db.syncQueue.update(item.id, patch);
      }
    } catch (err) {
      if (myEpoch !== getSyncEpoch() || myUserId !== getActiveUserId()) {
        return { synced: totalSynced, failed: totalFailed, aborted: true };
      }
      // Batch 2 (L4): bounded retry. The queue row is updated (never deleted);
      // after exhaustion it is durably flagged `needsAttention`.
      for (const item of items) {
        const patch = nextRetryState(item);
        if (patch.needsAttention) totalNeedsAttention += 1;
        await db.syncQueue.update(item.id, patch);
      }
      totalFailed += items.length;
    }
  }

  if (totalSynced > 0 || totalConflicts > 0 || totalPendingReview > 0 || totalOrphanedRemoved > 0) {
    window.dispatchEvent(new CustomEvent('daily_ledger:sync_completed'));
  }

  return {
    synced: totalSynced,
    failed: totalFailed,
    conflicts: totalConflicts,
    pendingReview: totalPendingReview,
    needsAttention: totalNeedsAttention,
  };
};

/**
 * 2. PULL: Fetch delta changes made from other devices and merge into IndexedDB
 * @param {boolean} forceFull - When true, ignores LAST_SYNC_KEY and fetches full records from cloud
 */
export const pullDeltaChanges = async (forceFull = false) => {
  const myUserId = getActiveUserId();
  const myEpoch = getSyncEpoch();
  if (!myUserId) return { pulled: 0 };

  try {
    let since = forceFull ? '' : (localStorage.getItem(LAST_SYNC_KEY) || '');

    // Auto-detect empty local database for this user
    if (!forceFull && since) {
      try {
        const [txCount, toolCount] = await Promise.all([
          db.transactions.where('userId').equals(myUserId).count(),
          db.tools.where('userId').equals(myUserId).count(),
        ]);
        if (txCount === 0 && toolCount === 0) {
          since = '';
        }
      } catch {}
    }

    const endpoint = since ? `/sync/pull?since=${encodeURIComponent(since)}` : '/sync/pull';

    const { data } = await api.get(endpoint);
    if (!data) return { pulled: 0 };
    if (myEpoch !== getSyncEpoch() || myUserId !== getActiveUserId()) {
      return { pulled: 0, aborted: true };
    }

    let pulledCount = 0;

    // A. Merge transactions
    if (Array.isArray(data.transactions) && data.transactions.length > 0) {
      for (const t of data.transactions) {
        const inQueue = await db.syncQueue.where({ userId: myUserId, entity: 'transactions', localId: t.localId }).first();
        if (!inQueue) {
          // C3: baseRevision MUST track the authoritative server revision. Fall back
          // to any previously stored value instead of blindly resetting to 1, which
          // used to push a stale expectedRevision and cause spurious 409s.
          const existingTx = await db.transactions.get(t.localId);
          await db.transactions.put({ ...t, userId: myUserId, baseRevision: t.revision ?? existingTx?.baseRevision ?? 1 });
          pulledCount++;
        }
      }
    }

    // B. Merge accounts
    if (Array.isArray(data.accounts) && data.accounts.length > 0) {
      for (const a of data.accounts) {
        const inQueue = await db.syncQueue.where({ userId: myUserId, entity: 'accounts', localId: a.localId }).first();
        if (!inQueue) {
          // C3: same revision-preservation rule as transactions above.
          // Phase 4B: merge over the existing local record so the server-owned
          // fields the pull payload omits (balanceMode/openingBalance/ledgerSeq/
          // ledgerCutoverAt) are preserved rather than wiped.
          const existingAcc = await db.accounts.get(a.localId);
          await db.accounts.put({ ...existingAcc, ...a, userId: myUserId, baseRevision: a.revision ?? existingAcc?.baseRevision ?? 1 });
          pulledCount++;
        }
      }
    }

    // C. Merge tools (debts/loans/repayments)
    if (Array.isArray(data.tools) && data.tools.length > 0) {
      for (const tool of data.tools) {
        const inQueue = await db.syncQueue.where({ userId: myUserId, entity: 'tools', localId: tool.localId }).first();
        if (!inQueue) {
          await db.tools.put({ ...tool, userId: myUserId });
          pulledCount++;
        }
      }
    }

    // Save latest sync timestamp
    if (data.serverTime) {
      localStorage.setItem(LAST_SYNC_KEY, data.serverTime);
    }

    return { pulled: pulledCount };
  } catch (err) {
    console.error('Pull delta error:', err);
    return { pulled: 0, error: err };
  }
};

/**
 * Phase 4B — reconcile local account snapshots against the authoritative server.
 *
 * Account balances can go stale locally: the pull delta skips any account with a
 * queued local write, and the server's `updatedAt` for that account does not
 * advance, so a later pull never returns it. This pass fetches the authoritative
 * `/accounts` list and merges it back with `mergeServerAccountRecord`, which:
 *   - corrects a stale snapshot balance (no queued write), and
 *   - adopts the server-ledger balance for a ledger_derived/quarantined account
 *     even while a local write is queued (a client balance is never trusted),
 *   - while never clobbering an unpushed local edit, a tombstone, or ownership.
 * Accounts whose (already authoritative) write is still queued are reported as
 * deferred and reconciled on a later pass once the queue drains.
 */
export const reconcileServerAccounts = async () => {
  const myUserId = getActiveUserId();
  const myEpoch = getSyncEpoch();
  if (!myUserId) return { reconciled: 0, deferred: 0 };

  let data;
  try {
    ({ data } = await api.get('/accounts'));
  } catch (err) {
    return { reconciled: 0, deferred: 0, error: err };
  }
  if (myEpoch !== getSyncEpoch() || myUserId !== getActiveUserId()) {
    return { reconciled: 0, deferred: 0, aborted: true };
  }

  const serverAccounts = Array.isArray(data?.accounts) ? data.accounts : [];
  let reconciled = 0;
  let deferred = 0;

  for (const serverAccount of serverAccounts) {
    if (!serverAccount?.localId) continue;
    const queued = await db.syncQueue
      .where({ userId: myUserId, entity: 'accounts', localId: serverAccount.localId })
      .first();
    const local = await db.accounts.get(serverAccount.localId);

    if (!local) {
      // A server-only account (created on another device) — adopt it as-is.
      await db.accounts.put({
        ...serverAccount,
        userId: myUserId,
        synced: true,
        isDeleted: serverAccount.isDeleted ? 1 : 0,
      });
      reconciled += 1;
      continue;
    }

    const merged = mergeServerAccountRecord(local, serverAccount, { hasQueuedWrite: Boolean(queued) });
    await db.accounts.put({ ...merged, userId: local.userId, localId: local.localId });
    if (queued) deferred += 1;
    else reconciled += 1;
  }

  if (reconciled > 0) {
    window.dispatchEvent(new CustomEvent('daily_ledger:data_updated', { detail: { reconciled } }));
  }
  return { reconciled, deferred };
};

/**
 * 3. COMPLETE TWO-WAY SYNC: Push local changes first, then pull remote deltas
 * @param {boolean} forceFull - When true, forces complete download of all records from cloud
 */
export const syncTwoWay = async (forceFull = false) => {
  // Push upstream
  const pushRes = await flushSyncQueue();
  // Pull downstream
  const pullRes = await pullDeltaChanges(forceFull);
  // Phase 4B: reconcile any account snapshots the pull left stale (e.g. skipped
  // because of a queued local write) against the authoritative server balances.
  const reconcileRes = await reconcileServerAccounts();

  // Trigger custom window event so open pages can refresh data automatically
  if (pullRes.pulled > 0 || reconcileRes.reconciled > 0) {
    window.dispatchEvent(new CustomEvent('daily_ledger:data_updated', { detail: pullRes }));
  }

  return {
    synced: pushRes.synced,
    pulled: pullRes.pulled,
    failed: pushRes.failed,
    conflicts: pushRes.conflicts ?? 0,
    pendingReview: pushRes.pendingReview ?? 0,
    needsAttention: pushRes.needsAttention ?? 0,
    reconciled: reconcileRes.reconciled ?? 0,
  };
};

let autoFlushTimer = null;

/**
 * Queue a record to be synced upstream and auto-flush in background if online
 */
export const queueSync = async (entity, localId, operation = 'upsert') => {
  const myUserId = getActiveUserId();
  if (!myUserId) return;

  await db.syncQueue.where({ userId: myUserId, entity, localId }).delete();
  await db.syncQueue.add({ userId: myUserId, entity, localId, operation, retries: 0, createdAt: new Date() });

  if (typeof navigator !== 'undefined' && navigator.onLine) {
    if (autoFlushTimer) clearTimeout(autoFlushTimer);
    autoFlushTimer = setTimeout(async () => {
      try {
        await flushSyncQueue();
        window.dispatchEvent(new CustomEvent('daily_ledger:sync_completed'));
      } catch {}
    }, 450);
  }
};

/**
 * Get count of pending sync records for the active user
 */
export const getPendingCount = async () => {
  const myUserId = getActiveUserId();
  if (!myUserId) return 0;
  return db.syncQueue.where('userId').equals(myUserId).count();
};

/**
 * Batch 2.1: count the active user's writes that exhausted their bounded retries
 * and are durably flagged `needsAttention`. Used to surface a user-facing count.
 * Scoped strictly to the active user; returns 0 when no identity is bound.
 */
export const getNeedsAttentionCount = async () => {
  const myUserId = getActiveUserId();
  if (!myUserId) return 0;
  return db.syncQueue
    .where('userId')
    .equals(myUserId)
    .filter((item) => item.needsAttention === true)
    .count();
};

/**
 * Batch 2 (L4): safe recovery for writes that exhausted their bounded retries
 * and were durably flagged `needsAttention`. Resets their retry state so the
 * next flush tries again; the queue row is never deleted, so nothing is lost if
 * the write fails again. Scoped strictly to the active user.
 *
 * Batch 2.1: only `needsAttention` rows are eligible — a row still inside its
 * backoff window is left untouched (the caller flushes afterwards, which applies
 * the existing bounded-retry rules and the conflict-first de-queue ordering).
 */
export const retryNeedsAttention = async () => {
  const myUserId = getActiveUserId();
  if (!myUserId) return { reset: 0 };
  const rows = await db.syncQueue
    .where('userId')
    .equals(myUserId)
    .filter((item) => item.needsAttention === true)
    .toArray();
  await Promise.all(
    rows.map((item) =>
      db.syncQueue.update(item.id, { retries: 0, needsAttention: false, nextAttemptAt: null })
    )
  );
  return { reset: rows.length };
};

/**
 * C4: list unresolved sync conflicts for the active user (newest first). Each row
 * keeps the rejected local record (`localRecord`) alongside the authoritative
 * `serverRecord`, so a losing edit can be inspected and restored rather than
 * silently discarded. Scoped strictly to the active user.
 */
export const getUnresolvedConflicts = async () => {
  const myUserId = getActiveUserId();
  if (!myUserId) return [];
  const rows = await db.syncConflicts.where('userId').equals(myUserId).toArray();
  return rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
};

/**
 * C4: discard a conflict by keeping the server version (already applied locally).
 * Only the active user's own conflict rows can be removed.
 */
export const dismissConflict = async (conflictId) => {
  const myUserId = getActiveUserId();
  if (!myUserId) return { dismissed: false };
  const conflict = await db.syncConflicts.get(conflictId);
  if (!conflict || conflict.userId !== myUserId) return { dismissed: false };
  await db.syncConflicts.delete(conflictId);
  window.dispatchEvent(new CustomEvent('daily_ledger:conflicts_updated'));
  return { dismissed: true };
};

/**
 * C4: restore the rejected local version of a conflicted record and re-queue it
 * for a revision-protected retry. The retry is rebased onto the current server
 * revision so it either succeeds or surfaces a fresh, recoverable conflict —
 * never a silent last-writer-wins overwrite. Scoped to the active user.
 */
export const restoreConflict = async (conflictId) => {
  const myUserId = getActiveUserId();
  if (!myUserId) return { restored: false };
  const conflict = await db.syncConflicts.get(conflictId);
  if (!conflict || conflict.userId !== myUserId) return { restored: false };
  const local = conflict.localRecord;
  if (!local) return { restored: false };

  const payload = { ...local, userId: myUserId, synced: false };
  if (conflict.entity === 'transactions' || conflict.entity === 'accounts') {
    const current = await db[conflict.entity].get(conflict.localId);
    payload.baseRevision =
      current?.baseRevision ?? current?.revision ?? conflict.serverRevision ?? null;
  }
  await db[conflict.entity].put(payload);
  await db.syncConflicts.delete(conflictId);
  await queueSync(conflict.entity, conflict.localId);
  window.dispatchEvent(new CustomEvent('daily_ledger:conflicts_updated'));
  return { restored: true };
};

/**
 * Listen for network restoration and auto-trigger two-way sync
 */
export const initNetworkSync = (onSyncComplete) => {
  const handleOnline = async () => {
    console.log('🌐 Network online — running full two-way sync...');
    const result = await syncTwoWay();
    if (onSyncComplete) onSyncComplete(result);
  };

  window.addEventListener('online', handleOnline);

  // Also auto-sync when tab gains focus (e.g. user unlocks phone or switches back to app)
  // Throttled to avoid rapid firing when opening/closing file pickers and dialogs
  let lastFocusSync = 0;
  const handleFocus = async () => {
    const now = Date.now();
    if (now - lastFocusSync < 20000) return; // at most once every 20 seconds
    lastFocusSync = now;

    if (navigator.onLine) {
      try {
        const result = await syncTwoWay();
        if (onSyncComplete && (result.synced > 0 || result.pulled > 0)) {
          onSyncComplete(result);
        }
      } catch (err) {
        console.warn('Background sync on focus deferred:', err);
      }
    }
  };

  window.addEventListener('focus', handleFocus);

  return () => {
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('focus', handleFocus);
  };
};
