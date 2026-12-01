// Service Worker Notification Click Handler for Daily Ledger PWA
// Imported into the Workbox Service Worker via workbox.importScripts

self.addEventListener('notificationclick', (event) => {
  const notification = event.notification;
  if (notification && typeof notification.close === 'function') {
    notification.close();
  }

  const data = (notification && notification.data) || {};
  const notificationId = data.notificationId ? String(data.notificationId) : '';
  const targetPath =
    data.url ||
    (notificationId
      ? `/notifications?id=${encodeURIComponent(notificationId)}`
      : '/notifications');
  const fullTargetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      // Find an existing open Daily Ledger window on this origin to avoid duplicate windows
      const sameOriginClients = clientList.filter((client) => {
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });

      if (sameOriginClients.length > 0) {
        const preferred =
          sameOriginClients.find((c) => c.focused || c.visibilityState === 'visible') ||
          sameOriginClients[0];

        if (preferred && 'focus' in preferred) {
          try {
            await preferred.focus();
          } catch {}
        }

        try {
          preferred.postMessage({
            type: 'DAILY_LEDGER_NOTIFICATION_CLICK',
            notificationId,
            url: targetPath,
            data,
          });
        } catch {
          if (preferred && 'navigate' in preferred) {
            await preferred.navigate(fullTargetUrl);
          }
        }
        return;
      }

      // App is completely closed: open a single window straight to the notification detail route
      if (self.clients.openWindow) {
        await self.clients.openWindow(fullTargetUrl);
      }
    })()
  );
});
