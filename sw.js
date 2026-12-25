// Minimal service worker v3: only to make the page installable as an app.
// Network-first for everything; API/media requests are never cached.
self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Never intercept cross-origin requests (parse APIs, media proxies/CDNs).
  if (url.origin !== self.location.origin) return;
  // Network-first; fall back to cache only if the network fails.
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});
