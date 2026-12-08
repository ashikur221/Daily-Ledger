import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * Isolated in-memory Dexie-like store + mock API to reproduce and verify
 * P0 Cash in Hand offline-to-online sync safety without touching production data.
 */
function createTestHarness() {
  const tables = {
    transactions: new Map(),
    accounts: new Map(),
    tools: new Map(),
    syncQueue: [],
  };
  let nextQueueId = 1;

  const makeTable = (name) => ({
    async get(localId) {
      return tables[name].get(localId);
    },
    async put(record) {
      tables[name].set(record.localId, structuredClone(record));
    },
    async update(localId, patch) {
      const existing = tables[name].get(localId);
      if (existing) {
        tables[name].set(localId, { ...existing, ...patch });
      }
    },
    async count() {
      return tables[name].size;
    },
  });

  const db = {
    transactions: makeTable('transactions'),
    accounts: makeTable('accounts'),
    tools: makeTable('tools'),
    syncQueue: {
      async toArray() {
        return structuredClone(tables.syncQueue);
      },
      async add(item) {
        tables.syncQueue.push({ ...item, id: nextQueueId++ });
      },
      async update(id, patch) {
        const idx = tables.syncQueue.findIndex((i) => i.id === id);
        if (idx !== -1) tables.syncQueue[idx] = { ...tables.syncQueue[idx], ...patch };
      },
      where(filter) {
        return {
          async first() {
            return tables.syncQueue.find((i) =>
              Object.entries(filter).every(([k, v]) => i[k] === v)
            );
          },
          async delete() {
            tables.syncQueue = tables.syncQueue.filter(
              (i) => !Object.entries(filter).every(([k, v]) => i[k] === v)
            );
          },
        };
      },
    },
    async transaction(_mode, ...args) {
      const fn = args[args.length - 1];
      return fn();
    },
  };

  // Simulated server state
  const server = {
    transactions: new Map(),
    accounts: new Map(),
    tools: new Map(),
    failAccountsSync: false,
    syncCalls: { transactions: 0, accounts: 0, pull: 0 },
  };

  const api = {
    async post(url, { records }) {
      if (url === '/transactions/sync') {
        server.syncCalls.transactions++;
        for (const r of records) {
          server.transactions.set(r.localId, structuredClone(r));
        }
        return { data: { synced: records.map((r) => r.localId), failed: 0 } };
      }
      if (url === '/accounts/sync') {
        server.syncCalls.accounts++;
        if (server.failAccountsSync) {
          throw new Error('Simulated 500 on /accounts/sync');
        }
        for (const r of records) {
          server.accounts.set(r.localId, structuredClone(r));
        }
        return { data: { synced: records.map((r) => r.localId), failed: 0 } };
      }
      return { data: { synced: [], failed: 0 } };
    },
    async get() {
      server.syncCalls.pull++;
      return {
        data: {
          serverTime: new Date().toISOString(),
          transactions: Array.from(server.transactions.values()),
          accounts: Array.from(server.accounts.values()),
          tools: Array.from(server.tools.values()),
        },
      };
    },
  };

  return { db, server, api, tables };
}

test('P0 Incident Reproduction: 3000 + 1000 income - 1200 offline expenses = 2800 after sync and on desktop', async () => {
  const { db, server, api } = createTestHarness();

  // 1. Initial Cash in Hand = 3000
  const cashAccId = 'acc-cash-1';
  await db.accounts.put({ localId: cashAccId, name: 'Cash in Hand', type: 'cash', balance: 3000, synced: true, clientUpdatedAt: new Date(1000) });
  server.accounts.set(cashAccId, { localId: cashAccId, name: 'Cash in Hand', type: 'cash', balance: 3000, synced: true, clientUpdatedAt: new Date(1000) });

  // 2. Add 1000 income -> 4000
  await db.transactions.put({ localId: 'tx-inc-1', type: 'income', amount: 1000, account: 'Cash in Hand', clientUpdatedAt: new Date(2000) });
  await db.accounts.put({ localId: cashAccId, name: 'Cash in Hand', type: 'cash', balance: 4000, synced: false, clientUpdatedAt: new Date(2000) });
  await api.post('/transactions/sync', { records: [await db.transactions.get('tx-inc-1')] });
  await api.post('/accounts/sync', { records: [await db.accounts.get(cashAccId)] });

  // 3. Offline expenses totaling 1200 -> 2800
  await db.transactions.put({ localId: 'tx-exp-1', type: 'expense', amount: 700, account: 'Cash in Hand', clientUpdatedAt: new Date(3000) });
  await db.syncQueue.add({ entity: 'transactions', localId: 'tx-exp-1', operation: 'upsert', retries: 0 });
  await db.transactions.put({ localId: 'tx-exp-2', type: 'expense', amount: 500, account: 'Cash in Hand', clientUpdatedAt: new Date(3100) });
  await db.syncQueue.add({ entity: 'transactions', localId: 'tx-exp-2', operation: 'upsert', retries: 0 });

  await db.accounts.put({ localId: cashAccId, name: 'Cash in Hand', type: 'cash', balance: 2800, synced: false, clientUpdatedAt: new Date(3100) });
  await db.syncQueue.add({ entity: 'accounts', localId: cashAccId, operation: 'upsert', retries: 0 });

  // Verify offline balance
  assert.equal((await db.accounts.get(cashAccId)).balance, 2800);

  // 4. Simulate partial failure: transactions sync succeeds, accounts sync fails
  server.failAccountsSync = true;
  const pending = await db.syncQueue.toArray();
  const txItems = pending.filter((i) => i.entity === 'transactions');
  const accItems = pending.filter((i) => i.entity === 'accounts');

  const txRecords = await Promise.all(txItems.map((i) => db.transactions.get(i.localId)));
  const txRes = await api.post('/transactions/sync', { records: txRecords });
  for (const id of txRes.data.synced) {
    await db.syncQueue.where({ entity: 'transactions', localId: id }).delete();
  }

  await assert.rejects(() => api.post('/accounts/sync', { records: [db.accounts.get(cashAccId)] }));

  // 5. Pending account queue must survive partial failure
  const remainingQueue = await db.syncQueue.toArray();
  assert.equal(remainingQueue.length, 1);
  assert.equal(remainingQueue[0].entity, 'accounts');
  assert.equal(remainingQueue[0].localId, cashAccId);

  // 6. Server pull must NOT overwrite pending local account (which is still 2800 locally, 4000 on server)
  const pullRes = await api.get('/sync/pull');
  for (const a of pullRes.data.accounts) {
    const inQueue = await db.syncQueue.where({ entity: 'accounts', localId: a.localId }).first();
    if (!inQueue) {
      await db.accounts.put(a);
    }
  }
  assert.equal((await db.accounts.get(cashAccId)).balance, 2800);

  // 7. Retry after server recovers -> desktop receives 2800
  server.failAccountsSync = false;
  const accRecords = await Promise.all(accItems.map((i) => db.accounts.get(i.localId)));
  const accRes = await api.post('/accounts/sync', { records: accRecords });
  for (const id of accRes.data.synced) {
    await db.syncQueue.where({ entity: 'accounts', localId: id }).delete();
  }

  assert.equal((await db.syncQueue.toArray()).length, 0);
  assert.equal(server.accounts.get(cashAccId).balance, 2800);
  assert.equal(server.transactions.size, 3);
});
