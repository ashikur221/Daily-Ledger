/**
 * Test-only runtime harness for the Dexie/IndexedDB layer.
 *
 * This module is imported FIRST by the runtime tests so that, before any
 * production module is loaded:
 *   1. a real-but-in-memory IndexedDB implementation is installed
 *      (`fake-indexeddb`), so `localDb`/`syncService` execute genuine IndexedDB
 *      operations instead of falling back to a hand-rolled mock;
 *   2. the handful of browser globals those modules touch (`window`,
 *      `CustomEvent`, `localStorage`) are provided;
 *   3. the network boundary (`services/api.js`) is swapped for a controllable
 *      in-memory double via a module load hook, so no test ever reaches a real
 *      HTTP service.
 *
 * No production source is modified: the load hook only applies inside the test
 * process, and only to the `services/api.js` module specifier.
 */
import 'fake-indexeddb/auto';
import { registerHooks } from 'node:module';

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    clear: () => map.clear(),
  };
}

// --- minimal browser-global shims (test-only) ------------------------------
if (typeof globalThis.CustomEvent === 'undefined') {
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, options = {}) {
      this.type = type;
      this.detail = options.detail;
    }
  };
}
if (typeof globalThis.window === 'undefined') {
  globalThis.window = {
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}
if (typeof globalThis.localStorage === 'undefined') {
  globalThis.localStorage = makeMemoryStorage();
}
if (typeof globalThis.sessionStorage === 'undefined') {
  globalThis.sessionStorage = makeMemoryStorage();
}
if (typeof globalThis.__DL_HTTP__ === 'undefined') {
  globalThis.__DL_HTTP__ = { handler: null };
}

// --- network boundary double for `services/api.js` -------------------------
const FAKE_API_SOURCE = `
const invoke = async (method, url, body, config) => {
  const h = globalThis.__DL_HTTP__ && globalThis.__DL_HTTP__.handler;
  if (!h) {
    throw new Error('DL test harness: no HTTP handler registered for ' + method + ' ' + url);
  }
  const data = await h({ method, url, body, config });
  return { data };
};
const instance = {
  get: (url, config) => invoke('get', url, undefined, config),
  post: (url, body, config) => invoke('post', url, body, config),
  put: (url, body, config) => invoke('put', url, body, config),
  delete: (url, config) => invoke('delete', url, undefined, config),
  interceptors: { request: { use() {} }, response: { use() {} } },
};
export const setAccessToken = () => {};
export const getAccessToken = () => null;
export const setOnTokenRefreshed = () => {};
export const requestTokenRefresh = async () => {
  throw new Error('DL test harness: network disabled');
};
const api = Object.assign(
  { create: () => instance, get: instance.get, post: instance.post },
  instance
);
export default api;
`;

registerHooks({
  // The production sources use extensionless relative imports (resolved by Vite,
  // which the browser/Node ESM loader does not do). Append `.js` for those
  // specifiers so the real modules can be loaded unmodified under `node --test`.
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-zA-Z0-9]+$/.test(specifier)) {
      return nextResolve(`${specifier}.js`, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('/services/api.js')) {
      return { format: 'module', source: FAKE_API_SOURCE, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

export function setHttpHandler(fn) {
  globalThis.__DL_HTTP__.handler = fn;
}

export function clearHttpHandler() {
  globalThis.__DL_HTTP__.handler = null;
}
