import React from 'react';
import { BrowserRouter, Routes, Route, NavLink, Navigate, useLocation, useNavigate } from 'react-router-dom';
import {
  Menu,
  Settings,
  LayoutDashboard,
  Receipt,
  TrendingUp,
  Wallet,
  CreditCard,
  Lock,
  ListTodo,
  Sparkles,
  Shield,
  X,
  ListOrdered,
  Code2,
  ChevronRight,
  Bell,
  BarChart3,
} from 'lucide-react';
import { ICON_STROKE } from './components/AppIcons';
import NotificationBell from './components/NotificationBell';
import ScrollToTop from './components/ScrollToTop';
import PageTransition from './components/PageTransition';
import SyncConflictBanner from './components/SyncConflictBanner';
import NeedsAttentionBanner from './components/NeedsAttentionBanner';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ToastProvider, useToast } from './context/ToastContext';
import { ConfirmProvider } from './context/ConfirmContext';
import { VaultSessionProvider } from './context/VaultSessionContext';
import { syncTwoWay } from './services/syncService';
import { checkAndDispatchDailyNotification } from './services/budgetNotificationService';
import DashboardPage from './pages/DashboardPage';
import LoginPage from './pages/LoginPage';
import { seedInitialDataIfNeeded } from './db/seedHelper';
import './App.css';

const LedgerPage = React.lazy(() => import('./pages/LedgerPage'));
const TransactionsPage = React.lazy(() => import('./pages/TransactionsPage'));
const DepositsPage = React.lazy(() => import('./pages/DepositsPage'));
const AccountsPage = React.lazy(() => import('./pages/AccountsPage'));
const ToolsPage = React.lazy(() => import('./pages/ToolsPage'));
const SettingsPage = React.lazy(() => import('./pages/SettingsPage'));
const AdminPage = React.lazy(() => import('./pages/AdminPage'));
const DeveloperPage = React.lazy(() => import('./pages/DeveloperPage'));
const ProductivityPage = React.lazy(() => import('./pages/ProductivityPage'));
const AiPage = React.lazy(() => import('./pages/AiPage'));
const ReportsPage = React.lazy(() => import('./pages/ReportsPage'));
const NotificationsPage = React.lazy(() => import('./pages/NotificationsPage'));
const RegisterPage = React.lazy(() => import('./pages/RegisterPage'));

function RouteSuspenseFallback() {
  return (
    <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '240px' }}>
      <div className="spinner-lg" role="status" aria-label="Loading" />
    </div>
  );
}

function PwaUpdateBanner() {
  const [show, setShow] = React.useState(false);
  React.useEffect(() => {
    const handler = () => setShow(true);
    window.addEventListener('daily_ledger:pwa_update_available', handler);
    return () => window.removeEventListener('daily_ledger:pwa_update_available', handler);
  }, []);
  if (!show) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        position: 'fixed',
        bottom: '72px',
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 9999,
        background: '#0f172a',
        border: '1px solid #38bdf8',
        borderRadius: '12px',
        padding: '10px 18px',
        display: 'flex',
        alignItems: 'center',
        gap: '12px',
        boxShadow: '0 4px 24px rgba(0,0,0,0.5)',
        fontSize: '0.85rem',
        color: '#f1f5f9',
        whiteSpace: 'nowrap',
      }}
    >
      <span>🔄 Update available</span>
      <button
        type="button"
        onClick={() => window.location.reload()}
        style={{
          background: '#38bdf8',
          color: '#0f172a',
          border: 'none',
          borderRadius: '7px',
          padding: '5px 14px',
          fontWeight: 700,
          fontSize: '0.8rem',
          cursor: 'pointer',
        }}
      >
        Refresh
      </button>
      <button
        type="button"
        onClick={() => setShow(false)}
        aria-label="Dismiss update notification"
        style={{
          background: 'none',
          border: 'none',
          color: '#64748b',
          cursor: 'pointer',
          fontSize: '1rem',
          lineHeight: 1,
          padding: '0 2px',
        }}
      >
        ✕
      </button>
    </div>
  );
}

function AdminRouteGuard({ user, isVerifyingSession }) {
  if (user?.role === 'admin') {
    return <AdminPage />;
  }
  if (isVerifyingSession) {
    return <RouteSuspenseFallback />;
  }
  return <Navigate to="/" replace />;
}

