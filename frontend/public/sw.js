/*
  B0SS service worker: ONLY for incoming-call push notifications (B0SS calls
  you while no tab is open). No fetch handler and no caching, so it never
  serves stale pages.
*/
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  if (data.type !== 'call') return;
  event.waitUntil(
    self.registration.showNotification('B0SS is calling', {
      body: data.reason || 'Tap to answer',
      tag: `b0ss-call-${data.id}`,
      renotify: true,
      requireInteraction: true,
      icon: '/icon-192.png',
      badge: '/favicon-32.png',
      vibrate: [400, 200, 400, 200, 400],
      data: { url: '/?ring=' + encodeURIComponent(data.id || '') },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((tabs) => {
      const open = tabs.find((tab) => new URL(tab.url).origin === self.location.origin);
      if (open) return open.focus(); // the open tab shows the incoming-call screen itself
      return self.clients.openWindow(url);
    }),
  );
});
