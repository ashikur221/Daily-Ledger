import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import api, { setAccessToken, setOnTokenRefreshed, requestTokenRefresh } from '../services/api';
import { syncTwoWay, initNetworkSync, getPendingCount, clearLocalUserData, flushSyncQueue, setActiveUserId } from '../services/syncService';
import { saveOfflineVerifier, removeOfflineVerifier, verifyOfflinePassword } from '../utils/offlineAuth';
import { resolvePersistedUserId } from '../db/userScope';
import { useToast } from './ToastContext';
import { markStartup } from '../utils/startupPerf';

const ACTIVE_USER_KEY = 'daily_ledger_active_user_id';
const getUserKey = (u) => String(u?._id || u?.id || '');

// Bind the active identity synchronously from persisted auth state (C2) so that
// offline / cold-start scoped reads never run before an identity is established.
// Fails closed to null when no persisted identity can be resolved.
setActiveUserId(resolvePersistedUserId(typeof window !== 'undefined' ? window.localStorage : null));

const AuthContext = createContext(null);

export const AuthProvider = ({ children }) => {
  const toast = useToast();

  // Initialize user synchronously from localStorage if available so offline loads render immediately.
  // Start with member role until server refresh verifies privileges online.
  const [user, setUser] = useState(() => {
    try {
      const stored = localStorage.getItem('daily_ledger_auth');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed.user) return { ...parsed.user, role: 'member' };
      }
    } catch {}
    return null;
  });

  // Never block initial shell render on network auth refresh
  const [loading] = useState(false);
  const [isVerifyingSession, setIsVerifyingSession] = useState(
    () => typeof navigator !== 'undefined' && navigator.onLine
  );
  const isRestoringRef = useRef(false);
  const [pendingSync, setPendingSync] = useState(0);
  const [isOnline, setIsOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);

  // Try to restore/verify session via unified token refresh in the background
  const restoreSession = useCallback(async () => {
    if (isRestoringRef.current) return;

    let storedUser = null;
    const storedAuth = localStorage.getItem('daily_ledger_auth');
    if (storedAuth) {
      try {
        const parsed = JSON.parse(storedAuth);
        if (parsed.user) {
          storedUser = parsed.user;
        }
      } catch {}
    }

    // If completely offline, keep storedUser (without offline admin privileges) and don't make network calls
    if (!navigator.onLine) {
      // Re-bind the active identity from persisted state before any scoped read (C2),
      // covering cold offline startup and browser reload while offline.
      const offlineKey = getUserKey(storedUser) || resolvePersistedUserId(window.localStorage);
      if (offlineKey) {
        setActiveUserId(offlineKey);
        localStorage.setItem(ACTIVE_USER_KEY, offlineKey);
      } else {
        // Fail closed: without a resolvable identity, never expose any records.
        setActiveUserId(null);
      }
      if (storedUser) {
        setUser((prev) => (prev ? { ...prev, role: 'member' } : { ...storedUser, role: 'member' }));
      }
      setIsVerifyingSession(false);
      markStartup('dl:auth_ready', { mode: 'offline', hasUser: Boolean(storedUser) });
      return;
    }

    markStartup('dl:auth_ready', { mode: 'non_blocking', hasUser: Boolean(storedUser) });
    isRestoringRef.current = true;
    setIsVerifyingSession(true);

    try {
      const data = await requestTokenRefresh();
      setUser(data.user);

      const newKey = getUserKey(data.user);
      const prevKey = localStorage.getItem(ACTIVE_USER_KEY);
      let needsFullPull = false;
      if (newKey && (!prevKey || prevKey !== newKey)) {
        await clearLocalUserData();
        localStorage.setItem(ACTIVE_USER_KEY, newKey);
        needsFullPull = true;
      }
      if (newKey) setActiveUserId(newKey);

      // Run two-way sync on session restore (delta unless account switched)
      syncTwoWay(needsFullPull)
        .then(() => {
          refreshPendingCount();
          if (needsFullPull) {
            toast.info('Synced latest records from cloud.');
          }
        })
        .catch(() => {});
    } catch {
      // On any background refresh failure, retain cached offline user session (with member role only)
      if (storedUser) {
        setUser((prev) => (prev ? { ...prev, role: 'member' } : { ...storedUser, role: 'member' }));
      } else {
        setUser((prev) => (prev ? { ...prev, role: 'member' } : null));
      }
    } finally {
      isRestoringRef.current = false;
      setIsVerifyingSession(false);
    }
  }, [toast]);

  const refreshPendingCount = async () => {
    try {
      const count = await getPendingCount();
      setPendingSync(count);
    } catch {}
  };

  useEffect(() => {
    // On token refresh, update user state
    setOnTokenRefreshed((data) => setUser(data.user));

    // Listen for forced logout (e.g., refresh token expired)
    const handleLogout = () => {
      // Fail closed: drop the local identity so no user records remain readable.
      setActiveUserId(null);
      setUser(null);
      setIsVerifyingSession(false);
      setAccessToken(null);
    };
    window.addEventListener('auth:logout', handleLogout);

    // Network status
    const handleOnline = () => {
      setIsOnline(true);
      toast.success('Back online! Syncing data with cloud...');
      restoreSession();
    };
    const handleOffline = () => {
      setIsOnline(false);
      toast.warning('You are offline. Changes will save locally and sync when reconnected.');
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('daily_ledger:sync_completed', refreshPendingCount);

    // Init auto-sync on reconnect or focus
    const cleanup = initNetworkSync(({ synced, pulled }) => {
      refreshPendingCount();
      if (synced > 0 || pulled > 0) {
        toast.info(
          `Sync complete: ${synced ? `${synced} uploaded` : ''}${
            synced && pulled ? ', ' : ''
          }${pulled ? `${pulled} updated from cloud` : ''}`
        );
      }
    });

    restoreSession();

    return () => {
      window.removeEventListener('auth:logout', handleLogout);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('daily_ledger:sync_completed', refreshPendingCount);
      cleanup();
    };
  }, [restoreSession, toast]);

  const login = async (email, password, rememberMe = true) => {
    if (!navigator.onLine) {
      const { user: verifiedUser } = await verifyOfflinePassword(email, password);
      setAccessToken(null);

      // Bind identity for scoped reads and fence any previously active account (C2).
      const verifiedKey = getUserKey(verifiedUser);
      const prevKey = localStorage.getItem(ACTIVE_USER_KEY);
      if (verifiedKey && prevKey !== verifiedKey) {
        await clearLocalUserData();
      }
      if (verifiedKey) {
        localStorage.setItem(ACTIVE_USER_KEY, verifiedKey);
        setActiveUserId(verifiedKey);
      } else {
        setActiveUserId(null);
      }

      setUser(verifiedUser);
      toast.warning('Offline Mode: Signed in locally. Cloud sync remains paused until online.');
      return verifiedUser;
    }

    const { data } = await api.post('/auth/login', { email, password, rememberMe });
    setAccessToken(data.accessToken);
    setUser(data.user);

    const newKey = getUserKey(data.user);
    const prevKey = localStorage.getItem(ACTIVE_USER_KEY);
    let needsFullPull = false;
    if (newKey && (!prevKey || prevKey !== newKey)) {
      await clearLocalUserData();
      localStorage.setItem(ACTIVE_USER_KEY, newKey);
      needsFullPull = true;
    }
    if (newKey) setActiveUserId(newKey);

    if (rememberMe) {
      localStorage.setItem('daily_ledger_remember_me', 'true');
      localStorage.setItem('daily_ledger_remembered_email', email);
      if (data.refreshToken) {
        localStorage.setItem('daily_ledger_auth', JSON.stringify({ refreshToken: data.refreshToken, user: data.user }));
      }
      try {
        await saveOfflineVerifier(email, password, data.user);
      } catch (verifierErr) {
        console.error('Offline verifier generation failed:', verifierErr?.message || 'Unknown error');
      }
    } else {
      localStorage.removeItem('daily_ledger_remember_me');
      localStorage.removeItem('daily_ledger_remembered_email');
      localStorage.removeItem('daily_ledger_auth');
      removeOfflineVerifier(email);
    }

    // Two-way sync on login (force full pull if switching accounts)
    syncTwoWay(needsFullPull)
      .then(({ pulled }) => {
        refreshPendingCount();
        if (pulled > 0) {
          toast.info(`Synced ${pulled} record(s) from cloud.`);
        }
      })
      .catch(() => {});

    return data.user;
  };

  const register = async (name, email, password, inviteToken) => {
    const { data } = await api.post('/auth/register', { name, email, password, inviteToken });
    setAccessToken(data.accessToken);
    setUser(data.user);
    await clearLocalUserData();
    const newKey = getUserKey(data.user);
    if (newKey) {
      localStorage.setItem(ACTIVE_USER_KEY, newKey);
    }
    syncTwoWay(true).then(() => refreshPendingCount()).catch(() => {});
    return data.user;
  };

  const logout = async () => {
    try {
      if (navigator.onLine) {
        await flushSyncQueue().catch(() => {});
      }
      let refreshBody = {};
      const storedAuth = localStorage.getItem('daily_ledger_auth');
      if (storedAuth) {
        try {
          const parsed = JSON.parse(storedAuth);
          if (parsed.refreshToken) refreshBody.refreshToken = parsed.refreshToken;
        } catch {}
      }
      if (navigator.onLine) {
        await api.post('/auth/logout', refreshBody);
      }
    } catch {}
    await clearLocalUserData().catch(() => {});
    localStorage.removeItem(ACTIVE_USER_KEY);
    localStorage.removeItem('daily_ledger_auth');
    setPendingSync(0);
    setIsVerifyingSession(false);
    setAccessToken(null);
    setUser(null);
    toast.info('Signed out successfully');
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        isVerifyingSession,
        login,
        register,
        logout,
        pendingSync,
        setPendingSync,
        refreshPendingCount,
        isOnline,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
};
