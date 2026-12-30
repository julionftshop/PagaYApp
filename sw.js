/**
- PagaYApp POS — Service Worker (v3.1.0)
 *
- Estrategias:
- - Cross-origin / POST (Google Apps Script): network-only (no interceptado / sin caché)
- - Navegación / index.html: network-first con fallback a caché offline
- - Assets estáticos del mismo origen (css, js, manifest, iconos): stale-while-revalidate
 *
- Al publicar una nueva versión en GitHub Pages, INCREMENTA CACHE_NAME.
 */

const CACHE_NAME = 'pagayapp-pos-v3.1.0';

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css',
  './js/utils.js',
  './js/state.js',
  './js/ui.js',
  './js/inventory.js',
  './js/pos.js',
  './js/clients.js',
  './js/closure.js',
  './js/sync.js',
  './js/app.js',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      // Precacheo tolerante: evita que un recurso opcional faltante rompa toda la instalación.
      await Promise.allSettled(
        PRECACHE_ASSETS.map(async (url) => {
          try {
            const req = new Request(url, { cache: 'reload' });
            const res = await fetch(req);
            if (res && res.ok) {
              await cache.put(url, res);
            }
          } catch (_) {
            // Recurso aún no creado o inaccesible temporalmente.
          }
        })
      );
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function isHtmlNavigation(request) {
  if (request.mode === 'navigate') return true;
  const accept = request.headers.get('accept') || '';
  if (accept.includes('text/html')) return true;
  const url = new URL(request.url);
  return url.pathname.endsWith('/index.html') || url.pathname.endsWith('/');
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      cache.put(request, response.clone());
    }
    return response;
  } catch (_) {
    const cached = await cache.match(request);
    if (cached) return cached;
    const fallbackIndex = await cache.match('./index.html');
    if (fallbackIndex) return fallbackIndex;
    const fallbackRoot = await cache.match('./');
    if (fallbackRoot) return fallbackRoot;
    return new Response('Sin conexión y sin copia en caché.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);

  const networkPromise = fetch(request)
    .then((response) => {
      if (response && response.ok) {
        cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => null);

  if (cached) {
    return cached;
  }

  const fresh = await networkPromise;
  if (fresh) return fresh;

  return new Response('', { status: 504, statusText: 'Offline' });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Network-only para cualquier método distinto a GET (ej. POST hacia Google Apps Script)
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Network-only para recursos de otro origen (incluye script.google.com y script.googleusercontent.com)
  if (url.origin !== self.location.origin) return;

  if (isHtmlNavigation(request)) {
    event.respondWith(networkFirst(request));
    return;
  }

  event.respondWith(staleWhileRevalidate(request));
});