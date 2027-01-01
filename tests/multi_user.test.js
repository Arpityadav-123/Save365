'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Storage = require('../js/storage.js');
const Config = require('../apps-script/Config.gs');
const Parser = require('../apps-script/EmailParser.gs');
const Nvidia = require('../apps-script/NvidiaClient.gs');
const EmailSvc = require('../apps-script/EmailService.gs');
const Core = require('../apps-script/Code.gs');

const ALIGNED_HEADER =
  'mx.google.com; dkim=pass header.d=example.com; spf=pass smtp.mailfrom=a@example.com; dmarc=pass header.from=example.com';

test('SupabaseStore signUpWithPassword and sendMagicLink respect ALLOW_SELF_SIGNUP', async () => {
  const calls = [];
  const baseCfg = {
    SUPABASE_URL: 'https://demo.supabase.co',
    SUPABASE_ANON_KEY: 'sb_publishable_demo_public_key_12345'
  };

  // Invite-only mode (default)
  const inviteStore = new Storage.SupabaseStore(baseCfg, {
    storage: Storage.createMemoryStorage(),
    fetchFn: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, text: async () => JSON.stringify({}) };
    }
  });
  const blocked = await inviteStore.signUpWithPassword('new@example.com', 'strongpass123', 'New User');
  assert.equal(blocked.ok, false);
  await inviteStore.sendMagicLink('existing@example.com', 'https://example.github.io/save365/');
  assert.equal(calls[0].body.create_user, false);

  // Self-signup ON: requires >= 8 char password & valid email
  const openStore = new Storage.SupabaseStore(Object.assign({}, baseCfg, { ALLOW_SELF_SIGNUP: true }), {
    storage: Storage.createMemoryStorage(),
    fetchFn: async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.includes('/auth/v1/signup')) {
        if (body.email === 'autoconfirm@example.com') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              access_token: 'tok-new',
              refresh_token: 'ref-new',
              expires_in: 3600,
              user: { id: 'u-new', email: body.email }
            })
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ user: { id: 'u-confirm', email: body.email } })
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({}) };
    }
  });
  assert.equal((await openStore.signUpWithPassword('bad-email', 'strongpass123', 'X')).ok, false);
  assert.equal((await openStore.signUpWithPassword('ok@example.com', 'short', 'X')).ok, false);

  const confirmNeeded = await openStore.signUpWithPassword('confirm@example.com', 'strongpass123', 'Riya');
  assert.equal(confirmNeeded.ok, true);
  assert.equal(confirmNeeded.requiresEmailConfirm, true);
  assert.equal(openStore.session, null);

  const autoConfirmed = await openStore.signUpWithPassword('autoconfirm@example.com', 'strongpass123', 'Riya');
  assert.equal(autoConfirmed.ok, true);
  assert.equal(autoConfirmed.requiresEmailConfirm, false);
  assert.equal(autoConfirmed.user.id, 'u-new');
  assert.equal(openStore.session.access_token, 'tok-new');
});

test('Config.resolveAuthorizedUsers parses JSON allowlist and drops duplicate colliding emails', () => {
  const deduped = Config.deduplicateUsersByEmail([
    { userId: 'u1', email: 'shared@example.com', displayName: 'One' },
    { userId: 'u2', email: 'SHARED@example.com', displayName: 'Two' },
    { userId: 'u3', email: 'unique@example.com', displayName: 'Three' }
  ]);
  assert.deepEqual(deduped, [{ userId: 'u3', email: 'unique@example.com', displayName: 'Three' }]);

  const fromJson = Config.resolveAuthorizedUsers({
    authorizedUsersJson: JSON.stringify([
      { userId: 'u-a', email: 'a@example.com', displayName: 'Arpit' },
      { userId: 'u-b', email: 'b@example.com', displayName: 'Riya' }
    ])
  }, null);
  assert.equal(fromJson.length, 2);

  const fromProfiles = Config.resolveAuthorizedUsers({ multiUserMode: true }, {
    listProfiles: () => [
      { user_id: 'u-a', email: 'a@example.com', display_name: 'Arpit' },
      { user_id: 'u-b', email: 'b@example.com', display_name: 'Riya' }
    ]
  });
  assert.equal(fromProfiles.length, 2);
});

