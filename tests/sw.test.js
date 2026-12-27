'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadServiceWorkerHarness(initialCacheNames) {
  const listeners = {};
  const deletedCaches = [];
  const putCalls = [];
  const cacheStore = new Map();
  for (const name of initialCacheNames || []) {
    cacheStore.set(name, new Map());
  }

  const cachesApi = {
    async keys() {
      return Array.from(cacheStore.keys());
    },
    async delete(key) {
      deletedCaches.push(key);
      return cacheStore.delete(key);
    },
    async open(name) {
      if (!cacheStore.has(name)) cacheStore.set(name, new Map());
      const bucket = cacheStore.get(name);
      return {
        async addAll(items) {
          for (const item of items) bucket.set(item, { ok: true, url: item });
        },
        async put(key, value) {
          putCalls.push({ cacheName: name, key, value });
          bucket.set(typeof key === 'string' ? key : key.url, value);
        }
      };
    },
    async match(key) {
      const k = typeof key === 'string' ? key : key.url;
      for (const bucket of cacheStore.values()) {
        if (bucket.has(k)) return bucket.get(k);
      }
      return undefined;
    }
  };

  const fetchCalls = [];
  const selfObj = {
    location: { origin: 'https://user.github.io', href: 'https://user.github.io/save365/sw.js' },
    registration: { scope: 'https://user.github.io/save365/' },
    skipWaiting() {},
    clients: { claim() {} },
    addEventListener(type, fn) {
      listeners[type] = fn;
    }
  };

  const code = fs.readFileSync(path.resolve(__dirname, '../sw.js'), 'utf8');
  vm.runInNewContext(code, {
    self: selfObj,
    caches: cachesApi,
    URL,
    Response: function (body, init) {
      this.body = body;
      this.status = (init && init.status) || 200;
      this.ok = this.status >= 200 && this.status < 300;
      this.clone = () => Object.assign({}, this);
    },
    fetch: async (req) => {
      fetchCalls.push(req.url || String(req));
      return {
        ok: true,
        status: 200,
        url: req.url,
        clone() { return { ok: true, status: 200, url: req.url }; }
      };
    }
  }, { filename: 'sw.js' });

  function makeHeaders(map) {
    const lower = new Map();
    for (const [k, v] of Object.entries(map || {})) {
      lower.set(k.toLowerCase(), v);
    }
    return {
      has: (k) => lower.has(String(k).toLowerCase()),
      get: (k) => lower.get(String(k).toLowerCase()) || null
    };
  }

  async function dispatchFetch({ url, method = 'GET', mode = 'cors', headers = {} }) {
    let handled = false;
    let responsePromise = null;
    listeners.fetch({
      request: { url, method, mode, headers: makeHeaders(headers) },
      respondWith(p) {
        handled = true;
        responsePromise = Promise.resolve(p);
      }
    });
    const response = responsePromise ? await responsePromise : null;
    // Allow microtasks inside cache.put(...).then(...) to flush
    await new Promise((r) => setImmediate(r));
    return { handled, response };
  }

  async function dispatchActivate() {
    let waitPromise = null;
    listeners.activate({
      waitUntil(p) {
        waitPromise = Promise.resolve(p);
      }
    });
    await waitPromise;
  }

  return { dispatchActivate, dispatchFetch, deletedCaches, putCalls, cacheStore, fetchCalls };
}

test('sw.js activate deletes ONLY old save365-shell-* caches and preserves sibling GitHub Pages caches', async () => {
  const sw = loadServiceWorkerHarness([
    'save365-shell-v0',
    'save365-shell-v1',
    'other-app-cache-v3',
    'portfolio-static-v1'
  ]);
  await sw.dispatchActivate();

  assert.deepEqual(sw.deletedCaches, ['save365-shell-v0']);
  assert.equal(sw.cacheStore.has('save365-shell-v0'), false);
  assert.equal(sw.cacheStore.has('save365-shell-v1'), true);
  assert.equal(sw.cacheStore.has('other-app-cache-v3'), true);
  assert.equal(sw.cacheStore.has('portfolio-static-v1'), true);
});

test('sw.js bypasses caching for query strings (OAuth codes), Authorization headers, config.js, and non-shell paths', async () => {
  const sw = loadServiceWorkerHarness(['save365-shell-v1']);

  const oauthNav = await sw.dispatchFetch({
    url: 'https://user.github.io/save365/index.html?code=oauth-secret-123&state=xyz',
    mode: 'navigate'
  });
  assert.equal(oauthNav.handled, false);

  const authHeaderReq = await sw.dispatchFetch({
    url: 'https://user.github.io/save365/index.html',
    mode: 'navigate',
    headers: { Authorization: 'Bearer secret-jwt-token' }
  });
  assert.equal(authHeaderReq.handled, false);

  const configReq = await sw.dispatchFetch({
    url: 'https://user.github.io/save365/js/config.js'
  });
  assert.equal(configReq.handled, false);

  const queryAsset = await sw.dispatchFetch({
    url: 'https://user.github.io/save365/css/styles.css?token=abc'
  });
  assert.equal(queryAsset.handled, false);

  const arbitraryPage = await sw.dispatchFetch({
    url: 'https://user.github.io/save365/unexpected.html',
    mode: 'navigate'
  });
  assert.equal(arbitraryPage.handled, true);

  const nonShellAsset = await sw.dispatchFetch({
    url: 'https://user.github.io/save365/api/private.json'
  });
  assert.equal(nonShellAsset.handled, false);

  assert.equal(sw.putCalls.length, 0);
});

test('sw.js caches query-free shell navigation and static assets strictly under fixed canonical keys', async () => {
  const sw = loadServiceWorkerHarness(['save365-shell-v1']);

  const navRes = await sw.dispatchFetch({
    url: 'https://user.github.io/save365/index.html',
    mode: 'navigate'
  });
  assert.equal(navRes.handled, true);

  const rootNavRes = await sw.dispatchFetch({
    url: 'https://user.github.io/save365/',
    mode: 'navigate'
  });
  assert.equal(rootNavRes.handled, true);

  const cssRes = await sw.dispatchFetch({
    url: 'https://user.github.io/save365/css/styles.css'
  });
  assert.equal(cssRes.handled, true);

  assert.deepEqual(
    sw.putCalls.map((c) => c.key),
    ['./index.html', './index.html', './css/styles.css']
  );
  // Second fetch for css serves from cache without hitting fetch again
  const fetchesBefore = sw.fetchCalls.length;
  const cssCached = await sw.dispatchFetch({
    url: 'https://user.github.io/save365/css/styles.css'
  });
  assert.equal(cssCached.handled, true);
  assert.equal(sw.fetchCalls.length, fetchesBefore);
});