function TasksOrLegacyVaultRoute() {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  if (params.get('tab') === 'vault') {
    params.delete('tab');
    const nextSearch = params.toString();
    return <Navigate to={`/vault${nextSearch ? `?${nextSearch}` : ''}`} replace />;
  }
  return <ProductivityPage section="todos" />;
}

function LegacyProductivityRedirect() {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  const targetPath = params.get('tab') === 'vault' ? '/vault' : '/tasks';
  params.delete('tab');
  const nextSearch = params.toString();
  return <Navigate to={`${targetPath}${nextSearch ? `?${nextSearch}` : ''}`} replace />;
}

function AppContent() {
  const { user, loading, isVerifyingSession, isOnline, pendingSync, refreshPendingCount } = useAuth();
  const toast = useToast();
  const [mobileMenuOpen, setMobileMenuOpen] = React.useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const isAiPage = location.pathname.startsWith('/ai');

  const desktopNavRef = React.useRef(null);
  const navMeasuredRef = React.useRef(false);
  const [navIndicator, setNavIndicator] = React.useState({
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: false,
    isAi: false,
    animate: false,
  });

  React.useLayoutEffect(() => {
    const navEl = desktopNavRef.current;
    if (!navEl || !user) {
      navMeasuredRef.current = false;
      return;
    }

    const measure = () => {
      const activeEl = navEl.querySelector('.nav-btn.active');
      if (!activeEl) {
        setNavIndicator((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      const shouldAnimate = navMeasuredRef.current;
      navMeasuredRef.current = true;
      setNavIndicator({
        x: activeEl.offsetLeft,
        y: activeEl.offsetTop,
        width: activeEl.offsetWidth,
        height: activeEl.offsetHeight,
        visible: true,
        isAi: activeEl.classList.contains('nav-btn-ai'),
        animate: shouldAnimate,
      });
    };

    measure();
    const activeEl = navEl.querySelector('.nav-btn.active');
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      try {
        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        activeEl.scrollIntoView({
          block: 'nearest',
          inline: 'nearest',
          behavior: reduced ? 'auto' : 'smooth',
        });
      } catch {}
    }

    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(navEl);
    }
    window.addEventListener('resize', measure);
    document.fonts?.ready?.then(measure).catch(() => {});

    return () => {
      if (ro) ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [location.pathname, user]);

  // Deep-link handling for System Tray Notification clicks (SW postMessage & fallback Notification.onclick)
  React.useEffect(() => {
    const openTarget = (rawUrl, notificationId) => {
      const target =
        rawUrl ||
        (notificationId ? `/notifications?id=${encodeURIComponent(notificationId)}` : '/notifications');
      if (!user) {
        try {
          sessionStorage.setItem('daily_ledger_pending_notif_url', target);
        } catch {}
        return;
      }
      navigate(target);
    };

    const handleSwMessage = (event) => {
      if (event.data?.type === 'DAILY_LEDGER_NOTIFICATION_CLICK') {
        openTarget(event.data.url, event.data.notificationId);
      }
    };

    const handleCustomOpen = (event) => {
      openTarget(event.detail?.url, event.detail?.notificationId);
    };

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }
    window.addEventListener('daily_ledger:open_notification', handleCustomOpen);
    return () => {
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
      window.removeEventListener('daily_ledger:open_notification', handleCustomOpen);
    };
  }, [user, navigate]);

  React.useEffect(() => {
    const timer = setTimeout(() => {
      seedInitialDataIfNeeded().catch(() => {});
      if (navigator.onLine) {
        try {
          const apiUrl = import.meta.env.VITE_API_URL || 'http://localhost:5000/api';
          fetch(`${apiUrl}/health`).catch(() => {});
        } catch {}
      }
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  // Complete deferred notification navigation if user launched from closed tray while authenticating
  React.useEffect(() => {
    if (loading || !user) return;
    try {
      const pendingUrl = sessionStorage.getItem('daily_ledger_pending_notif_url');
      if (pendingUrl) {
        sessionStorage.removeItem('daily_ledger_pending_notif_url');
        navigate(pendingUrl);
      }
    } catch {}
  }, [loading, user, navigate]);

  React.useEffect(() => {
    if (!user) return;
    checkAndDispatchDailyNotification().catch(() => {});
    const onFocus = () => checkAndDispatchDailyNotification().catch(() => {});
    const interval = setInterval(() => checkAndDispatchDailyNotification().catch(() => {}), 30 * 60 * 1000);
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [user]);

  if (loading) {
    return (
      <div className="app-loader">
        <img src="/app-logo.png" alt="Daily Ledger" className="app-loader-icon" />
        <div className="spinner-lg" role="status" aria-label="Loading Daily Ledger" />
        <p>Loading Daily Ledger...</p>
      </div>
    );
  }

  // If not logged in, allow them to log in or register.
  // If directly opening /admin while an online HttpOnly cookie refresh is still verifying, hold briefly without redirecting.
  if (!user) {
    if (isVerifyingSession && location.pathname === '/admin') {
      return (
        <div className="auth-shell">
          <RouteSuspenseFallback />
        </div>
      );
    }
    return (
      <div className="auth-shell">
        <React.Suspense fallback={<RouteSuspenseFallback />}>
          <PageTransition>
            {(displayLocation) => (
              <Routes location={displayLocation}>
                <Route path="/login" element={<LoginPage />} />
                <Route path="/register" element={<RegisterPage />} />
                <Route path="*" element={<Navigate to="/login" replace />} />
              </Routes>
            )}
          </PageTransition>
        </React.Suspense>
      </div>
    );
  }

  return (
    <div className="app-shell min-h-screen">
      {/* Top Masthead Header matching Screenshot */}
      <header className="masthead-header">
        <div className="masthead-left">
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
            <img src="/app-logo.png" alt="Daily Ledger Logo" className="masthead-app-icon" />
            {/* Mobile Sidebar Trigger Button under Logo */}
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="mobile-side-toggle-btn"
              title="Open Navigation Menu"
              aria-label="Open Navigation Menu"
            >
              <Menu size={13} strokeWidth={ICON_STROKE} aria-hidden="true" style={{ marginRight: '4px' }} />
              <span>Menu</span>
            </button>
          </div>
          <div>
            <div className="masthead-subtag">PERSONAL FINANCE</div>
            <h1 className="masthead-title">
              Daily Ledger<span className="masthead-dot">.</span>
            </h1>
            <p className="masthead-desc">Track • Plan • Grow</p>
          </div>
        </div>

        <div className="masthead-right">
          <div
            className="offline-ready-badge"
            style={{ cursor: isOnline ? 'pointer' : 'default', userSelect: 'none' }}
            title={isOnline ? 'Click to force full sync with cloud' : 'Offline mode · Saved locally'}
            onClick={async () => {
              if (isOnline) {
                toast.info('Syncing all data with MongoDB Atlas...');
                try {
                  const res = await syncTwoWay(true);
                  if (refreshPendingCount) refreshPendingCount();
                  toast.success(`Cloud sync completed! (${res.pulled} downloaded, ${res.synced} uploaded)`);
                } catch (e) {
                  toast.error('Sync failed: ' + (e.response?.data?.message || e.message));
                }
              }
            }}
          >
            <span className={`status-indicator-dot ${isOnline ? 'online' : 'offline'}`} />
            {isOnline
              ? pendingSync > 0
                ? 'Syncing'
                : 'Cloud Synced'
              : 'Offline-ready · Saved on this device'}
            {pendingSync > 0 && <span className="sync-count">({pendingSync})</span>}
          </div>
          <NavLink to="/settings" className="settings-link-btn" title="Settings & Family Invites" aria-label="Settings">
            <Settings size={18} strokeWidth={ICON_STROKE} aria-hidden="true" />
          </NavLink>
          <NotificationBell />
        </div>
      </header>

      {/* Main Desktop & Tablet Navigation */}
      <nav className="desktop-nav" ref={desktopNavRef} aria-label="Main navigation">
        <span
          aria-hidden="true"
          className={`nav-active-pill ${navIndicator.visible ? 'visible' : ''} ${navIndicator.isAi ? 'is-ai' : ''}`}
          style={{
            width: `${navIndicator.width}px`,
            height: `${navIndicator.height}px`,
            transform: `translate3d(${navIndicator.x}px, ${navIndicator.y}px, 0)`,
            transition: navIndicator.animate ? undefined : 'none',
          }}
        />
        <NavLink to="/" end className={({ isActive }) => `nav-btn ${isActive ? 'active' : ''}`}>
          <LayoutDashboard size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
          <span>Overview</span>
        </NavLink>
        <NavLink to="/ledger" className={({ isActive }) => `nav-btn ${isActive ? 'active' : ''}`}>
          <Receipt size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
          <span>Expenses</span>
        </NavLink>
        <NavLink to="/deposits" className={({ isActive }) => `nav-btn ${isActive ? 'active' : ''}`}>
          <TrendingUp size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
          <span>Income</span>
        </NavLink>
        <NavLink to="/accounts" className={({ isActive }) => `nav-btn ${isActive ? 'active' : ''}`}>
          <Wallet size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
          <span>Banks & Assets</span>
        </NavLink>
        <NavLink to="/tools" className={({ isActive }) => `nav-btn ${isActive ? 'active' : ''}`}>
          <CreditCard size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
          <span>Debts & Loans</span>
        </NavLink>
        <NavLink to="/tasks" className={({ isActive }) => `nav-btn ${isActive ? 'active' : ''}`}>
          <ListTodo size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
          <span>Tasks</span>
        </NavLink>
        <NavLink to="/vault" className={({ isActive }) => `nav-btn ${isActive ? 'active' : ''}`}>
          <Lock size={15} strokeWidth={ICON_STROKE} aria-hidden="true" />
          <span>Vault</span>
        </NavLink>
        <NavLink to="/reports" className={({ isActive }) => `nav-btn ${isActive ? 'active' : ''}`}>
          <BarChart3 size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
          <span>Reports</span>
        </NavLink>
        <NavLink
          to="/ai"
          className={({ isActive }) => `nav-btn nav-btn-ai ${isActive ? 'active' : ''}`}
        >
          <Sparkles size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
          <span>Ledger AI</span>
        </NavLink>
        {user?.role === 'admin' && (
          <NavLink
            to="/admin"
            className={({ isActive }) => `nav-btn nav-btn-admin ${isActive ? 'active' : ''}`}
          >
            <Shield size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
            <span>Admin</span>
          </NavLink>
        )}
      </nav>

      {/* Main Routed Content Area with Global Page Transition */}
      <main className="main-content">
        {/* C4: surface unresolved sync conflicts so losing writes are inspectable/restorable */}
        <SyncConflictBanner />
        {/* Phase 2.1 Batch 1: surface writes that exhausted their bounded retries and are recoverable */}
        <NeedsAttentionBanner />
        {/* Phase 5H: PWA update available — user-initiated refresh, never force-reloads mid-entry */}
        <PwaUpdateBanner />
        <React.Suspense fallback={<RouteSuspenseFallback />}>
          <PageTransition>
            {(displayLocation) => (
              <Routes location={displayLocation}>
                <Route path="/" element={<DashboardPage />} />
                <Route path="/ledger" element={<LedgerPage />} />
                <Route path="/transactions" element={<TransactionsPage />} />
                <Route path="/deposits" element={<DepositsPage />} />
                <Route path="/accounts" element={<AccountsPage />} />
                <Route path="/tools" element={<ToolsPage />} />
                <Route path="/tasks" element={<TasksOrLegacyVaultRoute />} />
                <Route path="/vault" element={<ProductivityPage section="vault" />} />
                <Route path="/productivity" element={<LegacyProductivityRedirect />} />
                <Route path="/reports" element={<ReportsPage />} />
                <Route path="/ai" element={<AiPage />} />
                <Route path="/notifications" element={<NotificationsPage />} />
                <Route path="/settings" element={<SettingsPage />} />
                <Route path="/developer" element={<DeveloperPage />} />
                <Route path="/admin" element={<AdminRouteGuard user={user} isVerifyingSession={isVerifyingSession} />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            )}
          </PageTransition>
        </React.Suspense>
      </main>

      {/* Global App Footer (hidden on Ledger AI for ChatGPT-style full-height chat) */}
      {!isAiPage && (
        <footer
          style={{
            borderTop: '1px solid #141a27',
            padding: '24px 16px 80px',
            marginTop: 'auto',
            textAlign: 'center',
            fontSize: '0.82rem',
            color: '#64748b',
          }}
        >
          <div style={{ maxWidth: '980px', margin: '0 auto', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
            <div>
              <span>Daily Ledger · Private in this browser · Cloud Synced</span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
              <NavLink
                to="/developer"
                style={{
                  color: '#ffffff',
                  fontWeight: 600,
                  textDecoration: 'none',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '4px 0',
                }}
              >
                <Code2 size={15} strokeWidth={ICON_STROKE} aria-hidden="true" />
                <span>Developer: Ashikur Rahman</span>
              </NavLink>

              <NavLink to="/settings" style={{ color: '#94a3b8', textDecoration: 'none' }}>
                Settings
              </NavLink>
            </div>
          </div>
        </footer>
      )}

      {/* Mobile Bottom Navigation */}
      <nav className="mobile-bottom-nav" aria-label="Quick navigation">
        <NavLink to="/" end className={({ isActive }) => (isActive ? 'active' : '')}>
          <LayoutDashboard size={19} strokeWidth={ICON_STROKE} className="nav-icon" aria-hidden="true" />
          <span>Overview</span>
        </NavLink>
        <NavLink to="/ledger" className={({ isActive }) => (isActive ? 'active' : '')}>
          <Receipt size={19} strokeWidth={ICON_STROKE} className="nav-icon" aria-hidden="true" />
          <span>Expenses</span>
        </NavLink>
        <NavLink to="/deposits" className={({ isActive }) => (isActive ? 'active' : '')}>
          <TrendingUp size={19} strokeWidth={ICON_STROKE} className="nav-icon" aria-hidden="true" />
          <span>Income</span>
        </NavLink>
        <NavLink to="/accounts" className={({ isActive }) => (isActive ? 'active' : '')}>
          <Wallet size={19} strokeWidth={ICON_STROKE} className="nav-icon" aria-hidden="true" />
          <span>Banks</span>
        </NavLink>
        <NavLink to="/ai" className={({ isActive }) => (isActive ? 'active' : '')}>
          <Sparkles size={19} strokeWidth={ICON_STROKE} className="nav-icon" aria-hidden="true" />
          <span>Ledger AI</span>
        </NavLink>
      </nav>

      {/* Mobile Drawer / Side Panel Modal */}
      {mobileMenuOpen && (
        <div className="mobile-drawer-overlay" onClick={() => setMobileMenuOpen(false)}>
          <div className="mobile-drawer-panel" onClick={(e) => e.stopPropagation()}>
            <div className="mobile-drawer-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <img src="/app-logo.png" alt="Daily Ledger Logo" style={{ width: '32px', height: '32px', borderRadius: '8px' }} />
                <div>
                  <div style={{ fontSize: '0.95rem', fontWeight: 800, color: '#f8fafc' }}>Daily Ledger</div>
                  <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Quick Access Panel</div>
                </div>
              </div>
              <button
                type="button"
                className="mobile-drawer-close"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close Navigation Menu"
              >
                <X size={18} strokeWidth={ICON_STROKE} aria-hidden="true" />
              </button>
            </div>

            <div className="mobile-drawer-body">
              <div className="mobile-drawer-section-title">Finance & Tools</div>

              <NavLink
                to="/transactions"
                className={({ isActive }) => `mobile-drawer-link ${isActive ? 'active' : ''}`}
                onClick={() => setMobileMenuOpen(false)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <ListOrdered size={20} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '0.92rem' }}>Transaction List</div>
                    <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>Date-grouped expense history</div>
                  </div>
                </div>
                <ChevronRight size={18} strokeWidth={ICON_STROKE} aria-hidden="true" />
              </NavLink>

              <NavLink
                to="/tools"
                className={({ isActive }) => `mobile-drawer-link ${isActive ? 'active' : ''}`}
                onClick={() => setMobileMenuOpen(false)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <CreditCard size={20} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '0.92rem' }}>Debts & Loans</div>
                    <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>Lending, borrowing & repayments</div>
                  </div>
                </div>
                <ChevronRight size={18} strokeWidth={ICON_STROKE} aria-hidden="true" />
              </NavLink>

              <div className="mobile-drawer-section-title" style={{ marginTop: '16px' }}>Productivity & Security</div>

              <NavLink
                to="/tasks"
                className={({ isActive }) => `mobile-drawer-link ${isActive ? 'active' : ''}`}
                onClick={() => setMobileMenuOpen(false)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <ListTodo size={20} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '0.92rem' }}>Daily Tasks</div>
                    <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>To-Do checklist & bill reminders</div>
                  </div>
                </div>
                <ChevronRight size={18} strokeWidth={ICON_STROKE} aria-hidden="true" />
              </NavLink>

              <NavLink
                to="/vault"
                className={({ isActive }) => `mobile-drawer-link ${isActive ? 'active' : ''}`}
                onClick={() => setMobileMenuOpen(false)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <Lock size={20} strokeWidth={ICON_STROKE} color="#fb7185" aria-hidden="true" />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '0.92rem' }}>Secure Vault</div>
                    <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>Encrypted Bank & bKash password keeper</div>
                  </div>
                </div>
                <ChevronRight size={18} strokeWidth={ICON_STROKE} aria-hidden="true" />
              </NavLink>

              {user?.role === 'admin' && (
                <>
                  <div className="mobile-drawer-section-title" style={{ marginTop: '16px' }}>Administration</div>
                  <NavLink
                    to="/admin"
                    className={({ isActive }) => `mobile-drawer-link admin-link ${isActive ? 'active' : ''}`}
                    onClick={() => setMobileMenuOpen(false)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                      <Shield size={20} strokeWidth={ICON_STROKE} color="#f87171" aria-hidden="true" />
                      <div>
                        <div style={{ fontWeight: 700, fontSize: '0.92rem', color: '#f87171' }}>Admin Control Center</div>
                        <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>Users overview & live ledger summaries</div>
                      </div>
                    </div>
                    <ChevronRight size={18} strokeWidth={ICON_STROKE} aria-hidden="true" />
                  </NavLink>
                </>
              )}

              <div className="mobile-drawer-section-title" style={{ marginTop: '16px' }}>More Navigation</div>

              <NavLink
                to="/reports"
                className={({ isActive }) => `mobile-drawer-link ${isActive ? 'active' : ''}`}
                onClick={() => setMobileMenuOpen(false)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <BarChart3 size={20} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '0.92rem' }}>Reports & Insights</div>
                    <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>Spending insights & saving opportunities</div>
                  </div>
                </div>
                <ChevronRight size={18} strokeWidth={ICON_STROKE} aria-hidden="true" />
              </NavLink>

              <NavLink
                to="/notifications"
                className={({ isActive }) => `mobile-drawer-link ${isActive ? 'active' : ''}`}
                onClick={() => setMobileMenuOpen(false)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <Bell size={20} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '0.92rem' }}>Notification Center</div>
                    <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>Smart alerts & history</div>
                  </div>
                </div>
                <ChevronRight size={18} strokeWidth={ICON_STROKE} aria-hidden="true" />
              </NavLink>

              <NavLink
                to="/developer"
                className={({ isActive }) => `mobile-drawer-link ${isActive ? 'active' : ''}`}
                onClick={() => setMobileMenuOpen(false)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <Code2 size={20} strokeWidth={ICON_STROKE} color="#94a3b8" aria-hidden="true" />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '0.92rem' }}>About Developer</div>
                    <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>Ashikur Rahman Profile</div>
                  </div>
                </div>
                <ChevronRight size={18} strokeWidth={ICON_STROKE} aria-hidden="true" />
              </NavLink>

              <NavLink
                to="/settings"
                className={({ isActive }) => `mobile-drawer-link ${isActive ? 'active' : ''}`}
                onClick={() => setMobileMenuOpen(false)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <Settings size={20} strokeWidth={ICON_STROKE} color="#94a3b8" aria-hidden="true" />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '0.92rem' }}>Settings & Backup</div>
                    <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>Profile, invite & full cloud restore</div>
                  </div>
                </div>
                <ChevronRight size={18} strokeWidth={ICON_STROKE} aria-hidden="true" />
              </NavLink>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <ScrollToTop disabled />
      <ToastProvider>
        <ConfirmProvider>
          <AuthProvider>
            <VaultSessionProvider>
              <AppContent />
            </VaultSessionProvider>
          </AuthProvider>
        </ConfirmProvider>
      </ToastProvider>
    </BrowserRouter>
  );
}
