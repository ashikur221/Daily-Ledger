import axios from 'axios';
import { sessionCoordinator, SESSION_EVENTS } from './sessionCoordinator.js';

const BASE_URL = import.meta.env?.VITE_API_URL || 'http://localhost:5000/api';

let _accessToken = null;
try {
  _accessToken = sessionStorage.getItem('daily_ledger_access_token');
} catch {}

let _onTokenRefreshed = null;

export const setAccessToken = (token) => {
  _accessToken = token;
  try {
    if (token) {
      sessionStorage.setItem('daily_ledger_access_token', token);
    } else {
      sessionStorage.removeItem('daily_ledger_access_token');
    }
  } catch {}
};

export const getAccessToken = () => {
  if (!_accessToken) {
    try {
      _accessToken = sessionStorage.getItem('daily_ledger_access_token');
    } catch {}
  }
  return _accessToken;
};

export const setOnTokenRefreshed = (fn) => { _onTokenRefreshed = fn; };

let _refreshPromise = null;

/**
 * Unified singleton for token refreshing across the entire app.
 * Coordinates across tabs via sessionCoordinator to prevent refresh races and stale session resurrection.
 */
export const requestTokenRefresh = async (coordinator = sessionCoordinator, httpClient = axios) => {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('Offline');
  }
  if (_refreshPromise) return _refreshPromise;

  _refreshPromise = (async () => {
    try {
      const startEpoch = await coordinator.getSessionEpoch();

      return await coordinator.withRefreshLock(async () => {
        const lockEpoch = await coordinator.getSessionEpoch();
        if (lockEpoch !== startEpoch) {
          throw new Error('Session epoch changed before refresh');
        }

        let refreshBody = {};
        try {
          const storedAuth = typeof localStorage !== 'undefined' ? localStorage.getItem('daily_ledger_auth') : null;
          if (storedAuth) {
            const parsed = JSON.parse(storedAuth);
            if (parsed.refreshToken) refreshBody.refreshToken = parsed.refreshToken;
          }
        } catch {}

        try {
          const { data } = await httpClient.post(`${BASE_URL}/auth/refresh`, refreshBody, {
            withCredentials: true,
            timeout: 8000,
          });

          const endEpoch = await coordinator.getSessionEpoch();
          if (endEpoch !== startEpoch) {
            throw new Error('Stale refresh response discarded due to epoch change');
          }

          setAccessToken(data.accessToken);

          if (data.refreshToken && typeof localStorage !== 'undefined') {
            try {
              const currentAuth = JSON.parse(localStorage.getItem('daily_ledger_auth') || '{}');
              localStorage.setItem(
                'daily_ledger_auth',
                JSON.stringify({ ...currentAuth, refreshToken: data.refreshToken, user: data.user })
              );
            } catch {}
          }

          if (_onTokenRefreshed) _onTokenRefreshed(data);
          coordinator.broadcastEvent(SESSION_EVENTS.SESSION_REFRESHED, startEpoch);
          return data;
        } catch (err) {
          const status = err?.response?.status;
          if (status === 401 || status === 403) {
            setAccessToken(null);
            try {
              const logoutEpoch = await coordinator.incrementSessionEpoch();
              coordinator.broadcastEvent(SESSION_EVENTS.SESSION_LOGOUT, logoutEpoch);
            } catch {}
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
              window.dispatchEvent(new Event('auth:logout'));
            }
          }
          throw err;
        }
      });
    } finally {
      _refreshPromise = null;
    }
  })();

  return _refreshPromise;
};

const api = axios.create({
  baseURL: BASE_URL,
  withCredentials: true, // send httpOnly refresh cookie
  timeout: 15000,
});

// Attach access token to every request
api.interceptors.request.use((config) => {
  const token = getAccessToken();
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Auto-refresh on 401 for any authenticated endpoint using unified singleton
api.interceptors.response.use(
  (res) => res,
  async (error) => {
    const original = error.config;

    const isAuthEndpoint =
      original?.url?.includes('/auth/login') ||
      original?.url?.includes('/auth/register') ||
      original?.url?.includes('/auth/refresh');

    if (error.response?.status === 401 && !original?._retry && !isAuthEndpoint) {
      original._retry = true;

      try {
        const data = await requestTokenRefresh();
        original.headers.Authorization = `Bearer ${data.accessToken}`;
        return api(original);
      } catch (refreshErr) {
        return Promise.reject(refreshErr);
      }
    }

    return Promise.reject(error);
  }
);

export default api;
