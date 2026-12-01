import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell, BellOff, Check, CheckCheck, Trash2, ChevronRight, Sparkles } from 'lucide-react';
import { ICON_STROKE } from './AppIcons';
import {
  getAllNotifications,
  getNotificationTypeMeta,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  deleteNotification,
  formatRelativeNotificationTime,
  syncSmartAlertTriggers,
} from '../services/budgetNotificationService';

export default function NotificationBell() {
  const navigate = useNavigate();
  const containerRef = useRef(null);

  const [open, setOpen] = useState(false);
  const [notifications, setNotifications] = useState([]);
  const [loading, setLoading] = useState(false);
  const [mobileTop, setMobileTop] = useState(null);
  const btnRef = useRef(null);

  const loadNotifications = async () => {
    try {
      const list = await getAllNotifications();
      setNotifications(list);
    } catch {}
  };

  useEffect(() => {
    let active = true;
    (async () => {
      await syncSmartAlertTriggers();
      if (active) await loadNotifications();
    })();

    const handleUpdated = () => loadNotifications();
    window.addEventListener('daily_ledger:notifications_updated', handleUpdated);
    window.addEventListener('daily_ledger:data_updated', handleUpdated);
    return () => {
      active = false;
      window.removeEventListener('daily_ledger:notifications_updated', handleUpdated);
      window.removeEventListener('daily_ledger:data_updated', handleUpdated);
    };
  }, []);

  // Close on outside click or Escape key
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const unreadCount = notifications.reduce((acc, n) => acc + (n.isRead ? 0 : 1), 0);
  const recentNotifications = notifications.slice(0, 6);

  const handleToggleOpen = async () => {
    const nextOpen = !open;
    if (nextOpen && btnRef.current && window.innerWidth <= 540) {
      const rect = btnRef.current.getBoundingClientRect();
      setMobileTop(Math.max(12, Math.round(rect.bottom + 10)));
    } else {
      setMobileTop(null);
    }
    setOpen(nextOpen);
    if (nextOpen) {
      setLoading(true);
      await loadNotifications();
      setLoading(false);
    }
  };

  const handleItemClick = async (item) => {
    setOpen(false);
    if (!item.isRead) {
      await markNotificationAsRead(item.id, true);
    }
    navigate(`/notifications?id=${encodeURIComponent(item.id)}`);
  };

  const handleMarkOneRead = async (e, id) => {
    e.stopPropagation();
    await markNotificationAsRead(id, true);
  };

  const handleDeleteOne = async (e, id) => {
    e.stopPropagation();
    await deleteNotification(id);
  };

  const handleMarkAllRead = async () => {
    await markAllNotificationsAsRead();
  };

  const handleViewAll = () => {
    setOpen(false);
    navigate('/notifications');
  };

  return (
    <div className="notif-bell-wrap" ref={containerRef}>
      <button
        ref={btnRef}
        type="button"
        className={`notif-bell-btn ${open ? 'active' : ''}`}
        onClick={handleToggleOpen}
        aria-label={`Notifications${unreadCount > 0 ? ` (${unreadCount} unread)` : ''}`}
        aria-expanded={open}
        title="Notification Center"
      >
        <Bell size={18} strokeWidth={ICON_STROKE} aria-hidden="true" />
        {unreadCount > 0 && (
          <span className="notif-bell-badge" aria-hidden="true">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div
          className="notif-popover"
          role="dialog"
          aria-label="Recent notifications"
          style={mobileTop !== null ? { position: 'fixed', top: `${mobileTop}px`, left: '12px', right: '12px', width: 'auto' } : undefined}
        >
          <div className="notif-popover-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span className="notif-popover-title">Notifications</span>
              {unreadCount > 0 && (
                <span className="notif-popover-count">{unreadCount} new</span>
              )}
            </div>
            {unreadCount > 0 && (
              <button
                type="button"
                className="notif-text-action"
                onClick={handleMarkAllRead}
                title="Mark all notifications as read"
              >
                <CheckCheck size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
                <span>Mark all read</span>
              </button>
            )}
          </div>

          <div className="notif-popover-body">
            {loading && notifications.length === 0 ? (
              <div className="notif-empty-state">
                <div className="spinner-lg" style={{ width: '24px', height: '24px' }} />
                <p>Loading notifications...</p>
              </div>
            ) : recentNotifications.length === 0 ? (
              <div className="notif-empty-state">
                <BellOff size={26} strokeWidth={ICON_STROKE} color="#64748b" aria-hidden="true" />
                <div className="notif-empty-title">No notifications yet</div>
                <p className="notif-empty-sub">
                  Smart spending alerts and budget tips will appear here.
                </p>
              </div>
            ) : (
              recentNotifications.map((item) => {
                const meta = getNotificationTypeMeta(item.type);
                return (
                  <div
                    key={item.id}
                    className={`notif-popover-item ${item.isRead ? 'read' : 'unread'}`}
                    onClick={() => handleItemClick(item)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleItemClick(item);
                      }
                    }}
                  >
                    <div className="notif-item-top">
                      <span
                        className="notif-type-pill"
                        style={{ color: meta.color, background: meta.bg }}
                      >
                        <Sparkles size={11} strokeWidth={ICON_STROKE} aria-hidden="true" />
                        <span>{meta.label}</span>
                      </span>
                      <span className="notif-item-time">
                        {formatRelativeNotificationTime(item.createdAt)}
                      </span>
                    </div>

                    <div className="notif-item-title-row">
                      {!item.isRead && <span className="notif-unread-dot" aria-label="Unread" />}
                      <span className="notif-item-title">{item.title}</span>
                    </div>

                    {item.body && (
                      <p className="notif-item-desc">{item.body}</p>
                    )}

                    <div className="notif-item-actions">
                      {!item.isRead && (
                        <button
                          type="button"
                          className="notif-mini-btn"
                          onClick={(e) => handleMarkOneRead(e, item.id)}
                          title="Mark as read"
                          aria-label="Mark notification as read"
                        >
                          <Check size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />
                          <span>Mark read</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="notif-mini-btn danger"
                        onClick={(e) => handleDeleteOne(e, item.id)}
                        title="Delete notification"
                        aria-label="Delete notification"
                      >
                        <Trash2 size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="notif-popover-footer">
            <button
              type="button"
              className="notif-view-all-btn"
              onClick={handleViewAll}
            >
              <span>View All Notifications</span>
              <ChevronRight size={15} strokeWidth={ICON_STROKE} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
