/* Service worker: shows push alerts for new high-impact news. No offline caching. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { title: 'Asset Tracker', body: e.data?.text() || '' }; }
  e.waitUntil(self.registration.showNotification(data.title || 'Asset Tracker', {
    body: data.body || '',
    tag: data.tag || undefined,
    icon: 'icons/icon-192.png',
    badge: 'icons/icon-192.png',
    data: { url: data.url || './', link: data.link || null },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const { url, link } = e.notification.data || {};
  e.waitUntil((async () => {
    // A single story opens the article; a batch (or a test) opens the app at the News card.
    if (link) return self.clients.openWindow(link);
    const target = new URL(url || './', self.registration.scope).href;
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = wins.find((w) => w.url.startsWith(self.registration.scope));
    if (app) {
      await app.focus();
      app.postMessage({ type: 'open-news' });
      return null;
    }
    return self.clients.openWindow(target);
  })());
});

// The browser rotated the subscription: tell an open app to re-register it with the server.
self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((wins) => wins.forEach((w) => w.postMessage({ type: 'push-resync' }))));
});
