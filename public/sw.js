// Service Worker der miniCode-Fernsteuerung: macht die Seite installierbar und startet sie auch ohne
// Netz (dann mit Hinweis „Relay nicht erreichbar“). /api und /auth gehen nie über den Cache.
'use strict';
const CACHE = 'minicode-v24';
const SHELL = ['/', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (ev) => {
  ev.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/') || url.pathname === '/health') return;

  // Seite: immer zuerst das Netz (neue Version sofort), ohne Netz die zuletzt geladene
  if (req.mode === 'navigate') {
    ev.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok && url.pathname === '/') (await caches.open(CACHE)).put('/', res.clone());
        return res;
      } catch (_) {
        return (await caches.match('/')) || Response.error();
      }
    })());
    return;
  }

  // CSS/JS tragen ?v=<Änderungszeit>, Icons ändern sich kaum: aus dem Cache, sonst laden und merken
  ev.respondWith((async () => {
    const hit = await caches.match(req);
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok) (await caches.open(CACHE)).put(req, res.clone());
    return res;
  })());
});

// Benachrichtigungen: miniCode wartet auf eine Antwort oder ist fertig (relay/Push.php)
self.addEventListener('push', (ev) => {
  let d = {};
  try { d = ev.data.json(); } catch (_) { /* ohne Inhalt: allgemeiner Text */ }
  ev.waitUntil(self.registration.showNotification(d.title || 'miniCode', {
    body: d.body || 'Es gibt etwas Neues.',
    icon: '/icon-192.png',
    tag: 'mc-' + (d.agent || 'test'),   // je Session eine Nachricht, die neue ersetzt die alte
    renotify: true,
    data: { agent: d.agent || '' },
  }));
});

self.addEventListener('notificationclick', (ev) => {
  ev.notification.close();
  const agent = (ev.notification.data || {}).agent || '';
  ev.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (open.length) {   // offene App nach vorne holen, nicht neu laden: ein Entwurf bliebe sonst nicht stehen
      const win = await open[0].focus();
      win.postMessage({ agent });
      return;
    }
    await self.clients.openWindow(agent ? '/#agent=' + agent : '/');
  })());
});
