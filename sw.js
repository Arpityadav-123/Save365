/* Save365 Service Worker — fixed, query-free static shell caching only.
 * - Scopes cleanup strictly to old `save365-shell-*` caches so sibling apps on
 *   shared GitHub Pages origins are never disturbed.
 * - Bypasses requests with query strings (e.g. OAuth `?code=...`), Authorization
 *   headers, cross-origin URLs, or `js/config.js`.
 * - Never persists arbitrary request URLs; only caches the fixed static shell.
 */
const CACHE_PREFIX = 'save365-shell-';
const CACHE_NAME = `${CACHE_PREFIX}v1`;
const SHELL_ASSETS = [
  './',
  './index.html',
  './css/styles.css',
  './js/config.example.js',
  './js/domain.js',
  './js/storage.js',
  './js/ui.js',
  './js/app.js',
  './manifest.webmanifest',
  './assets/icon.svg',
  './assets/icon-192.png',
  './assets/icon-512.png'
];

function getBaseUrl() {
  if (self.registration && self.registration.scope) {
    return self.registration.scope;
  }
  return new URL('./', self.location.href).href;
}

function buildShellPathMap() {
  const base = getBaseUrl();
  const map = new Map();
  for (const asset of SHELL_ASSETS) {
    const u = new URL(asset, base);
    map.set(u.pathname, asset === './' ? './index.html' : asset);
  }
  return map;
}

function hasAuthorizationHeader(request) {
  return Boolean(request.headers && typeof request.headers.has === 'function' && request.headers.has('authorization'));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  // Never intercept or cache requests carrying Authorization headers
  if (hasAuthorizationHeader(request)) return;

  const url = new URL(request.url);
  // Never cache cross-origin API calls (e.g. Supabase, NVIDIA, Gmail)
  if (url.origin !== self.location.origin) return;

  // Never cache requests with query strings (e.g. OAuth ?code=..., magic links, tokens)
  if (url.search) return;

  // Never cache local config.js
  if (url.pathname.endsWith('/js/config.js')) return;

  const shellMap = buildShellPathMap();
  const canonicalAsset = shellMap.get(url.pathname);

  // Network-first for HTML navigation, storing ONLY under the fixed query-free './index.html' key
  if (request.mode === 'navigate' || url.pathname.endsWith('.html')) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok && canonicalAsset === './index.html') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
          }
          return response;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // Only serve/cache assets inside the fixed static shell allowlist
  if (!canonicalAsset) return;

  event.respondWith(
    caches.match(canonicalAsset).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(canonicalAsset, copy));
        }
        return response;
      });
    })
  );
});
