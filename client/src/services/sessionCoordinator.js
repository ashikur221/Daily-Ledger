const CHANNEL_NAME = 'daily_ledger_session';
const STORAGE_EVENT_KEY = 'daily_ledger_session_event';
const EPOCH_STORAGE_KEY = 'daily_ledger_session_epoch';
const REFRESH_LEASE_KEY = 'daily_ledger_refresh_lock';
const REFRESH_LOCK_NAME = 'daily_ledger_refresh_lock';
const EPOCH_LOCK_NAME = 'daily_ledger_epoch_lock';

const IDB_NAME = 'daily_ledger_meta';
const IDB_VERSION = 1;
const IDB_STORE = 'session_meta';
const IDB_EPOCH_KEY = 'sessionEpoch';

const REFRESH_LEASE_TTL_MS = 8000;

export const SESSION_EVENTS = Object.freeze({
  SESSION_REFRESHED: 'SESSION_REFRESHED',
  SESSION_LOGOUT: 'SESSION_LOGOUT',
  ACCOUNT_SWITCHED: 'ACCOUNT_SWITCHED',
});

const VALID_EVENT_TYPES = new Set(Object.values(SESSION_EVENTS));

function generateTabId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `tab_${globalThis.crypto.randomUUID().slice(0, 8)}`;
  }
  return `tab_${Math.random().toString(36).slice(2, 10)}`;
}

function isValidEventPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (!VALID_EVENT_TYPES.has(payload.type)) return false;
  if (typeof payload.epoch !== 'number' || !Number.isInteger(payload.epoch) || payload.epoch < 0) return false;
  if (typeof payload.senderTabId !== 'string' || payload.senderTabId.length === 0) return false;
  if (typeof payload.timestamp !== 'number' || !Number.isFinite(payload.timestamp)) return false;
  return true;
}

/**
 * Creates a Shared Session Coordinator instance.
 * Accepts optional dependency overrides for deterministic unit testing.
 */
