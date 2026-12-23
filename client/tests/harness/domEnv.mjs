/**
 * Test-only DOM environment + module hooks for rendering the real React
 * components under the built-in `node --test` runner.
 *
 * This module is imported FIRST by the DOM tests so that, before React/ReactDOM
 * or any production component is loaded:
 *   1. a real (in-memory) DOM is installed via `jsdom` and exposed through the
 *      browser globals the components read (`window`, `document`, `navigator`,
 *      `CustomEvent`, `MouseEvent`, …);
 *   2. `IS_REACT_ACT_ENVIRONMENT` is enabled so `React.act` works;
 *   3. Node module hooks are registered that
 *        - resolve the Vite-style extensionless relative imports used by the
 *          production sources (`.jsx` / `.js` / `index.*`), and
 *        - transpile `.jsx`/`.js` sources on the fly with `esbuild` (automatic
 *          JSX runtime), and
 *        - replace the thin side-effect boundaries (`context/AuthContext`,
 *          `context/ToastContext`, `services/syncService`,
 *          `services/recoveryService`) with controllable in-process doubles.
 *
 * No production source is modified: the hooks apply only inside the test
 * process, and the doubles are driven through `globalThis.__DL_DOM__`.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { registerHooks, createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const { transformSync } = require('esbuild');

// --- 1. jsdom globals (installed before react-dom is imported) --------------
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
const { window } = dom;

const define = (name, value) => {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
};

const globals = {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  HTMLIFrameElement: window.HTMLIFrameElement,
  Element: window.Element,
  Node: window.Node,
  NodeList: window.NodeList,
  DocumentFragment: window.DocumentFragment,
  Text: window.Text,
  Event: window.Event,
  CustomEvent: window.CustomEvent,
  MouseEvent: window.MouseEvent,
  KeyboardEvent: window.KeyboardEvent,
  MutationObserver: window.MutationObserver,
  DOMParser: window.DOMParser,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
};
for (const [name, value] of Object.entries(globals)) {
  if (value !== undefined) define(name, value);
}
define('IS_REACT_ACT_ENVIRONMENT', true);

// --- 2. controllable doubles the tests drive --------------------------------
globalThis.__DL_DOM__ = {
  useAuth: () => ({ user: null }),
  useToast: () => ({ success() {}, error() {}, info() {}, warning() {} }),
  useConfirm: () => ({ confirm: async () => true }),
  syncService: {
    getNeedsAttentionCount: async () => 0,
    retryNeedsAttention: async () => ({ reset: 0 }),
    flushSyncQueue: async () => ({ synced: 0 }),
    getUnresolvedConflicts: async () => [],
    restoreConflict: async () => ({ restored: false }),
    dismissConflict: async () => ({ dismissed: false }),
  },
  recoveryService: {
    listParkedWrites: async () => ({ items: [] }),
    resolveParkedWrite: async () => ({ resolved: false }),
  },
};

// --- 3. module hooks --------------------------------------------------------
const SRC_ROOT = fileURLToPath(new URL('../../src/', import.meta.url));

const DOUBLE_SOURCES = [
  [
    '/context/AuthContext.jsx',
    `export const useAuth = (...args) => globalThis.__DL_DOM__.useAuth(...args);
export const AuthProvider = ({ children }) => children;
export default null;`,
  ],
  [
    '/context/ToastContext.jsx',
    `export const useToast = (...args) => globalThis.__DL_DOM__.useToast(...args);
export const ToastProvider = ({ children }) => children;
export default null;`,
  ],
  [
    '/context/ConfirmContext.jsx',
    `export const useConfirm = (...args) => globalThis.__DL_DOM__.useConfirm(...args);
export const ConfirmProvider = ({ children }) => children;
export default null;`,
  ],
  [
    '/services/syncService.js',
    `export const getNeedsAttentionCount = (...a) => globalThis.__DL_DOM__.syncService.getNeedsAttentionCount(...a);
export const retryNeedsAttention = (...a) => globalThis.__DL_DOM__.syncService.retryNeedsAttention(...a);
export const flushSyncQueue = (...a) => globalThis.__DL_DOM__.syncService.flushSyncQueue(...a);
export const getUnresolvedConflicts = (...a) => globalThis.__DL_DOM__.syncService.getUnresolvedConflicts(...a);
export const restoreConflict = (...a) => globalThis.__DL_DOM__.syncService.restoreConflict(...a);
export const dismissConflict = (...a) => globalThis.__DL_DOM__.syncService.dismissConflict(...a);
export default {};`,
  ],
  [
    '/services/recoveryService.js',
    `export const listParkedWrites = (...a) => globalThis.__DL_DOM__.recoveryService.listParkedWrites(...a);
export const resolveParkedWrite = (...a) => globalThis.__DL_DOM__.recoveryService.resolveParkedWrite(...a);
export default {};`,
  ],
];

const transpile = (source, url) =>
  transformSync(source, {
    loader: 'jsx',
    jsx: 'automatic',
    format: 'esm',
    sourcefile: fileURLToPath(url),
    sourcemap: false,
    target: 'es2022',
  }).code;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-zA-Z0-9]+$/.test(specifier) && context.parentURL) {
      const base = new URL(specifier, context.parentURL).href;
      for (const suffix of ['.jsx', '.js', '/index.jsx', '/index.js']) {
        if (fs.existsSync(fileURLToPath(base + suffix))) {
          return { url: base + suffix, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const double = DOUBLE_SOURCES.find(([suffix]) => url.endsWith(suffix));
    if (double) {
      return { format: 'module', source: double[1], shortCircuit: true };
    }
    // Compare on the filesystem path (url is a `file://` URL; SRC_ROOT is a
    // native path), so the check works on Windows too.
    if (url.startsWith('file:') && (url.endsWith('.jsx') || url.endsWith('.js'))) {
      const filePath = fileURLToPath(url);
      if (filePath.startsWith(SRC_ROOT)) {
        const source = fs.readFileSync(filePath, 'utf8');
        return { format: 'module', source: transpile(source, url), shortCircuit: true };
      }
    }
    return nextLoad(url, context);
  },
});

export { window };
