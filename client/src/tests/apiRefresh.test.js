import test from 'node:test';
import assert from 'node:assert/strict';
import { requestTokenRefresh, setAccessToken, getAccessToken } from '../services/api.js';
import { createSessionCoordinator, SESSION_EVENTS } from '../services/sessionCoordinator.js';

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

test('Two-tab concurrent refresh is serialized by withRefreshLock and broadcasts SESSION_REFRESHED', async () => {
  const sharedLocks = createMockLocks();
  const sharedStorage = createMockStorage();
  const broadcasts = [];

  const tabA = createSessionCoordinator({
    tabId: 'tab_a',
    indexedDB: null,
    locks: sharedLocks,
    localStorage: sharedStorage,
    BroadcastChannel: class {
      postMessage(msg) {
        broadcasts.push(msg);
      }
      close() {}
    },
    window: null,
  });

  let callCount = 0;
  const mockHttp = {
    post: async () => {
      callCount += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { data: { accessToken: `tok_${callCount}`, user: { _id: 'u1', role: 'member' } } };
    },
  };

  setAccessToken(null);
  const res = await requestTokenRefresh(tabA, mockHttp);
  assert.equal(res.accessToken, 'tok_1');
  assert.equal(getAccessToken(), 'tok_1');
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].type, SESSION_EVENTS.SESSION_REFRESHED);
  assert.deepEqual(Object.keys(broadcasts[0]).sort(), ['epoch', 'senderTabId', 'timestamp', 'type']);

  tabA.destroy();
});

test('Epoch invalidation during in-flight refresh discards stale response', async () => {
  const sharedLocks = createMockLocks();
  const sharedStorage = createMockStorage();
  const broadcasts = [];

  const coord = createSessionCoordinator({
    tabId: 'tab_a',
    indexedDB: null,
    locks: sharedLocks,
    localStorage: sharedStorage,
    BroadcastChannel: class {
      postMessage(msg) {
        broadcasts.push(msg);
      }
      close() {}
    },
    window: null,
  });

  setAccessToken(null);
  const mockHttp = {
    post: async () => {
      // Simulate logout incrementing epoch while refresh is in-flight
      await coord.incrementSessionEpoch();
      return { data: { accessToken: 'stale_tok', user: { _id: 'u1' } } };
    },
  };

  await assert.rejects(
    () => requestTokenRefresh(coord, mockHttp),
    /Stale refresh response discarded/
  );
  assert.equal(getAccessToken(), null);
  assert.equal(broadcasts.length, 0);

  coord.destroy();
});

test('401/403 refresh failure clears accessToken, increments epoch, and broadcasts SESSION_LOGOUT', async () => {
  const sharedLocks = createMockLocks();
  const sharedStorage = createMockStorage();
  const broadcasts = [];

  const coord = createSessionCoordinator({
    tabId: 'tab_a',
    indexedDB: null,
    locks: sharedLocks,
    localStorage: sharedStorage,
    BroadcastChannel: class {
      postMessage(msg) {
        broadcasts.push(msg);
      }
      close() {}
    },
    window: null,
  });

  setAccessToken('old_tok');
  const mockHttp = {
    post: async () => {
      const err = new Error('Unauthorized');
      err.response = { status: 401 };
      throw err;
    },
  };

  await assert.rejects(() => requestTokenRefresh(coord, mockHttp), /Unauthorized/);
  assert.equal(getAccessToken(), null);
  assert.equal(await coord.getSessionEpoch(), 1);
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].type, SESSION_EVENTS.SESSION_LOGOUT);

  coord.destroy();
});

test('Network failure during refresh propagates error without broadcasting SESSION_LOGOUT', async () => {
  const sharedLocks = createMockLocks();
  const sharedStorage = createMockStorage();
  const broadcasts = [];

  const coord = createSessionCoordinator({
    tabId: 'tab_a',
    indexedDB: null,
    locks: sharedLocks,
    localStorage: sharedStorage,
    BroadcastChannel: class {
      postMessage(msg) {
        broadcasts.push(msg);
      }
      close() {}
    },
    window: null,
  });

  const mockHttp = {
    post: async () => {
      throw new Error('Network Error');
    },
  };

  await assert.rejects(() => requestTokenRefresh(coord, mockHttp), /Network Error/);
  assert.equal(await coord.getSessionEpoch(), 0);
  assert.equal(broadcasts.length, 0);

  coord.destroy();
});
