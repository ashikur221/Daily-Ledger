import { useState, useEffect, useCallback } from 'react';
import { ShieldCheck, AlertTriangle, RefreshCw } from 'lucide-react';
import { ICON_STROKE } from './AppIcons';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { listParkedWrites, resolveParkedWrite } from '../services/recoveryService';

/**
 * Batch 4 (F5) — recovery surface for server-side parked writes.
 *
 * Shows the authenticated user's refused balance snapshots and parked
 * transactions, clearly labelled by kind and reason, with only the safe actions
 * the financial-integrity rules permit:
 *   - a refused balance snapshot can be acknowledged (closed) — this never
 *     applies a balance;
 *   - a parked transaction is shown as blocked (an offline-device
 *     reconciliation policy decision is required) and cannot be resolved here.
 *
 * Nothing is ever applied or discarded automatically.
 */

const fmtAmount = (n) => `৳${Number(n || 0).toLocaleString('en-IN')}`;

const fmtTime = (value) => (value ? new Date(value).toLocaleString('en-GB') : '—');

const KIND_LABEL = {
  refused_balance_snapshot: 'Refused balance snapshot',
  parked_transaction: 'Parked transaction',
};

const REASON_LABEL = {
  PROTOCOL_UPGRADE_REQUIRED: 'Legacy client (protocol v1)',
  BALANCE_NOT_CLIENT_AUTHORITATIVE: 'Balance is server-authoritative (v2)',
  PENDING_LEDGER_REVIEW: 'Pending ledger review',
};