export function createSessionCoordinator(deps = {}) {
  const idb = deps.indexedDB !== undefined ? deps.indexedDB : globalThis.indexedDB;
  const locks = deps.locks !== undefined ? deps.locks : globalThis.navigator?.locks;
  const storage = deps.localStorage !== undefined ? deps.localStorage : globalThis.localStorage;
  const BroadcastChannelCtor =
    deps.BroadcastChannel !== undefined ? deps.BroadcastChannel : globalThis.BroadcastChannel;
  const win = deps.window !== undefined ? deps.window : globalThis.window;

  const tabId = deps.tabId || generateTabId();
  const listeners = new Set();

  let memoryEpoch = 0;
  let lastAppliedEpoch = 0;
  let lastRefreshTimestamp = 0;
  let idbUnavailable = !idb;
  let channel = null;
  let destroyed = false;

  const hasWebLocks = Boolean(locks && typeof locks.request === 'function');

  function getEpochCapability() {
    if (!idbUnavailable && idb) return 'indexeddb';
    if (hasWebLocks && storage) return 'weblocks-localstorage';
    return 'memory-only';
  }

  function isCrossTabCoordinationAvailable() {
    return getEpochCapability() !== 'memory-only';
  }

  function openEpochDb() {
    return new Promise((resolve, reject) => {
      try {
        const req = idb.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
      } catch (err) {
        reject(err);
      }
    });
  }

  async function readEpochFromIdb() {
    const db = await openEpochDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const req = store.get(IDB_EPOCH_KEY);
        req.onsuccess = () => resolve(typeof req.result === 'number' ? req.result : 0);
        req.onerror = () => reject(req.error || new Error('IndexedDB read failed'));
      });
    } finally {
      db.close?.();
    }
  }

  async function incrementEpochInIdb() {
    const db = await openEpochDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        const getReq = store.get(IDB_EPOCH_KEY);
        let nextEpoch = 1;

        getReq.onsuccess = () => {
          const current = typeof getReq.result === 'number' ? getReq.result : 0;
          nextEpoch = current + 1;
          store.put(nextEpoch, IDB_EPOCH_KEY);
        };
        getReq.onerror = () => reject(getReq.error || new Error('IndexedDB get failed'));
        tx.oncomplete = () => resolve(nextEpoch);
        tx.onerror = () => reject(tx.error || new Error('IndexedDB tx failed'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB tx aborted'));
      });
    } finally {
      db.close?.();
    }
  }

  function readEpochFromStorage() {
    try {
      const raw = storage?.getItem(EPOCH_STORAGE_KEY);
      const parsed = raw ? Number(raw) : 0;
      return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
    } catch {
      return 0;
    }
  }

  async function getSessionEpoch() {
    if (!idbUnavailable && idb) {
      try {
        const val = await readEpochFromIdb();
        memoryEpoch = Math.max(memoryEpoch, val);
        return val;
      } catch {
        idbUnavailable = true;
      }
    }

    if (hasWebLocks && storage) {
      return locks.request(EPOCH_LOCK_NAME, { mode: 'shared' }, async () => {
        const val = readEpochFromStorage();
        memoryEpoch = Math.max(memoryEpoch, val);
        return val;
      });
    }

    return memoryEpoch;
  }

  async function incrementSessionEpoch() {
    if (!idbUnavailable && idb) {
      try {
        const next = await incrementEpochInIdb();
        memoryEpoch = next;
        lastAppliedEpoch = Math.max(lastAppliedEpoch, next);
        return next;
      } catch {
        idbUnavailable = true;
      }
    }

    if (hasWebLocks && storage) {
      return locks.request(EPOCH_LOCK_NAME, { mode: 'exclusive' }, async () => {
        const current = readEpochFromStorage();
        const next = current + 1;
        storage.setItem(EPOCH_STORAGE_KEY, String(next));
        memoryEpoch = next;
        lastAppliedEpoch = Math.max(lastAppliedEpoch, next);
        return next;
      });
    }

    // Both IndexedDB and Web Locks unavailable: safe same-tab in-memory increment only.
    memoryEpoch += 1;
    lastAppliedEpoch = Math.max(lastAppliedEpoch, memoryEpoch);
    return memoryEpoch;
  }

  function handleIncomingEvent(rawPayload) {
    if (destroyed || !isValidEventPayload(rawPayload)) return false;
    if (rawPayload.senderTabId === tabId) return false;

    if (rawPayload.type === SESSION_EVENTS.SESSION_REFRESHED) {
      if (rawPayload.epoch < lastAppliedEpoch) return false;
      if (rawPayload.timestamp <= lastRefreshTimestamp) return false;
      lastRefreshTimestamp = rawPayload.timestamp;
    } else {
      if (rawPayload.epoch <= lastAppliedEpoch) return false;
    }

    lastAppliedEpoch = Math.max(lastAppliedEpoch, rawPayload.epoch);
    memoryEpoch = Math.max(memoryEpoch, rawPayload.epoch);

    for (const listener of listeners) {
      try {
        listener(rawPayload);
      } catch {}
    }
    return true;
  }

  function handleStorageEvent(e) {
    if (e?.key !== STORAGE_EVENT_KEY || !e.newValue) return;
    try {
      const parsed = JSON.parse(e.newValue);
      handleIncomingEvent(parsed);
    } catch {}
  }

  if (typeof BroadcastChannelCtor === 'function') {
    try {
      channel = new BroadcastChannelCtor(CHANNEL_NAME);
      channel.onmessage = (event) => handleIncomingEvent(event?.data);
    } catch {
      channel = null;
    }
  }

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('storage', handleStorageEvent);
  }

  function broadcastEvent(type, epoch) {
    if (destroyed || !VALID_EVENT_TYPES.has(type)) return null;
    const payload = {
      type,
      epoch,
      senderTabId: tabId,
      timestamp: Date.now(),
    };

    if (type === SESSION_EVENTS.SESSION_REFRESHED) {
      lastRefreshTimestamp = payload.timestamp;
    }

    if (channel) {
      try {
        channel.postMessage(payload);
      } catch {}
    }

    if (storage) {
      try {
        storage.setItem(STORAGE_EVENT_KEY, JSON.stringify(payload));
      } catch {}
    }

    return payload;
  }

  async function withRefreshLock(fn) {
    if (hasWebLocks) {
      return locks.request(REFRESH_LOCK_NAME, { mode: 'exclusive' }, fn);
    }

    // Fallback when Web Locks are unavailable: best-effort localStorage TTL lease + jitter.
    if (storage) {
      const jitterMs = 15 + Math.floor(Math.random() * 35);
      await new Promise((r) => setTimeout(r, jitterMs));

      const now = Date.now();
      try {
        const existingRaw = storage.getItem(REFRESH_LEASE_KEY);
        if (existingRaw) {
          const existing = JSON.parse(existingRaw);
          if (existing?.expiresAt > now && existing?.ownerTabId !== tabId) {
            await new Promise((r) => setTimeout(r, 150));
          }
        }
        storage.setItem(
          REFRESH_LEASE_KEY,
          JSON.stringify({ ownerTabId: tabId, expiresAt: Date.now() + REFRESH_LEASE_TTL_MS })
        );
      } catch {}

      try {
        return await fn();
      } finally {
        try {
          const currentRaw = storage.getItem(REFRESH_LEASE_KEY);
          if (currentRaw) {
            const current = JSON.parse(currentRaw);
            if (current?.ownerTabId === tabId) {
              storage.removeItem(REFRESH_LEASE_KEY);
            }
          }
        } catch {}
      }
    }

    return fn();
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function destroy() {
    destroyed = true;
    listeners.clear();
    if (channel) {
      try {
        channel.close();
      } catch {}
      channel = null;
    }
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('storage', handleStorageEvent);
    }
  }

  return {
    tabId,
    getEpochCapability,
    isCrossTabCoordinationAvailable,
    getSessionEpoch,
    incrementSessionEpoch,
    broadcastEvent,
    withRefreshLock,
    subscribe,
    destroy,
    getLastAppliedEpoch: () => lastAppliedEpoch,
    getLastRefreshTimestamp: () => lastRefreshTimestamp,
    _handleIncomingEvent: handleIncomingEvent,
  };
}

export const sessionCoordinator = createSessionCoordinator();
export default sessionCoordinator;