test('Multi-user Core routes replies per user, blocks cross-user thread mismatch, and keeps provenance locked', () => {
  const state = {
    profiles: {
      'u-a': { user_id: 'u-a', display_name: 'Arpit', email: 'a@example.com', preferred_mode: 'sequential', remind_daily_morning: true },
      'u-b': { user_id: 'u-b', display_name: 'Riya', email: 'b@example.com', preferred_mode: 'sequential', remind_daily_morning: true }
    },
    deposits: [
      { user_id: 'u-a', amount: 1, deposit_date: '2026-12-31', source: 'website' },
      { user_id: 'u-b', amount: 10, deposit_date: '2026-12-31', source: 'website' }
    ],
    threads: [
      { user_id: 'u-a', gmail_thread_id: 'thread-a', rfc_message_id: '<a@save365>', suggested_amount: 2 },
      { user_id: 'u-b', gmail_thread_id: 'thread-b', rfc_message_id: '<b@save365>', suggested_amount: 1 }
    ],
    processed: [],
    pending: [],
    notifications: [],
    sent: []
  };

  const db = {
    getProfileAndDeposits: (uid) => ({ profile: state.profiles[uid], deposits: state.deposits.filter((d) => d.user_id === uid) }),
    getReminderThread: (uid, tid) => state.threads.find((t) => t.user_id === uid && t.gmail_thread_id === tid) || null,
    getReminderThreadOwner: (tid) => state.threads.find((t) => t.gmail_thread_id === tid) || null,
    saveReminderThread: (r) => state.threads.push(r),
    isEmailProcessed: (uid, mid) => state.processed.some((p) => p.user_id === uid && p.gmail_message_id === mid),
    recordProcessedEmail: (r) => state.processed.push(r),
    createPendingEmailConfirmation: (r) => state.pending.push(r),
    claimNotificationSlot: (uid, type, key) => {
      if (state.notifications.some((n) => n.user_id === uid && n.type === type && n.key === key)) return false;
      state.notifications.push({ user_id: uid, type, key, status: 'claimed' });
      return true;
    },
    markNotificationStatus: (uid, type, key, status) => {
      const n = state.notifications.find((x) => x.user_id === uid && x.type === type && x.key === key);
      if (n) n.status = status;
    },
    logActivity: () => {},
    processEmailReplyTx: () => { throw new Error('Must never auto-record!'); }
  };

  const deps = {
    cfg: { automationEnabled: true, displayName: 'Fallback', webAppUrl: '', nvidiaApiKey: '', nvidiaModel: '' },
    authorizedUsers: [
      { userId: 'u-a', email: 'a@example.com', displayName: 'Arpit' },
      { userId: 'u-b', email: 'b@example.com', displayName: 'Riya' }
    ],
    db,
    parser: Parser,
    nvidia: Nvidia,
    emailSvc: EmailSvc,
    todayISO: '2027-01-01',
    sha256HexFn: (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex'),
    sendReplyFn: () => { throw new Error('No balance email reply allowed'); },
    sendNewEmailFn: (to, subject, body) => {
      if (to === 'a@example.com') throw new Error('Simulated transient send failure for A');
      state.sent.push({ to, subject, body });
      return { threadId: 't-new-' + state.sent.length, messageId: 'm-new', rfcMessageId: '<new@save365>' };
    }
  };

  // User A reply queues strictly for u-a
  const rA = Core.processIncomingMessage({
    gmailMessageId: 'msg-a1', gmailThreadId: 'thread-a', inReplyToHeader: '<a@save365>',
    fromHeader: 'a@example.com', authResultsHeader: ALIGNED_HEADER, plainBody: 'Saved 23 today'
  }, deps);
  assert.equal(rA.status, 'pending_web_confirm');
  assert.equal(state.pending[0].user_id, 'u-a');

  // User B reply on User A's thread MUST be hard-rejected!
  const cross = Core.processIncomingMessage({
    gmailMessageId: 'msg-cross', gmailThreadId: 'thread-a', inReplyToHeader: '<a@save365>',
    fromHeader: 'b@example.com', authResultsHeader: ALIGNED_HEADER, plainBody: 'Saved 45 today'
  }, deps);
  assert.equal(cross.status, 'rejected');
  assert.equal(cross.reason, 'cross_user_thread_mismatch');

  // User B reply on own thread queues strictly for u-b
  const rB = Core.processIncomingMessage({
    gmailMessageId: 'msg-b1', gmailThreadId: 'thread-b', inReplyToHeader: '<b@save365>',
    fromHeader: 'b@example.com', authResultsHeader: ALIGNED_HEADER, plainBody: 'Done'
  }, deps);
  assert.equal(rB.status, 'pending_web_confirm');
  assert.equal(state.pending[1].user_id, 'u-b');
  assert.deepEqual(state.pending[1].candidate_amounts, [1]);

  // Unknown sender rejected
  const unk = Core.processIncomingMessage({
    gmailMessageId: 'msg-unk', gmailThreadId: 'thread-a', inReplyToHeader: '<a@save365>',
    fromHeader: 'stranger@example.com', authResultsHeader: ALIGNED_HEADER, plainBody: 'Saved 5'
  }, deps);
  assert.equal(unk.status, 'rejected');
  assert.equal(unk.reason, 'unauthorized_sender');

  // Scheduled fan-out: User A throws -> unknown_delivery, User B STILL receives personalized reminder!
  const batch = Core.sendScheduledNotificationForAllUsers('daily_morning', deps);
  assert.equal(batch.userCount, 2);
  assert.equal(batch.results[0].status, 'unknown_delivery');
  assert.equal(batch.results[1].status, 'sent');
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0].to, 'b@example.com');
  assert.ok(state.sent[0].body.includes('Good morning, Riya!'));
  assert.ok(state.sent[0].body.includes('₹1')); // User B's smallest pending (has only ₹10)
});
