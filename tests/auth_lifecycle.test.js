'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Storage = require('../js/storage.js');

const CFG = {
  SUPABASE_URL: 'https://demo.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_demo_public_key_12345'
};

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? '' : JSON.stringify(body))
  };
}

test('callback URL parsing computes expires_at, signals URL cleanup, and handles errors', () => {
  const mem = Storage.createMemoryStorage();
  const store = new Storage.SupabaseStore(CFG, { storage: mem, nowFn: () => 1_700_000_000_000 });

  const cb = store.consumeCallbackUrl('#access_token=tok1&refresh_token=ref1&expires_in=3600&token_type=bearer', '');
  assert.equal(cb.handled, true);
  assert.equal(cb.shouldCleanUrl, true);
  assert.equal(cb.ok, true);
  assert.equal(store.session.expires_at, 1_700_003_600);
  assert.equal(store.session.refresh_token, 'ref1');

  // Error / OAuth code in query string also triggers cleanup and clears session
  const errCb = store.consumeCallbackUrl('#error=access_denied&error_description=Link+expired', '');
  assert.equal(errCb.shouldCleanUrl, true);
  assert.equal(errCb.ok, false);
  assert.equal(store.session, null);
  assert.equal(mem.getItem(Storage.SESSION_STORAGE_KEY), null);

  const codeCb = store.consumeCallbackUrl('', '?code=oauth-code-123');
  assert.equal(codeCb.shouldCleanUrl, true);
  assert.equal(codeCb.ok, false);
});

test('reload with valid session preserves auth; reload with expired session rotates refresh token once', async () => {
  const mem = Storage.createMemoryStorage();
  let nowMs = 1_700_000_000_000;
  let refreshCalls = 0;

  // Initial store saves session
  const store1 = new Storage.SupabaseStore(CFG, { storage: mem, nowFn: () => nowMs });
  store1._saveSession({
    access_token: 'access-v1',
    refresh_token: 'refresh-v1',
    expires_in: 60,
    user: { id: 'u1', email: 'u1@example.com' }
  });

  // Reload BEFORE expiry: still valid without refresh
  const storeReloadValid = new Storage.SupabaseStore(CFG, {
    storage: mem,
    nowFn: () => nowMs + 10_000,
    fetchFn: async () => { throw new Error('Should not hit network'); }
  });
  const sValid = await storeReloadValid.getSession();
  assert.equal(sValid.authenticated, true);
  assert.equal(sValid.user.id, 'u1');

  // Advance clock past expiry & simulate reload + concurrent API calls -> single-flight rotation!
  nowMs += 120_000;
  const storeReloadExpired = new Storage.SupabaseStore(CFG, {
    storage: mem,
    nowFn: () => nowMs,
    fetchFn: async (url, init) => {
      if (url.includes('grant_type=refresh_token')) {
        refreshCalls += 1;
        const body = JSON.parse(init.body);
        assert.equal(body.refresh_token, 'refresh-v1');
        return makeJsonResponse(200, {
          access_token: 'access-v2',
          refresh_token: 'refresh-v2',
          expires_in: 3600,
          user: { id: 'u1', email: 'u1@example.com' }
        });
      }
      assert.equal(init.headers.Authorization, 'Bearer access-v2');
      return makeJsonResponse(200, []);
    }
  });

  const data = await storeReloadExpired.loadAll();
  assert.equal(refreshCalls, 1);
  assert.deepEqual(data.deposits, []);

  // Confirm rotated refresh token persisted for NEXT reload
  const storeAfterRotate = new Storage.SupabaseStore(CFG, { storage: mem, nowFn: () => nowMs });
  assert.equal(storeAfterRotate.session.access_token, 'access-v2');
  assert.equal(storeAfterRotate.session.refresh_token, 'refresh-v2');
});

test('server-side 401 triggers single refresh retry; rejected refresh clears session and calls onAuthExpired', async () => {
  const mem = Storage.createMemoryStorage();
  const nowMs = 1_700_000_000_000;
  let expiredNotified = 0;

  const store = new Storage.SupabaseStore(CFG, {
    storage: mem,
    nowFn: () => nowMs,
    onAuthExpired: () => { expiredNotified += 1; },
    fetchFn: async (url, init) => {
      if (url.includes('grant_type=refresh_token')) {
        return makeJsonResponse(400, { error_description: 'Invalid Refresh Token' });
      }
      if (init.headers.Authorization === 'Bearer revoked-token') {
        return makeJsonResponse(401, { message: 'JWT expired' });
      }
      return makeJsonResponse(200, []);
    }
  });
  store._saveSession({
    access_token: 'revoked-token',
    refresh_token: 'revoked-refresh',
    expires_in: 3600,
    user: { id: 'u1', email: 'u1@example.com' }
  });

  await assert.rejects(() => store.loadAll(), /Session expired/i);
  assert.equal(store.session, null);
  assert.equal(mem.getItem(Storage.SESSION_STORAGE_KEY), null);
  assert.equal(expiredNotified, 1);
});

test('signOut calls logout endpoint and clears persisted session even if network fails', async () => {
  const mem = Storage.createMemoryStorage();
  let logoutCalled = false;

  const store = new Storage.SupabaseStore(CFG, {
    storage: mem,
    nowFn: () => 1_700_000_000_000,
    fetchFn: async (url) => {
      if (url.endsWith('/auth/v1/logout')) {
        logoutCalled = true;
        throw new Error('Offline during logout');
      }
      return makeJsonResponse(200, {});
    }
  });
  store._saveSession({
    access_token: 'tok-logout',
    refresh_token: 'ref-logout',
    expires_in: 3600,
    user: { id: 'u1', email: 'u1@example.com' }
  });

  const res = await store.signOut();
  assert.equal(res.ok, true);
  assert.equal(logoutCalled, true);
  assert.equal(store.session, null);
  assert.equal(mem.getItem(Storage.SESSION_STORAGE_KEY), null);
});

test('corrupted session JSON in localStorage is wiped cleanly on load', async () => {
  const mem = Storage.createMemoryStorage();
  mem.setItem(Storage.SESSION_STORAGE_KEY, '{broken json');
  const store = new Storage.SupabaseStore(CFG, { storage: mem });
  assert.equal(store.session, null);
  assert.equal(mem.getItem(Storage.SESSION_STORAGE_KEY), null);
  const s = await store.getSession();
  assert.equal(s.authenticated, false);
});
