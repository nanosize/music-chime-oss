/* config is provided by the production build. */
const shellPrefix = 'music-chime-oss-shell-' + config.base + ':';
const shellCache = shellPrefix + config.version;
const shellFiles = new Set(config.shell);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(shellCache);
    await cache.addAll(config.shell.map(path => new Request(path, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith(shellPrefix) && name !== shellCache) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

async function openHome(request, isSpeakerPage) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const online = await fetch(request, { signal: controller.signal, cache: 'reload' });
    if (online.status < 500 && !(isSpeakerPage && online.status === 404)) return online;
  } catch { /* use the installed page when the origin is unreachable */ }
  finally { clearTimeout(timeout); }
  const cache = await caches.open(shellCache);
  return (await cache.match(config.base)) ?? Response.error();
}

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    const isSpeakerPage = config.speakerPaths.includes(url.pathname);
    if (isSpeakerPage || url.pathname === config.base || url.pathname === config.base + 'index.html') event.respondWith(openHome(request, isSpeakerPage));
    return;
  }
  if (url.searchParams.has('offline-check') || url.searchParams.get('speaker-sync') === 'refresh') return;

  if (shellFiles.has(url.pathname)) {
    event.respondWith(caches.open(shellCache).then(async cache =>
      (await cache.match(url.pathname)) ?? fetch(request)));
  }
});