export default function ParkedWritesPanel() {
  const { user } = useAuth();
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    if (!user) {
      setData(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      setData(await listParkedWrites());
    } catch (err) {
      setError(err.response?.data?.message || err.message || 'Could not load parked writes');
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    load();
    const handler = () => load();
    window.addEventListener('daily_ledger:sync_completed', handler);
    window.addEventListener('daily_ledger:data_updated', handler);
    return () => {
      window.removeEventListener('daily_ledger:sync_completed', handler);
      window.removeEventListener('daily_ledger:data_updated', handler);
    };
  }, [load]);

  const items = data?.items || [];
  const count = items.length;

  const handleAcknowledge = async (item) => {
    setBusyId(item.id);
    try {
      const res = await resolveParkedWrite({ kind: item.kind, id: item.id, action: 'acknowledge' });
      if (res?.resolved) {
        toast.success('Refused balance snapshot acknowledged and closed.');
        await load();
      } else {
        toast.error('Could not resolve this record.');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not resolve this record.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <div className="panel" style={{ padding: '24px', borderRadius: '16px', background: '#050608', border: '1px solid #1a202c' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '16px' }}>
          <div style={{ flex: 1, minWidth: '240px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <h2 style={{ fontSize: '1.05rem', fontWeight: 700, color: '#f8fafc', margin: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
                <ShieldCheck size={18} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
                <span>Sync Recovery</span>
              </h2>
              {count > 0 && (
                <span style={{ fontSize: '0.68rem', fontWeight: 700, color: '#f59e0b', background: 'rgba(245, 158, 11, 0.12)', border: '1px solid rgba(245, 158, 11, 0.3)', borderRadius: '999px', padding: '2px 8px' }}>
                  {count} to review
                </span>
              )}
            </div>
            <p style={{ fontSize: '0.82rem', color: '#94a3b8', marginTop: '6px', lineHeight: 1.5 }}>
              Writes the server stored but could not apply. Nothing is changed automatically — refused
              balances are only closed after you acknowledge them, and anything needing a policy
              decision is shown as blocked.
            </p>
          </div>

          <button
            type="button"
            onClick={() => setOpen(true)}
            disabled={loading || count === 0}
            className="secondary"
            style={{
              height: '42px',
              padding: '0 20px',
              borderRadius: '10px',
              fontWeight: 650,
              fontSize: '0.88rem',
              cursor: count === 0 ? 'not-allowed' : 'pointer',
              opacity: count === 0 ? 0.5 : 1,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <RefreshCw size={15} strokeWidth={ICON_STROKE} aria-hidden="true" />
            <span>{loading ? 'Checking…' : 'Review'}</span>
          </button>
        </div>

        {error && (
          <div style={{ marginTop: '14px', fontSize: '0.8rem', color: '#fb7185' }} role="alert">
            {error}
          </div>
        )}
        {!error && !loading && count === 0 && (
          <div style={{ marginTop: '14px', fontSize: '0.8rem', color: '#10b981' }}>
            No parked writes — everything on the server is reconciled.
          </div>
        )}
      </div>

      {open && (
        <div className="modal-overlay" onClick={() => setOpen(false)}>
          <div
            className="modal"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: '620px' }}
            role="dialog"
            aria-label="Parked writes"
          >
            <div className="modal-header">
              <h2 className="modal-title">Parked writes</h2>
              <button type="button" className="modal-close-btn" onClick={() => setOpen(false)} title="Close">
                ✕
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', maxHeight: '62vh', overflowY: 'auto' }}>
              {items.length === 0 && (
                <div style={{ fontSize: '0.85rem', color: '#94a3b8' }}>Nothing to review.</div>
              )}

              {items.map((item) => {
                const safe = item.resolution?.safe === true;
                const blocked = item.resolution?.blocked === true;
                return (
                  <div
                    key={item.id}
                    className="panel"
                    style={{ display: 'flex', flexDirection: 'column', gap: '8px', borderLeft: `4px solid ${blocked ? '#fb7185' : '#f59e0b'}` }}
                  >
                    <div className="tiny-label">
                      {KIND_LABEL[item.kind] || item.kind} · {REASON_LABEL[item.reason] || item.reason} ·{' '}
                      {fmtTime(item.receivedAt)}
                    </div>

                    <div style={{ fontSize: '0.85rem', color: '#cbd5e1' }}>
                      <div><strong>Local record:</strong> {item.localId}</div>
                      {item.kind === 'refused_balance_snapshot' && (
                        <>
                          <div>
                            <strong>Refused client balance:</strong>{' '}
                            {item.clientValue?.balance !== undefined
                              ? `${fmtAmount(item.clientValue.balance)} (not applied)`
                              : 'unavailable'}
                          </div>
                          <div>
                            <strong>Server balance mode:</strong> {item.serverBalanceMode || '—'}
                            {' · rev '}
                            {item.serverRevision ?? '—'}
                          </div>
                        </>
                      )}
                      {item.kind === 'parked_transaction' && (
                        <div>
                          <strong>Record:</strong> {item.type} · {fmtAmount(item.amount)}
                          {item.account ? ` · @ ${item.account}` : ''} · rev {item.serverRevision ?? '—'}
                        </div>
                      )}
                      {item.explanation && (
                        <div style={{ color: '#94a3b8', marginTop: '4px' }}>{item.explanation}</div>
                      )}
                    </div>

                    <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', alignItems: 'center' }}>
                      {blocked ? (
                        <>
                          <span
                            style={{
                              fontSize: '0.72rem',
                              fontWeight: 700,
                              color: '#fb7185',
                              background: 'rgba(251, 113, 133, 0.1)',
                              border: '1px solid rgba(251, 113, 133, 0.3)',
                              borderRadius: '999px',
                              padding: '3px 10px',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '6px',
                            }}
                          >
                            <AlertTriangle size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />
                            Blocked — policy decision required
                          </span>
                          <button
                            type="button"
                            className="secondary"
                            disabled
                            title="Requires an explicit offline-device reconciliation policy decision"
                            style={{ height: '36px', padding: '0 14px', borderRadius: '10px', opacity: 0.5, cursor: 'not-allowed' }}
                          >
                            Cannot resolve here
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="primary"
                          disabled={!safe || busyId === item.id}
                          onClick={() => handleAcknowledge(item)}
                          style={{ height: '36px', padding: '0 14px', borderRadius: '10px' }}
                        >
                          {busyId === item.id ? 'Working…' : 'Acknowledge & close'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
