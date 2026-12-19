import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Bell,
  BellOff,
  Check,
  CheckCheck,
  Trash2,
  Search,
  X,
  ArrowLeft,
  Clock,
  Receipt,
  ExternalLink,
  MailOpen,
  Sparkles,
} from 'lucide-react';
import { CategoryIcon, ICON_STROKE } from '../components/AppIcons';
import { formatDateGroupHeading } from '../components/TransactionRow';
import { getExpenseDateKey } from '../utils/dateFilters';
import db from '../db/localDb';
import { isRecordVisibleToUser } from '../db/userScope';
import { getActiveUserId } from '../services/syncService';
import { useToast } from '../context/ToastContext';
import { useConfirm } from '../context/ConfirmContext';
import {
  NOTIFICATION_TYPE_META,
  getAllNotifications,
  getNotificationTypeMeta,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  deleteNotification,
  clearAllNotifications,
  formatRelativeNotificationTime,
  formatFullNotificationTime,
  syncSmartAlertTriggers,
} from '../services/budgetNotificationService';

export default function NotificationsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const toast = useToast();
  const { confirm } = useConfirm();

  const selectedId = searchParams.get('id') || '';

  const [notifications, setNotifications] = useState([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState('all'); // 'all' | 'unread' | 'read'
  const [typeFilter, setTypeFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [liveRelatedTx, setLiveRelatedTx] = useState(null);
  const autoMarkedRef = React.useRef(new Set());

  const loadNotifications = async () => {
    try {
      const list = await getAllNotifications();
      setNotifications(list);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    (async () => {
      await syncSmartAlertTriggers();
      if (active) await loadNotifications();
    })();

    const handleUpdate = () => loadNotifications();
    window.addEventListener('daily_ledger:notifications_updated', handleUpdate);
    return () => {
      active = false;
      window.removeEventListener('daily_ledger:notifications_updated', handleUpdate);
    };
  }, []);

  const selectedNotification = useMemo(() => {
    if (!selectedId) return null;
    return notifications.find((n) => n.id === selectedId) || null;
  }, [notifications, selectedId]);

  // Automatically mark a notification once when opened via deep link (?id=...)
  useEffect(() => {
    if (!selectedNotification || selectedNotification.isRead) return;
    if (autoMarkedRef.current.has(selectedNotification.id)) return;
    autoMarkedRef.current.add(selectedNotification.id);
    markNotificationAsRead(selectedNotification.id, true);
  }, [selectedNotification]);

  // Load live related transaction from IndexedDB if available
  useEffect(() => {
    let active = true;
    const txId = selectedNotification?.relatedTransactionId;
    if (!txId) return;
    db.transactions
      .get(txId)
      .then((tx) => {
        if (!active) return;
        if (tx && isRecordVisibleToUser(tx, getActiveUserId())) {
          setLiveRelatedTx({ id: txId, tx });
        } else {
          setLiveRelatedTx({ id: txId, tx: selectedNotification?.relatedTransaction || null });
        }
      })
      .catch(() => {
        if (active) {
          setLiveRelatedTx({ id: txId, tx: selectedNotification?.relatedTransaction || null });
        }
      });
    return () => {
      active = false;
    };
  }, [selectedNotification]);

  const counts = useMemo(() => {
    const total = notifications.length;
    const unread = notifications.filter((n) => !n.isRead).length;
    return { total, unread, read: total - unread };
  }, [notifications]);

  const filteredNotifications = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return notifications.filter((n) => {
      if (statusFilter === 'unread' && n.isRead) return false;
      if (statusFilter === 'read' && !n.isRead) return false;
      if (typeFilter !== 'all' && (n.type || 'general') !== typeFilter) return false;
      if (q) {
        const meta = getNotificationTypeMeta(n.type);
        const haystack = [
          n.title,
          n.body,
          meta.label,
          n.relatedTransaction?.note,
          n.relatedTransaction?.category,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [notifications, statusFilter, typeFilter, searchQuery]);

  const handleOpenDetail = async (item) => {
    if (!item.isRead) {
      await markNotificationAsRead(item.id, true);
    }
    setSearchParams({ id: item.id });
  };

  const handleCloseDetail = () => {
    setSearchParams({});
  };

  const handleToggleRead = async (e, item) => {
    if (e) e.stopPropagation();
    await markNotificationAsRead(item.id, !item.isRead);
  };

  const handleDelete = async (e, id) => {
    if (e) e.stopPropagation();
    await deleteNotification(id);
    if (selectedId === id) {
      setSearchParams({});
    }
    toast.info('Notification deleted');
  };

  const handleMarkAllRead = async () => {
    const updated = await markAllNotificationsAsRead();
    if (updated > 0) {
      toast.success(`Marked ${updated} notification${updated === 1 ? '' : 's'} as read.`);
    }
  };

  const handleClearAll = async () => {
    if (notifications.length === 0) return;
    const ok = await confirm({
      title: 'Clear All Notifications',
      message: `Are you sure you want to permanently delete all ${notifications.length} notifications from history?`,
      confirmText: 'Clear All',
      danger: true,
    });
    if (!ok) return;
    await clearAllNotifications();
    setSearchParams({});
    toast.info('All notifications cleared');
  };

  const fmt = (n) => `৳${Number(n || 0).toLocaleString('en-IN')}`;
  const matchedLiveTx =
    liveRelatedTx?.id === selectedNotification?.relatedTransactionId ? liveRelatedTx?.tx : null;
  const relatedTx = matchedLiveTx || selectedNotification?.relatedTransaction || null;

  return (
    <div className="pitch-dashboard">
      {/* Header Panel */}
      <div className="panel">
        <div className="notif-page-header">
          <div>
            <h2 className="panel-title" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Bell size={20} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
              <span>Notification Center</span>
              {counts.unread > 0 && (
                <span className="notif-popover-count">{counts.unread} unread</span>
              )}
            </h2>
            <p className="panel-sub">
              Review your smart budget alerts, spending insights, and system tray notifications.
            </p>
          </div>

          <div className="notif-page-header-actions">
            {counts.unread > 0 && (
              <button
                type="button"
                className="secondary notif-header-btn"
                onClick={handleMarkAllRead}
              >
                <CheckCheck size={15} strokeWidth={ICON_STROKE} aria-hidden="true" />
                <span>Mark All Read</span>
              </button>
            )}
            {notifications.length > 0 && (
              <button
                type="button"
                className="tx-filter-clear-btn"
                onClick={handleClearAll}
              >
                <Trash2 size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
                <span>Clear All</span>
              </button>
            )}
          </div>
        </div>

        {/* Filter Controls */}
        <div className="notif-controls-wrap">
          <div className="tx-filter-bar" style={{ marginTop: 0, paddingTop: '12px' }} role="tablist" aria-label="Notification status filter">
            <button
              type="button"
              role="tab"
              aria-selected={statusFilter === 'all'}
              className={`tx-filter-pill ${statusFilter === 'all' ? 'active' : ''}`}
              onClick={() => setStatusFilter('all')}
            >
              All ({counts.total})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={statusFilter === 'unread'}
              className={`tx-filter-pill ${statusFilter === 'unread' ? 'active' : ''}`}
              onClick={() => setStatusFilter('unread')}
            >
              Unread ({counts.unread})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={statusFilter === 'read'}
              className={`tx-filter-pill ${statusFilter === 'read' ? 'active' : ''}`}
              onClick={() => setStatusFilter('read')}
            >
              Read ({counts.read})
            </button>
          </div>

          <div className="tx-search-filter-row">
            <div className="tx-search-input-wrap">
              <Search size={16} strokeWidth={ICON_STROKE} className="tx-search-icon" aria-hidden="true" />
              <input
                type="text"
                className="tx-search-input"
                placeholder="Search notifications or related transactions..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                aria-label="Search notifications"
              />
              {searchQuery && (
                <button
                  type="button"
                  className="tx-search-clear-icon"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear search"
                >
                  <X size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />
                </button>
              )}
            </div>

            <div className="tx-category-select-wrap">
              <Sparkles size={15} strokeWidth={ICON_STROKE} className="tx-category-icon" aria-hidden="true" />
              <select
                className="tx-category-select"
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
                aria-label="Filter by notification type"
              >
                <option value="all">All Types</option>
                {Object.entries(NOTIFICATION_TYPE_META).map(([key, meta]) => (
                  <option key={key} value={key}>
                    {meta.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
      </div>

      {/* Selected Notification Detail View */}
      {selectedId && (
        <div className="panel notif-detail-card">
          {!selectedNotification ? (
            <div className="notif-empty-state" style={{ padding: '16px 0' }}>
              <BellOff size={28} strokeWidth={ICON_STROKE} color="#64748b" aria-hidden="true" />
              <div className="notif-empty-title">Notification not found</div>
              <p className="notif-empty-sub">
                This alert may have been deleted or cleared from local storage.
              </p>
              <button
                type="button"
                className="secondary"
                onClick={handleCloseDetail}
                style={{ marginTop: '8px', padding: '7px 14px', fontSize: '0.82rem' }}
              >
                Back to Notification History
              </button>
            </div>
          ) : (
            (() => {
              const meta = getNotificationTypeMeta(selectedNotification.type);
              return (
                <>
                  <div className="notif-detail-topbar">
                    <button
                      type="button"
                      className="notif-back-btn"
                      onClick={handleCloseDetail}
                    >
                      <ArrowLeft size={15} strokeWidth={ICON_STROKE} aria-hidden="true" />
                      <span>All Notifications</span>
                    </button>

                    <div className="notif-detail-actions">
                      <button
                        type="button"
                        className="notif-mini-btn"
                        onClick={(e) => handleToggleRead(e, selectedNotification)}
                      >
                        {selectedNotification.isRead ? (
                          <>
                            <MailOpen size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />
                            <span>Mark Unread</span>
                          </>
                        ) : (
                          <>
                            <Check size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />
                            <span>Mark Read</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        className="notif-mini-btn danger"
                        onClick={(e) => handleDelete(e, selectedNotification.id)}
                      >
                        <Trash2 size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />
                        <span>Delete</span>
                      </button>
                    </div>
                  </div>

                  <div className="notif-detail-badges">
                    <span
                      className="notif-type-pill"
                      style={{ color: meta.color, background: meta.bg }}
                    >
                      <Sparkles size={12} strokeWidth={ICON_STROKE} aria-hidden="true" />
                      <span>{meta.label}</span>
                    </span>
                    <span className={`notif-status-pill ${selectedNotification.isRead ? 'read' : 'unread'}`}>
                      {selectedNotification.isRead ? 'Read' : 'Unread'}
                    </span>
                  </div>

                  <h3 className="notif-detail-title">{selectedNotification.title}</h3>
                  <p className="notif-detail-body">{selectedNotification.body}</p>

                  <div className="notif-detail-timestamp">
                    <Clock size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
                    <span>
                      {formatFullNotificationTime(selectedNotification.createdAt)} (
                      {formatRelativeNotificationTime(selectedNotification.createdAt)})
                    </span>
                  </div>

                  {relatedTx && (
                    <div className="notif-related-tx-card">
                      <div className="notif-related-tx-label">
                        <Receipt size={14} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
                        <span>Related Transaction</span>
                      </div>
                      <div className="notif-related-tx-body">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
                          <CategoryIcon category={relatedTx.category} size={20} />
                          <div style={{ minWidth: 0 }}>
                            <div className="bkash-tx-title">{relatedTx.note || 'Expense'}</div>
                            <div className="bkash-tx-meta">
                              <span>{relatedTx.category || 'General'}</span>
                              <span style={{ opacity: 0.45 }}>·</span>
                              <span style={{ color: '#7dd3fc' }}>{relatedTx.account || 'Cash in Hand'}</span>
                              {relatedTx.date && (
                                <>
                                  <span style={{ opacity: 0.45 }}>·</span>
                                  <span>{formatDateGroupHeading(getExpenseDateKey(relatedTx.date))}</span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                        <div className="notif-related-tx-right">
                          <span className="bkash-tx-amount">-{fmt(relatedTx.amount)}</span>
                          {relatedTx.localId && (
                            <button
                              type="button"
                              className="secondary notif-tx-jump-btn"
                              onClick={() => navigate(`/transactions?highlight=${encodeURIComponent(relatedTx.localId)}`)}
                            >
                              <span>View Transaction</span>
                              <ExternalLink size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </>
              );
            })()
          )}
        </div>
      )}

      {/* Notification History List */}
      <div className="notif-history-list">
        {loading ? (
          <div className="panel text-center py-8">
            <div className="spinner-lg mx-auto mb-3" />
            <p className="panel-sub">Loading notification history...</p>
          </div>
        ) : filteredNotifications.length === 0 ? (
          <div className="panel text-center py-8">
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '10px', color: '#64748b' }}>
              <BellOff size={32} strokeWidth={ICON_STROKE} aria-hidden="true" />
            </div>
            <p className="panel-sub" style={{ marginBottom: '14px' }}>
              {notifications.length === 0
                ? 'No notifications yet. Enable Daily Smart Alerts in Ledger AI Insights or wait for your next insight.'
                : 'No notifications match your selected filters.'}
            </p>
            {(statusFilter !== 'all' || typeFilter !== 'all' || searchQuery) ? (
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setStatusFilter('all');
                  setTypeFilter('all');
                  setSearchQuery('');
                }}
                style={{ padding: '7px 16px', fontSize: '0.82rem', fontWeight: 600 }}
              >
                Show All Notifications
              </button>
            ) : (
              <button
                type="button"
                className="primary"
                onClick={() => navigate('/ai')}
                style={{ padding: '8px 18px', fontSize: '0.84rem', fontWeight: 650 }}
              >
                Manage Smart Alerts in Ledger AI
              </button>
            )}
          </div>
        ) : (
          filteredNotifications.map((item) => {
            const meta = getNotificationTypeMeta(item.type);
            const isSelected = selectedId === item.id;
            return (
              <div
                key={item.id}
                className={`panel notif-history-card ${item.isRead ? 'read' : 'unread'} ${isSelected ? 'selected' : ''}`}
                onClick={() => handleOpenDetail(item)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    handleOpenDetail(item);
                  }
                }}
              >
                <div className="notif-history-card-top">
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    {!item.isRead && <span className="notif-unread-dot" aria-label="Unread" />}
                    <span
                      className="notif-type-pill"
                      style={{ color: meta.color, background: meta.bg }}
                    >
                      <Sparkles size={11} strokeWidth={ICON_STROKE} aria-hidden="true" />
                      <span>{meta.label}</span>
                    </span>
                    <span className="notif-item-time">
                      {formatFullNotificationTime(item.createdAt)}
                    </span>
                  </div>

                  <div className="notif-history-card-actions">
                    <button
                      type="button"
                      className="notif-mini-btn"
                      onClick={(e) => handleToggleRead(e, item)}
                      title={item.isRead ? 'Mark as unread' : 'Mark as read'}
                    >
                      {item.isRead ? (
                        <>
                          <MailOpen size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />
                          <span>Mark unread</span>
                        </>
                      ) : (
                        <>
                          <Check size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />
                          <span>Mark read</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      className="notif-mini-btn danger"
                      onClick={(e) => handleDelete(e, item.id)}
                      title="Delete notification"
                      aria-label="Delete notification"
                    >
                      <Trash2 size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <h3 className="notif-history-title">{item.title}</h3>
                {item.body && <p className="notif-history-desc">{item.body}</p>}

                {item.relatedTransaction && (
                  <div className="notif-history-tx-chip">
                    <Receipt size={13} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
                    <span>
                      Related: {item.relatedTransaction.note} ({fmt(item.relatedTransaction.amount)})
                    </span>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
