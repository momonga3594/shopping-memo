/*
 * 買い物メモ Service Worker: opens offline / on weak in-store signal.
 * - Page (navigation): network first with a 3 s timeout, then the cached copy.
 * - Same-origin files (hashed /assets/, icons, manifest): cache first.
 * - Other origins (Gemini, flyer proxy) are never touched.
 */
const CACHE = 'shopping-memo-v1';
const NAV_TIMEOUT_MS = 3000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(['./', './manifest.webmanifest', './icon-192.png']))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const scope = new URL(self.registration.scope);
  if (!url.pathname.startsWith(scope.pathname)) return;

  if (req.mode === 'navigate') {
    event.respondWith(networkFirstPage(req, scope));
    return;
  }
  event.respondWith(cacheFirst(req));
});

async function networkFirstPage(req, scope) {
  const cache = await caches.open(CACHE);
  const network = fetch(req).then(async (res) => {
    if (res.ok) {
      const copy = res.clone();
      // Store under the app root so any path opens offline, and drop old hashed assets.
      cache.put(scope.href, copy.clone());
      pruneOldAssets(cache, await copy.text());
    }
    return res;
  });
  const cached = await cache.match(scope.href);
  if (!cached) return network;
  const timeout = new Promise((resolve) => setTimeout(() => resolve(cached), NAV_TIMEOUT_MS));
  return Promise.race([network.catch(() => cached), timeout]);
}

async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && res.type === 'basic') cache.put(req, res.clone());
  return res;
}

/** Remove cached /assets/ files the current page no longer references. */
async function pruneOldAssets(cache, html) {
  try {
    for (const key of await cache.keys()) {
      const path = new URL(key.url).pathname;
      if (!path.includes('/assets/')) continue;
      const file = path.slice(path.lastIndexOf('/assets/') + 1);
      if (!html.includes(file)) await cache.delete(key);
    }
  } catch {
    /* best effort */
  }
}
