import { useState, useEffect, useCallback } from 'react';
import { AlertTriangle } from 'lucide-react';
import { ICON_STROKE } from './AppIcons';
import {
  getNeedsAttentionCount,
  retryNeedsAttention,
  flushSyncQueue,
} from '../services/syncService';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';

/**
 * Phase 2.1 Batch 1 — user-recoverable `needsAttention` writes.
 *
 * A local write that exhausts its bounded retries (Batch 2 / L4) is durably
 * flagged `needsAttention` and excluded from automatic flushing until the user
 * retries it. The queue row is NEVER deleted or overwritten, so the financial
 * write is always recoverable. This banner surfaces the active user's count and
 * lets them re-arm those writes: `retryNeedsAttention` resets only the eligible
 * rows, then `flushSyncQueue` re-applies the existing bounded-retry rules and the
 * conflict-first de-queue ordering. If a write fails again it simply stays queued
 * — nothing is silently discarded and no financial data is overwritten.
 */
export default function NeedsAttentionBanner() {
  const { user } = useAuth();
  const toast = useToast();
  const [count, setCount] = useState(0);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setCount(await getNeedsAttentionCount());
    } catch {
      setCount(0);
    }
  }, []);

  useEffect(() => {
    if (!user) {
      setCount(0);
      return undefined;
    }
    load();
    const handler = () => load();
    window.addEventListener('daily_ledger:sync_completed', handler);
    window.addEventListener('daily_ledger:data_updated', handler);
    window.addEventListener('daily_ledger:conflicts_updated', handler);
    return () => {
      window.removeEventListener('daily_ledger:sync_completed', handler);
      window.removeEventListener('daily_ledger:data_updated', handler);
      window.removeEventListener('daily_ledger:conflicts_updated', handler);
    };
  }, [user, load]);

  const handleRetry = async () => {
    setBusy(true);
    try {
      // Reset ONLY the eligible (exhausted) rows; a write still inside its
      // backoff window is left untouched. Nothing is deleted here.
      const { reset } = await retryNeedsAttention();
      if (reset === 0) {
        await load();
        toast.info('No saved changes are waiting for a retry right now.');
        return;
      }

      // Re-use the existing bounded-retry flush (conflict-first ordering, revision
      // protection, durable retention). A write that fails again stays queued.
      const res = await flushSyncQueue();
      const remaining = await getNeedsAttentionCount();
      setCount(remaining);

      // Let dependent counters (pending badge, sync-conflict banner) refresh.
      window.dispatchEvent(new CustomEvent('daily_ledger:sync_completed'));

      if (remaining > 0) {
        toast.warning(
          `${remaining} saved ${remaining === 1 ? 'change' : 'changes'} still need attention. Nothing was discarded — they stay queued on this device.`
        );
      } else if (res.synced > 0) {
        toast.success(`Retried and synced ${res.synced} saved ${res.synced === 1 ? 'change' : 'changes'}.`);
      } else {
        toast.info(`${reset} saved ${reset === 1 ? 'change' : 'changes'} re-queued for another sync attempt.`);
      }
    } catch {
      toast.error('Could not retry the waiting changes. They remain queued and recoverable on this device.');
    } finally {
      setBusy(false);
    }
  };

  if (!user || count === 0) return null;

  return (
    <div
      className="panel"
      style={{
        borderLeft: '4px solid #f43f5e',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        flexWrap: 'wrap',
        marginBottom: '12px',
      }}
      role="alert"
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        <AlertTriangle size={18} strokeWidth={ICON_STROKE} color="#f43f5e" aria-hidden="true" />
        <span>
          {count} saved {count === 1 ? 'change' : 'changes'} could not sync and {count === 1 ? 'needs' : 'need'} your
          attention. Nothing was lost — your data is still saved on this device.
        </span>
      </div>
      <button
        type="button"
        className="primary"
        disabled={busy}
        onClick={handleRetry}
        style={{ height: '36px', padding: '0 16px', borderRadius: '10px' }}
      >
        {busy ? 'Retrying…' : 'Retry now'}
      </button>
    </div>
  );
}
