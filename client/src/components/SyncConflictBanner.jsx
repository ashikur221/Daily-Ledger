import React, { useState, useEffect, useCallback } from 'react';
import { AlertTriangle } from 'lucide-react';
import { ICON_STROKE } from './AppIcons';
import { getUnresolvedConflicts, restoreConflict, dismissConflict } from '../services/syncService';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useConfirm } from '../context/ConfirmContext';

// C4: user-visible, recoverable surface for server-side sync conflicts. When a
// rejected local write is recorded in syncConflicts it must be inspectable and
// restorable here — never silently discarded.
const fmtAmount = (n) => `৳${Number(n || 0).toLocaleString('en-IN')}`;

function summarize(entity, record) {
  if (!record) return '—';
  if (entity === 'accounts') {
    return `${record.name || 'Account'} · ${record.type || ''} · ${fmtAmount(record.balance)}`;
  }
  const parts = [];
  if (record.type) parts.push(record.type);
  if (record.amount !== undefined) parts.push(fmtAmount(record.amount));
  if (record.note) parts.push(record.note);
  if (record.account) parts.push(`@ ${record.account}`);
  if (record.isDeleted) parts.push('(deleted)');
  return parts.join(' · ') || record.localId;
}

export default function SyncConflictBanner() {
  const { user } = useAuth();
  const toast = useToast();
  const { confirm } = useConfirm();
  const [conflicts, setConflicts] = useState([]);
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    try {
      setConflicts(await getUnresolvedConflicts());
    } catch {
      setConflicts([]);
    }
  }, []);

  useEffect(() => {
    if (!user) {
      setConflicts([]);
      return undefined;
    }
    load();
    const handler = () => load();
    window.addEventListener('daily_ledger:conflicts_updated', handler);
    window.addEventListener('daily_ledger:data_updated', handler);
    window.addEventListener('daily_ledger:sync_completed', handler);
    return () => {
      window.removeEventListener('daily_ledger:conflicts_updated', handler);
      window.removeEventListener('daily_ledger:data_updated', handler);
      window.removeEventListener('daily_ledger:sync_completed', handler);
    };
  }, [user, load]);

  if (!user || conflicts.length === 0) return null;

  const handleRestore = async (conflict) => {
    const ok = await confirm({
      title: 'Restore your version?',
      message:
        'Your saved version will be queued and pushed again. If the server copy has changed since, it will be reported as a new conflict instead of overwriting silently.',
      confirmText: 'Restore my version',
    });
    if (!ok) return;
    setBusyId(conflict.id);
    try {
      const res = await restoreConflict(conflict.id);
      if (res.restored) {
        toast.success('Your version was restored and queued for sync.');
        await load();
      } else {
        toast.error('Could not restore this conflict.');
      }
    } catch {
      toast.error('Could not restore this conflict.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDismiss = async (conflict) => {
    setBusyId(conflict.id);
    try {
      await dismissConflict(conflict.id);
      await load();
    } catch {
      toast.error('Could not dismiss this conflict.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <div
        className="panel"
        style={{
          borderLeft: '4px solid #f59e0b',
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
          <AlertTriangle size={18} strokeWidth={ICON_STROKE} color="#f59e0b" aria-hidden="true" />
          <span>
            {conflicts.length} sync {conflicts.length === 1 ? 'conflict' : 'conflicts'} need your
            attention. Your saved version was kept.
          </span>
        </div>
        <button
          type="button"
          className="secondary"
          onClick={() => setOpen(true)}
          style={{ height: '36px', padding: '0 16px', borderRadius: '10px' }}
        >
          Review
        </button>
      </div>

      {open && (
        <div className="modal-overlay" onClick={() => setOpen(false)}>
          <div
            className="modal"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: '560px' }}
            role="dialog"
            aria-label="Sync conflicts"
          >
            <div className="modal-header">
              <h2 className="modal-title">Sync conflicts</h2>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setOpen(false)}
                title="Close"
              >
                ✕
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', maxHeight: '60vh', overflowY: 'auto' }}>
              {conflicts.map((conflict) => (
                <div
                  key={conflict.id}
                  className="panel"
                  style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}
                >
                  <div className="tiny-label">
                    {conflict.entity} · {conflict.code} ·{' '}
                    {new Date(conflict.createdAt).toLocaleString('en-GB')}
                  </div>
                  <div style={{ fontSize: '0.85rem', color: '#94a3b8' }}>
                    <div>
                      <strong>Your version:</strong> {summarize(conflict.entity, conflict.localRecord)}
                    </div>
                    <div>
                      <strong>Server version:</strong>{' '}
                      {conflict.serverRecord
                        ? summarize(conflict.entity, conflict.serverRecord)
                        : 'unavailable'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                    <button
                      type="button"
                      className="secondary"
                      disabled={busyId === conflict.id}
                      onClick={() => handleDismiss(conflict)}
                      style={{ height: '36px', padding: '0 14px', borderRadius: '10px' }}
                    >
                      Keep server version
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={busyId === conflict.id || !conflict.localRecord}
                      onClick={() => handleRestore(conflict)}
                      style={{ height: '36px', padding: '0 14px', borderRadius: '10px' }}
                    >
                      Restore my version
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
