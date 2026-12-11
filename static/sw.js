// Service Worker for Triathlon App PWA (Cache-First for versioned static assets, Network-First for API/HTML)
const CACHE_NAME = 'tricoach-v26';

self.addEventListener('install', (e) => {
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) return caches.delete(key);
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);

  // Versioned immutable static assets & Chart.js CDN -> Cache-First (~5ms instant load!)
  const isImmutableStatic =
    (url.pathname.startsWith('/static/') && url.searchParams.has('v')) ||
    url.pathname.startsWith('/static/icons/') ||
    url.hostname === 'cdn.jsdelivr.net';

  if (isImmutableStatic) {
    e.respondWith(
      caches.match(e.request).then((cached) => {
        if (cached) return cached;
        return fetch(e.request).then((networkRes) => {
          if (networkRes && networkRes.status === 200) {
            const clone = networkRes.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(e.request, clone));
          }
          return networkRes;
        });
      })
    );
    return;
  }

  // API & HTML -> Network-First with offline fallback
  e.respondWith(
    fetch(e.request)
      .then((networkRes) => {
        if (networkRes && networkRes.status === 200 && !url.pathname.startsWith('/api/')) {
          const resClone = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(e.request, resClone));
        }
        return networkRes;
      })
      .catch(() => caches.match(e.request))
  );
});
