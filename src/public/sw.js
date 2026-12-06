// Fit service worker: caches the app shell + static files only, so the icon opens instantly.
// Anything from api.php (health data, plan, logs, sessions) is NEVER cached: every .php request goes straight to the network.
const CACHE = 'fit-shell-v2';
const BASE = '/fit/';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('fit-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || !url.pathname.startsWith(BASE)) return;
  if (url.pathname.endsWith('.php')) return; // api: network only, untouched

  if (req.mode === 'navigate') {
    // The shell is an empty frame (no data in it), so keeping the last good copy for offline opens is safe.
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const res = await fetch(req);
        if (res.ok && !url.search && res.headers.get('content-type')?.includes('text/html')) cache.put(BASE, res.clone());
        return res;
      } catch {
        return (await cache.match(BASE)) || new Response('Offline. Reconnect and try again.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
    })());
    return;
  }

  if (/\.(js|css|png|webmanifest)$/.test(url.pathname)) {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req);
      const refresh = fetch(req).then(async (res) => {
        if (res.ok) {
          for (const k of await cache.keys()) {
            const ku = new URL(k.url);
            if (ku.pathname === url.pathname && ku.search !== url.search) await cache.delete(k);
          }
          await cache.put(req, res.clone());
        }
        return res;
      });
      if (hit) { e.waitUntil(refresh.catch(() => {})); return hit; }
      return refresh;
    })());
  }
});
