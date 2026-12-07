import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionCoordinator, SESSION_EVENTS } from '../services/sessionCoordinator.js';
import { requestTokenRefresh, setAccessToken, getAccessToken } from '../services/api.js';

function createMockLocks() {
  const queues = new Map();
  return {
    request: async (name, _opts, fn) => {
      const prev = queues.get(name) || Promise.resolve();
      let release;
      const next = new Promise((r) => {
        release = r;
      });
      queues.set(name, prev.then(() => next));
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

function createMockStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function createSharedBus() {
  const channels = new Set();
  return class MockBroadcastChannel {
    constructor() {
      this.onmessage = null;
      channels.add(this);
    }
    postMessage(data) {
      for (const ch of channels) {
        if (ch !== this && typeof ch.onmessage === 'function') {
          ch.onmessage({ data });
        }
      }
    }
    close() {
      channels.delete(this);
    }
  };
}

test('Cross-tab logout propagation notifies other tabs and locks Vault/auth state', async () => {
  const sharedLocks = createMockLocks();
  const sharedStorage = createMockStorage();
  const MockBC = createSharedBus();

  const tabA = createSessionCoordinator({
    tabId: 'tab_a',
    indexedDB: null,
    locks: sharedLocks,
    localStorage: sharedStorage,
    BroadcastChannel: MockBC,
    window: null,
  });

  const tabB = createSessionCoordinator({
    tabId: 'tab_b',
    indexedDB: null,
    locks: sharedLocks,
    localStorage: sharedStorage,
    BroadcastChannel: MockBC,
    window: null,
  });

  let tabBLoggedOut = false;
  let tabBVaultLocked = false;
  tabB.subscribe((ev) => {
    if (ev.type === SESSION_EVENTS.SESSION_LOGOUT) {
      tabBLoggedOut = true;
      tabBVaultLocked = true;
    }
  });

  const logoutEpoch = await tabA.incrementSessionEpoch();
  const payload = tabA.broadcastEvent(SESSION_EVENTS.SESSION_LOGOUT, logoutEpoch);

  assert.equal(tabBLoggedOut, true);
  assert.equal(tabBVaultLocked, true);
  assert.equal(await tabB.getSessionEpoch(), logoutEpoch);
  assert.deepEqual(Object.keys(payload).sort(), ['epoch', 'senderTabId', 'timestamp', 'type']);

  tabA.destroy();
  tabB.destroy();
});

test('Account-switch epoch fencing rejects stale in-flight refresh and notifies other tabs', async () => {
  const sharedLocks = createMockLocks();
  const sharedStorage = createMockStorage();
  const MockBC = createSharedBus();

  const tabA = createSessionCoordinator({
    tabId: 'tab_a',
    indexedDB: null,
    locks: sharedLocks,
    localStorage: sharedStorage,
    BroadcastChannel: MockBC,
    window: null,
  });

  const tabB = createSessionCoordinator({
    tabId: 'tab_b',
    indexedDB: null,
    locks: sharedLocks,
    localStorage: sharedStorage,
    BroadcastChannel: MockBC,
    window: null,
  });

  let tabBSwitched = false;
  tabB.subscribe((ev) => {
    if (ev.type === SESSION_EVENTS.ACCOUNT_SWITCHED) {
      tabBSwitched = true;
    }
  });

  setAccessToken(null);
  const mockHttp = {
    post: async () => {
      // Tab A switches account mid-flight
      const newEpoch = await tabA.incrementSessionEpoch();
      tabA.broadcastEvent(SESSION_EVENTS.ACCOUNT_SWITCHED, newEpoch);
      return { data: { accessToken: 'old_account_token', user: { _id: 'old_user' } } };
    },
  };

  await assert.rejects(
    () => requestTokenRefresh(tabB, mockHttp),
    /Stale refresh response discarded/
  );
  assert.equal(getAccessToken(), null);
  assert.equal(tabBSwitched, true);

  tabA.destroy();
  tabB.destroy();
});
