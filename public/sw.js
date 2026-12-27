'use strict';
/* Service Worker: بيستقبل إشعارات الموبايل ويوريها حتى لو الصفحة مقفولة. */

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { title: 'بلاغ جديد' }; }
  const title = data.title || 'بلاغ جديد';
  const body = data.body || '';
  const url = data.url || '/';
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    clients.forEach((client) => client.postMessage({ type: 'fa-push', payload: data }));
    await self.registration.showNotification(title, {
      body,
      tag: data.tag || 'fault-app',
      renotify: true,
      requireInteraction: true,
      vibrate: [400, 150, 400, 150, 700],
      lang: 'ar',
      dir: 'rtl',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { url },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('focus' in client) {
        try { await client.focus(); } catch (e) { /* ignore */ }
        if ('navigate' in client) { try { await client.navigate(url); } catch (e) { /* ignore */ } }
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(url);
  })());
});
