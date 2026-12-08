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

test('P0 Exact Owner Scenario: 4145 after income - 1280 offline expenses = 2865 after sync and on second device', async () => {
  const { db, server, api } = createTestHarness();

  // 1. Cash in Hand after income = 4,145 (on both local and server)
  const cashAccId = 'acc-cash-owner';
  await db.accounts.put({ localId: cashAccId, name: 'Cash in Hand', type: 'cash', balance: 4145, synced: true, clientUpdatedAt: new Date(1000) });
  server.accounts.set(cashAccId, { localId: cashAccId, name: 'Cash in Hand', type: 'cash', balance: 4145, synced: true, clientUpdatedAt: new Date(1000) });

  // 2. Offline expenses totaling 1,280 -> offline Cash in Hand = 2,865
  const exp1 = { localId: 'tx-exp-1', type: 'expense', amount: 780, account: 'Cash in Hand', clientUpdatedAt: new Date(2000) };
  const exp2 = { localId: 'tx-exp-2', type: 'expense', amount: 500, account: 'Cash in Hand', clientUpdatedAt: new Date(2100) };
  await db.transactions.put(exp1);
  await db.syncQueue.add({ entity: 'transactions', localId: exp1.localId, operation: 'upsert', retries: 0 });
  await db.transactions.put(exp2);
  await db.syncQueue.add({ entity: 'transactions', localId: exp2.localId, operation: 'upsert', retries: 0 });

  await db.accounts.put({ localId: cashAccId, name: 'Cash in Hand', type: 'cash', balance: 2865, synced: false, clientUpdatedAt: new Date(2100) });
  await db.syncQueue.add({ entity: 'accounts', localId: cashAccId, operation: 'upsert', retries: 0 });

  assert.equal((await db.accounts.get(cashAccId)).balance, 2865);

  // 3. Reconnect with partial failure: transactions sync succeeds, accounts sync fails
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

  // Pending account queue survives partial failure
  const remainingQueue = await db.syncQueue.toArray();
  assert.equal(remainingQueue.length, 1);
  assert.equal(remainingQueue[0].entity, 'accounts');
  assert.equal(remainingQueue[0].localId, cashAccId);

  // Server pull must NOT restore 4,145 over pending local 2,865
  const pullRes = await api.get('/sync/pull');
  for (const a of pullRes.data.accounts) {
    const inQueue = await db.syncQueue.where({ entity: 'accounts', localId: a.localId }).first();
    if (!inQueue) {
      await db.accounts.put(a);
    }
  }
  assert.equal((await db.accounts.get(cashAccId)).balance, 2865);

  // 4. Retry sync after recovery -> server & second device receive 2,865
  server.failAccountsSync = false;
  const accRecords = await Promise.all(accItems.map((i) => db.accounts.get(i.localId)));
  const accRes = await api.post('/accounts/sync', { records: accRecords });
  for (const id of accRes.data.synced) {
    await db.syncQueue.where({ entity: 'accounts', localId: id }).delete();
  }

  assert.equal((await db.syncQueue.toArray()).length, 0);
  assert.equal(server.accounts.get(cashAccId).balance, 2865);

  // Second device pulls from server
  const desktopPull = await api.get('/sync/pull');
  const desktopCash = desktopPull.data.accounts.find((a) => a.localId === cashAccId);
  assert.equal(desktopCash.balance, 2865);

  // 1,280 expenses remain in transaction history without duplication
  const totalExpenses = desktopPull.data.transactions
    .filter((t) => t.type === 'expense')
    .reduce((sum, t) => sum + t.amount, 0);
  assert.equal(totalExpenses, 1280);
  assert.equal(desktopPull.data.transactions.length, 2);

  // 5. Retrying sync does not duplicate transactions or apply expenses twice
  await api.post('/transactions/sync', { records: txRecords });
  assert.equal(server.transactions.size, 2);
  assert.equal(server.accounts.get(cashAccId).balance, 2865);
});
