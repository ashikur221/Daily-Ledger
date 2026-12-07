import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionCoordinator, SESSION_EVENTS } from '../services/sessionCoordinator.js';

function createMockStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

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

function createMockIndexedDB() {
  const stores = new Map();
  let txQueue = Promise.resolve();

  return {
    open: () => {
      const req = {};
      queueMicrotask(() => {
        if (!stores.has('session_meta')) {
          stores.set('session_meta', new Map());
          req.result = {
            objectStoreNames: { contains: (n) => stores.has(n) },
            createObjectStore: (n) => stores.set(n, new Map()),
          };
          req.onupgradeneeded?.();
        }
        req.result = {
          close: () => {},
          transaction: (_storeName, mode) => {
            const tx = {};
            const storeMap = stores.get('session_meta');
            const runTx = async () => {
              // Serialize readwrite transactions
            };
            const schedule = (fn) => {
              txQueue = txQueue.then(async () => {
                await runTx();
                fn();
                if (mode === 'readwrite') {
                  queueMicrotask(() => tx.oncomplete?.());
                }
              });
            };
            tx.objectStore = () => ({
              get: (key) => {
                const getReq = {};
                schedule(() => {
                  getReq.result = storeMap.get(key);
                  getReq.onsuccess?.();
                });
                return getReq;
              },
              put: (val, key) => {
                storeMap.set(key, val);
              },
            });
            return tx;
          },
        };
        req.onsuccess?.();
      });
      return req;
    },
  };
}

test('IndexedDB atomic epoch increments and concurrent multi-tab increments', async () => {
  const sharedIdb = createMockIndexedDB();
  const tabA = createSessionCoordinator({
    tabId: 'tab_a',
    indexedDB: sharedIdb,
    locks: null,
    localStorage: null,
    BroadcastChannel: null,
    window: null,
  });
  const tabB = createSessionCoordinator({
    tabId: 'tab_b',
    indexedDB: sharedIdb,
    locks: null,
    localStorage: null,
    BroadcastChannel: null,
    window: null,
  });

  assert.equal(tabA.getEpochCapability(), 'indexeddb');
  assert.equal(tabA.isCrossTabCoordinationAvailable(), true);
  assert.equal(await tabA.getSessionEpoch(), 0);

  const [e1, e2, e3] = await Promise.all([
    tabA.incrementSessionEpoch(),
    tabB.incrementSessionEpoch(),
    tabA.incrementSessionEpoch(),
  ]);

  assert.deepEqual([e1, e2, e3].sort((a, b) => a - b), [1, 2, 3]);
  assert.equal(await tabB.getSessionEpoch(), 3);

  tabA.destroy();
  tabB.destroy();
});

test('Web Locks + localStorage fallback when IndexedDB is unavailable', async () => {
  const sharedStorage = createMockStorage();
  const sharedLocks = createMockLocks();

  const tabA = createSessionCoordinator({
    tabId: 'tab_a',
    indexedDB: null,
    locks: sharedLocks,
    localStorage: sharedStorage,
    BroadcastChannel: null,
    window: null,
  });
  const tabB = createSessionCoordinator({
    tabId: 'tab_b',
    indexedDB: null,
    locks: sharedLocks,
    localStorage: sharedStorage,
    BroadcastChannel: null,
    window: null,
  });

  assert.equal(tabA.getEpochCapability(), 'weblocks-localstorage');
  assert.equal(tabA.isCrossTabCoordinationAvailable(), true);

  const [e1, e2] = await Promise.all([
    tabA.incrementSessionEpoch(),
    tabB.incrementSessionEpoch(),
  ]);

  assert.deepEqual([e1, e2].sort((a, b) => a - b), [1, 2]);
  assert.equal(await tabA.getSessionEpoch(), 2);

  tabA.destroy();
  tabB.destroy();
});

test('Unavailable IndexedDB and Web Locks falls back to memory-only and marks cross-tab unavailable', async () => {
  const coord = createSessionCoordinator({
    tabId: 'tab_mem',
    indexedDB: null,
    locks: null,
    localStorage: createMockStorage(),
    BroadcastChannel: null,
    window: null,
  });

  assert.equal(coord.getEpochCapability(), 'memory-only');
  assert.equal(coord.isCrossTabCoordinationAvailable(), false);
  assert.equal(await coord.incrementSessionEpoch(), 1);
  assert.equal(await coord.getSessionEpoch(), 1);

  coord.destroy();
});

test('Broadcast payload privacy, event validation, and stale/duplicate filtering', () => {
  const received = [];
  const coord = createSessionCoordinator({
    tabId: 'tab_receiver',
    indexedDB: null,
    locks: null,
    localStorage: createMockStorage(),
    BroadcastChannel: null,
    window: null,
  });

  coord.subscribe((ev) => received.push(ev));

  // Valid event from another tab
  const ok1 = coord._handleIncomingEvent({
    type: SESSION_EVENTS.SESSION_LOGOUT,
    epoch: 5,
    senderTabId: 'tab_other',
    timestamp: Date.now(),
  });
  assert.equal(ok1, true);
  assert.equal(received.length, 1);

  // Duplicate/stale epoch ignored
  const stale = coord._handleIncomingEvent({
    type: SESSION_EVENTS.SESSION_REFRESHED,
    epoch: 5,
    senderTabId: 'tab_other',
    timestamp: Date.now(),
  });
  assert.equal(stale, false);

  // Same-tab event ignored
  const selfEv = coord._handleIncomingEvent({
    type: SESSION_EVENTS.ACCOUNT_SWITCHED,
    epoch: 6,
    senderTabId: 'tab_receiver',
    timestamp: Date.now(),
  });
  assert.equal(selfEv, false);

  // Invalid event type ignored
  const invalid = coord._handleIncomingEvent({
    type: 'UNKNOWN_EVENT',
    epoch: 7,
    senderTabId: 'tab_other',
    timestamp: Date.now(),
  });
  assert.equal(invalid, false);

  // Outgoing broadcast contains only approved minimal fields
  const sent = coord.broadcastEvent(SESSION_EVENTS.SESSION_REFRESHED, 8);
  assert.deepEqual(Object.keys(sent).sort(), ['epoch', 'senderTabId', 'timestamp', 'type']);

  // Same-epoch SESSION_REFRESHED with newer timestamp is accepted
  const nowTs = Date.now() + 1000;
  const sameEpochRefresh = coord._handleIncomingEvent({
    type: SESSION_EVENTS.SESSION_REFRESHED,
    epoch: 5,
    senderTabId: 'tab_other',
    timestamp: nowTs,
  });
  assert.equal(sameEpochRefresh, true);

  // Duplicate SESSION_REFRESHED with same timestamp is ignored
  const dupRefresh = coord._handleIncomingEvent({
    type: SESSION_EVENTS.SESSION_REFRESHED,
    epoch: 5,
    senderTabId: 'tab_other',
    timestamp: nowTs,
  });
  assert.equal(dupRefresh, false);

  coord.destroy();
});
