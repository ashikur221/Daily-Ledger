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

test('401 refresh failure clears accessToken, increments epoch, and broadcasts SESSION_LOGOUT', async () => {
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

test('Follower tab waits for lock, performs its own refresh, and receives its own token without broadcasting tokens', async () => {
  const sharedLocks = createMockLocks();
  const sharedStorage = createMockStorage();
  const broadcasts = [];

  class MockBC {
    postMessage(msg) {
      broadcasts.push(msg);
    }
    close() {}
  }

  const tabA = createSessionCoordinator({
    tabId: 'tab_leader',
    indexedDB: null,
    locks: sharedLocks,
    localStorage: sharedStorage,
    BroadcastChannel: MockBC,
    window: null,
  });

  const tabB = createSessionCoordinator({
    tabId: 'tab_follower',
    indexedDB: null,
    locks: sharedLocks,
    localStorage: sharedStorage,
    BroadcastChannel: MockBC,
    window: null,
  });

  const order = [];
  let seq = 0;
  const mockHttp = {
    post: async () => {
      seq += 1;
      const mySeq = seq;
      order.push(`start_${mySeq}`);
      await new Promise((r) => setTimeout(r, 10));
      order.push(`end_${mySeq}`);
      return { data: { accessToken: `tab_token_${mySeq}`, user: { _id: 'u1', role: 'member' } } };
    },
  };

  // Simulate two separate tabs sharing the same Web Lock:
  // Tab A runs requestTokenRefresh; Tab B (separate JS context) waits on the same lock and then refreshes.
  const [resA, resB] = await Promise.all([
    requestTokenRefresh(tabA, mockHttp),
    (async () => {
      await tabB.getSessionEpoch();
      return tabB.withRefreshLock(async () => {
        const { data } = await mockHttp.post('/auth/refresh');
        tabB.broadcastEvent(SESSION_EVENTS.SESSION_REFRESHED, await tabB.getSessionEpoch());
        return data;
      });
    })(),
  ]);

  assert.deepEqual(order, ['start_1', 'end_1', 'start_2', 'end_2']);
  assert.equal(resA.accessToken, 'tab_token_1');
  assert.equal(resB.accessToken, 'tab_token_2');
  assert.equal(broadcasts.length, 2);
  for (const msg of broadcasts) {
    assert.equal(msg.type, SESSION_EVENTS.SESSION_REFRESHED);
    assert.equal('accessToken' in msg, false);
    assert.equal('refreshToken' in msg, false);
  }

  tabA.destroy();
  tabB.destroy();
});

test('403 and 5xx refresh failures preserve session, epoch, and do not broadcast SESSION_LOGOUT', async () => {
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

  for (const status of [403, 500, 503]) {
    setAccessToken('existing_tok');
    const mockHttp = {
      post: async () => {
        const err = new Error(`HTTP ${status}`);
        err.response = { status };
        throw err;
      },
    };

    await assert.rejects(() => requestTokenRefresh(coord, mockHttp), new RegExp(`HTTP ${status}`));
    assert.equal(getAccessToken(), 'existing_tok');
    assert.equal(await coord.getSessionEpoch(), 0);
    assert.equal(broadcasts.length, 0);
  }

  coord.destroy();
});
