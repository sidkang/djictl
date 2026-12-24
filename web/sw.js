// VERSION and ASSETS are injected at build time.
const scope = self.registration.scope;
const prefix = `djictl:${scope}:`;
const cacheName = prefix + VERSION;
// Cache the directory directly: Cloudflare redirects index.html, and Chrome
// rejects cached redirected responses on navigation.
const urls = new Map(ASSETS.map(([path, integrity]) => [
  path === './index.html' ? scope : new URL(path, scope).href, integrity,
]));

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    // SRI prevents activating a mixed release during a rolling deployment.
    await cache.addAll([...urls].map(([url, integrity]) => new Request(url, {
      cache: 'reload', integrity, mode: 'same-origin', redirect: 'error',
    })));
  })());
  // Do not skip waiting: live clients may have an active WebUSB session.
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(prefix) && key !== cacheName) await caches.delete(key);
    }
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || !request.url.startsWith(scope)) return;
  const url = new URL(request.url);
  url.search = '';
  if (request.mode === 'navigate' && url.href === scope + 'index.html') url.href = scope;
  const integrity = urls.get(url.href);
  if (!integrity) return;
  // Serve a consistent release to each controlled page, online or offline.
  event.respondWith((async () => {
    const cached = await (await caches.open(cacheName)).match(url.href);
    return cached ?? fetch(url.href, { integrity, mode: 'same-origin', redirect: 'error' });
  })());
});
