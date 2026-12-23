import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import './index.css';
import App from './App.jsx';
import { markStartup } from './utils/startupPerf';

markStartup('dl:js_start');

if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.ready
    .then(() => markStartup('dl:sw_ready'))
    .catch(() => {});
}

// Register PWA service worker for offline support
// onNeedRefresh: dispatch a custom event so the app shell can show a
// user-initiated "Update available" banner instead of force-reloading.
// A forced reload mid-entry would discard unsaved financial data.
registerSW({
  immediate: true,
  onRegisteredSW(swUrl, r) {
    if (r) {
      // Check for updates every 15 minutes
      setInterval(() => {
        r.update();
      }, 15 * 60 * 1000);
    }
  },
  onNeedRefresh() {
    window.dispatchEvent(new CustomEvent('daily_ledger:pwa_update_available'));
  },
});

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
