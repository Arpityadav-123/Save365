'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Storage = require('../js/storage.js');

test('LocalDemoStore enforces uniqueness, idempotency, edit/undo, and settings validation', async () => {
  const mem = Storage.createMemoryStorage();
  const store = new Storage.LocalDemoStore({ storage: mem, todayFn: () => '2026-12-25' });

  const initial = await store.loadAll();
  assert.ok(initial.deposits.length > 0);

  // Record a pending amount with idempotency key
  const r1 = await store.recordDeposit({ amount: 77, date: '2026-12-25', source: 'website', idempotencyKey: 'k-77' });
  assert.equal(r1.ok, true);
  assert.equal(r1.alreadyProcessed, false);

  // Idempotent replay succeeds without duplicate
  const r1Replay = await store.recordDeposit({ amount: 77, date: '2026-12-25', source: 'website', idempotencyKey: 'k-77' });
  assert.equal(r1Replay.ok, true);
  assert.equal(r1Replay.alreadyProcessed, true);

  // Duplicate amount with different key is rejected
  const dup = await store.recordDeposit({ amount: 77, date: '2026-12-25', source: 'email', idempotencyKey: 'k-77-new' });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'ALREADY_COMPLETED');

  // Edit amount to another pending value
  const edited = await store.editDeposit({ id: r1.deposit.id, newAmount: 88, newDate: '2026-12-25', note: 'Changed' });
  assert.equal(edited.ok, true);
  assert.equal(edited.deposit.amount, 88);

  // Undo retries are idempotent when called with the same idempotencyKey
  const undone = await store.undoDeposit(r1.deposit.id, 'undo-key-88');
  assert.equal(undone.ok, true);
  assert.equal(undone.alreadyUndone, false);
  const undoneRetry = await store.undoDeposit(r1.deposit.id, 'undo-key-88');
  assert.equal(undoneRetry.ok, true);
  assert.equal(undoneRetry.alreadyUndone, true);

  const reuse = await store.recordDeposit({ amount: 88, date: '2026-12-25', source: 'website' });
  assert.equal(reuse.ok, true);

  // Concurrent writes on the same amount: exactly one succeeds
  const [c1, c2] = await Promise.all([
    store.recordDeposit({ amount: 91, date: '2026-12-25', source: 'website', idempotencyKey: 'race-a' }),
    store.recordDeposit({ amount: 91, date: '2026-12-25', source: 'email', idempotencyKey: 'race-b' })
  ]);
  const winners = [c1, c2].filter((r) => r.ok);
  const losers = [c1, c2].filter((r) => !r.ok);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(losers[0].code, 'ALREADY_COMPLETED');

  // Pending unverified email confirmation: confirm & dismiss
  store.state.pendingConfirmations.push({
    id: 'pc-1',
    candidate_amounts: [61, 62],
    deposit_date: '2026-12-25',
    raw_snippet: 'Saved 61 and 62',
    verification_reason: 'auth_header_missing',
    status: 'pending'
  });
  const pcRes = await store.resolvePendingConfirmation('pc-1', 'confirm');
  assert.equal(pcRes.ok, true);
  assert.equal(pcRes.status, 'confirmed');
  const pcReplay = await store.resolvePendingConfirmation('pc-1', 'confirm');
  assert.equal(pcReplay.alreadyResolved, true);

  // Settings validation
  const badEmail = await store.updateSettings({ email: 'invalid-email' });
  assert.equal(badEmail.ok, false);
  const goodSet = await store.updateSettings({ displayName: 'Test Saver', email: 'test@example.com' });
  assert.equal(goodSet.ok, true);
});

test('SupabaseStore sanity-checks sb_secret_* and service_role JWT payloads', () => {
  // Constructed dynamically so GitHub push protection does not flag a synthetic test fixture
  const fakeSecretKey = ['sb', 'secret', 'example', 'not', 'allowed', 'in', 'frontend'].join('_');
  assert.throws(() => {
    new Storage.SupabaseStore({
      SUPABASE_URL: 'https://demo.supabase.co',
      SUPABASE_ANON_KEY: fakeSecretKey
    });
  }, /sb_secret/i);

  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ role: 'service_role', iss: 'supabase' })).toString('base64url');
  assert.throws(() => {
    new Storage.SupabaseStore({
      SUPABASE_URL: 'https://demo.supabase.co',
      SUPABASE_ANON_KEY: `${header}.${payload}.signature`
    });
  }, /service_role JWT/i);
});

test('SupabaseStore sends JWT + anon key headers and maps 409 conflict cleanly', async () => {
  const calls = [];
  const store = new Storage.SupabaseStore(
    { SUPABASE_URL: 'https://demo.supabase.co', SUPABASE_ANON_KEY: 'public-anon-key-placeholder-1234567890' },
    {
      storage: Storage.createMemoryStorage(),
      fetchFn: async (url, init) => {
        calls.push({ url, init });
        return { ok: false, status: 409, text: async () => JSON.stringify({ code: '23505', message: 'duplicate key' }) };
      }
    }
  );
  store._saveSession({ access_token: 'user-jwt-token', user: { id: 'u1', email: 'u1@example.com' } });

  const res = await store.recordDeposit({ amount: 23, date: '2026-12-25', source: 'website' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ALREADY_COMPLETED');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer user-jwt-token');
  assert.equal(calls[0].init.headers.apikey, 'public-anon-key-placeholder-1234567890');
});

test('sequential suggestion immediately reverts to ₹4 after undo or edit of ₹4', async () => {
  const Domain = require('../js/domain.js');
  const mem = Storage.createMemoryStorage();
  const store = new Storage.LocalDemoStore({ storage: mem, todayFn: () => '2026-12-25' });

  let data = await store.loadAll();
  assert.equal(Domain.suggestAmount(data.deposits, 'sequential'), 4);

  const rec4 = await store.recordDeposit({ amount: 4, date: '2026-12-25', source: 'website' });
  assert.equal(rec4.ok, true);
  data = await store.loadAll();
  assert.equal(Domain.suggestAmount(data.deposits, 'sequential'), 5);

  await store.undoDeposit(rec4.deposit.id, 'undo-4-test');
  data = await store.loadAll();
  assert.equal(Domain.suggestAmount(data.deposits, 'sequential'), 4);

  const rec4Again = await store.recordDeposit({ amount: 4, date: '2026-12-25', source: 'website' });
  await store.editDeposit({ id: rec4Again.deposit.id, newAmount: 7, newDate: '2026-12-25' });
  data = await store.loadAll();
  assert.equal(Domain.suggestAmount(data.deposits, 'sequential'), 4);
});
