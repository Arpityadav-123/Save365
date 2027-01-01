'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Parser = require('../apps-script/EmailParser.gs');
const Nvidia = require('../apps-script/NvidiaClient.gs');
const EmailSvc = require('../apps-script/EmailService.gs');
const Core = require('../apps-script/Code.gs');

const SEEMINGLY_ALIGNED_HEADER =
  'mx.google.com; dkim=pass header.i=@example.com header.s=s1 header.d=example.com; spf=pass smtp.mailfrom=arpit@example.com; dmarc=pass header.from=example.com';

function createMockDb(seed) {
  const state = {
    profiles: Object.assign({}, (seed && seed.profiles) || {}),
    deposits: ((seed && seed.deposits) || []).map((d) => Object.assign({}, d)),
    threads: ((seed && seed.threads) || []).map((t) => Object.assign({}, t)),
    processedEmails: [],
    pendingConfirmations: [],
    notifications: [],
    activityLog: [],
    failNextTx: false
  };

  return {
    state,
    getProfileAndDeposits(userId) {
      return {
        profile: state.profiles[userId] || null,
        deposits: state.deposits.filter((d) => d.user_id === userId)
      };
    },
    getReminderThread(userId, threadId) {
      return state.threads.find((t) => t.user_id === userId && t.gmail_thread_id === threadId) || null;
    },
    saveReminderThread(rec) {
      const idx = state.threads.findIndex((t) => t.user_id === rec.user_id && t.gmail_thread_id === rec.gmail_thread_id);
      if (idx >= 0) state.threads[idx] = Object.assign({}, rec);
      else state.threads.push(Object.assign({}, rec));
    },
    isEmailProcessed(userId, msgId) {
      return state.processedEmails.some((e) => e.user_id === userId && e.gmail_message_id === msgId);
    },
    recordProcessedEmail(rec) {
      if (!this.isEmailProcessed(rec.user_id, rec.gmail_message_id)) {
        state.processedEmails.push(Object.assign({}, rec));
      }
    },
    createPendingEmailConfirmation(rec) {
      if (!state.pendingConfirmations.some((p) => p.user_id === rec.user_id && p.gmail_message_id === rec.gmail_message_id)) {
        state.pendingConfirmations.push(Object.assign({}, rec));
      }
    },
    claimNotificationSlot(userId, type, periodKey, milestonePct) {
      const exists = state.notifications.some(
        (n) => n.user_id === userId && n.notification_type === type && n.period_key === periodKey
      );
      if (exists) return false;
      state.notifications.push({ user_id: userId, notification_type: type, period_key: periodKey, milestone_pct: milestonePct, status: 'claimed' });
      return true;
    },
    markNotificationStatus(userId, type, periodKey, status, detail) {
      const n = state.notifications.find(
        (x) => x.user_id === userId && x.notification_type === type && x.period_key === periodKey
      );
      if (n) {
        n.status = status;
        n.detail = detail;
      }
    },
    logActivity(userId, actorSource, action, amount, detail) {
      state.activityLog.push({ user_id: userId, actor_source: actorSource, action, amount, detail });
    },
    processEmailReplyTx() {
      throw new Error('processEmailReplyTx MUST NOT be called while TRUSTED_HEADER_PROVENANCE_VERIFIED is false');
    }
  };
}

function makeFixture(seed) {
  const db = createMockDb(
    seed || {
      profiles: {
        'user-1': {
          display_name: 'Arpit',
          email: 'arpit@example.com',
          preferred_mode: 'sequential',
          remind_daily_morning: true,
          remind_evening_nudge: true,
          remind_weekly_summary: true,
          remind_monthly_summary: true
        }
      },
      deposits: [
        { user_id: 'user-1', amount: 1, deposit_date: '2026-12-23', source: 'website' },
        { user_id: 'user-1', amount: 2, deposit_date: '2026-12-24', source: 'website' },
        { user_id: 'user-1', amount: 48, deposit_date: '2026-12-24', source: 'website' }
      ],
      threads: [
        {
          user_id: 'user-1',
          gmail_thread_id: 'thread-day3',
          rfc_message_id: '<rem-day3@save365.local>',
          suggested_amount: 3,
          reminder_type: 'daily_morning'
        }
      ]
    }
  );
  const sentEmails = [];
  const deps = {
    cfg: {
      automationEnabled: true, // Even if toggled ON, header provenance block MUST still hold!
      authorizedUserId: 'user-1',
      authorizedUserEmail: 'arpit@example.com',
      displayName: 'Arpit',
      webAppUrl: 'https://example.github.io/save365',
      nvidiaApiKey: '',
      nvidiaModel: ''
    },
    db,
    parser: Parser,
    nvidia: Nvidia,
    emailSvc: EmailSvc,
    todayISO: '2026-12-25',
    sha256HexFn: (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex'),
    rngFn: () => 0,
    sendReplyFn: (threadId, to, subject, body) => sentEmails.push({ kind: 'reply', threadId, to, subject, body }),
    sendNewEmailFn: (to, subject, body) => {
      sentEmails.push({ kind: 'new', to, subject, body });
      return {
        threadId: 'thread-new-' + sentEmails.length,
        messageId: 'msg-out-' + sentEmails.length,
        rfcMessageId: '<out-' + sentEmails.length + '@save365.local>'
      };
    }
  };
  return { db, sentEmails, deps };
}

test('forged same-host mx.google.com/dmarc=pass header MUST NOT auto-record or leak balance (routes to website confirm)', () => {
  const { db, sentEmails, deps } = makeFixture();
  const countBefore = db.state.deposits.length;

  const out = Core.processIncomingMessage({
    gmailMessageId: 'msg-forged-mx',
    gmailThreadId: 'thread-day3',
    inReplyToHeader: '<rem-day3@save365.local>',
    fromHeader: 'Arpit <arpit@example.com>',
    authResultsHeader: SEEMINGLY_ALIGNED_HEADER,
    plainBody: 'Today savings 23 rs.\n\nOn Fri, Dec 25 wrote:\n> Suggested saving ₹3'
  }, deps);

  assert.equal(out.status, 'pending_web_confirm');
  assert.equal(out.reason, 'missing_stored_reply_token');
  assert.deepEqual(out.candidateAmounts, [23]);
  assert.equal(out.replySent, false);
  assert.equal(db.state.deposits.length, countBefore);
  assert.equal(sentEmails.length, 0);
  assert.equal(db.state.pendingConfirmations.length, 1);

  // Duplicate message ID is ignored cleanly
  const dup = Core.processIncomingMessage({
    gmailMessageId: 'msg-forged-mx',
    gmailThreadId: 'thread-day3',
    inReplyToHeader: '<rem-day3@save365.local>',
    fromHeader: 'arpit@example.com',
    authResultsHeader: SEEMINGLY_ALIGNED_HEADER,
    plainBody: 'Today savings 23 rs.'
  }, deps);
  assert.equal(dup.status, 'duplicate');
  assert.equal(db.state.pendingConfirmations.length, 1);
});

test('"Done" and multi-amount replies queue candidate amounts for website confirmation (never auto-record)', () => {
  const { db, sentEmails, deps } = makeFixture();

  const done = Core.processIncomingMessage({
    gmailMessageId: 'msg-done-thread3',
    gmailThreadId: 'thread-day3',
    inReplyToHeader: '<rem-day3@save365.local>',
    fromHeader: 'arpit@example.com',
    authResultsHeader: SEEMINGLY_ALIGNED_HEADER,
    plainBody: 'Done!'
  }, deps);
  assert.equal(done.status, 'pending_web_confirm');
  assert.deepEqual(done.candidateAmounts, [3]);

  const multi = Core.processIncomingMessage({
    gmailMessageId: 'msg-multi-12-35',
    gmailThreadId: 'thread-day3',
    inReplyToHeader: '<rem-day3@save365.local>',
    fromHeader: 'arpit@example.com',
    authResultsHeader: SEEMINGLY_ALIGNED_HEADER,
    plainBody: 'Saved 12 and 35 today'
  }, deps);
  assert.equal(multi.status, 'pending_web_confirm');
  assert.deepEqual(multi.candidateAmounts, [12, 35]);

  assert.equal(db.state.deposits.some((d) => [3, 12, 35].includes(d.amount)), false);
  assert.equal(sentEmails.length, 0);
});

test('missing headers, mismatched RFC Message-ID, unaligned headers, and unrelated threads never auto-record', () => {
  const { db, sentEmails, deps } = makeFixture();

  const missingAuth = Core.processIncomingMessage({
    gmailMessageId: 'msg-no-auth',
    gmailThreadId: 'thread-day3',
    inReplyToHeader: '<rem-day3@save365.local>',
    fromHeader: 'arpit@example.com',
    authResultsHeader: '',
    plainBody: 'Saved 27 today'
  }, deps);
  assert.equal(missingAuth.status, 'pending_web_confirm');
  assert.equal(missingAuth.reason, 'missing_stored_reply_token');

  const untrustedHost = Core.processIncomingMessage({
    gmailMessageId: 'msg-fake-host',
    gmailThreadId: 'thread-day3',
    inReplyToHeader: '<rem-day3@save365.local>',
    fromHeader: 'arpit@example.com',
    authResultsHeader: 'evil.relay.example; dmarc=pass header.from=example.com',
    plainBody: 'Saved 32 today'
  }, deps);
  assert.equal(untrustedHost.status, 'pending_web_confirm');
  assert.equal(untrustedHost.reason, 'missing_stored_reply_token');

  const unrelated = Core.processIncomingMessage({
    gmailMessageId: 'msg-unrelated',
    gmailThreadId: 'thread-unrelated-999',
    inReplyToHeader: '<random@example.com>',
    fromHeader: 'arpit@example.com',
    authResultsHeader: SEEMINGLY_ALIGNED_HEADER,
    plainBody: 'Saved 34 today'
  }, deps);
  assert.equal(unrelated.status, 'pending_web_confirm');
  assert.equal(unrelated.reason, 'unrecognized_thread');

  assert.equal(db.state.deposits.some((d) => [27, 32, 34].includes(d.amount)), false);
  assert.equal(sentEmails.length, 0);
});

test('non-deposit, future, negative, ambiguous, and query replies never queue deposits or leak balances', () => {
  const { db, sentEmails, deps } = makeFixture();

  for (const [id, text] of [
    ['m-fut', 'I will save 50 tomorrow'],
    ['m-neg', "I didn't save 23 today"],
    ['m-amb', 'Maybe 20 or 30'],
    ['m-qry', 'How much have I saved?']
  ]) {
    const out = Core.processIncomingMessage({
      gmailMessageId: id,
      gmailThreadId: 'thread-day3',
      inReplyToHeader: '<rem-day3@save365.local>',
      fromHeader: 'arpit@example.com',
      authResultsHeader: SEEMINGLY_ALIGNED_HEADER,
      plainBody: text
    }, deps);
    assert.equal(out.status, 'rejected');
    assert.equal(out.replySent, false);
  }
  assert.equal(db.state.pendingConfirmations.length, 0);
  assert.equal(sentEmails.length, 0);
});

test('unauthorized sender and explicit SPF/DKIM/DMARC failures are hard-rejected (not queued)', () => {
  const { db, sentEmails, deps } = makeFixture();
  assert.equal(
    Core.processIncomingMessage({
      gmailMessageId: 'm1', gmailThreadId: 'thread-day3', fromHeader: 'attacker@evil.com',
      authResultsHeader: SEEMINGLY_ALIGNED_HEADER, plainBody: 'Saved 10'
    }, deps).status,
    'rejected'
  );
  assert.equal(
    Core.processIncomingMessage({
      gmailMessageId: 'm2', gmailThreadId: 'thread-day3', fromHeader: 'arpit@example.com',
      authResultsHeader: 'mx.google.com; spf=fail; dkim=pass header.d=example.com', plainBody: 'Saved 10'
    }, deps).status,
    'rejected'
  );
  assert.equal(
    Core.processIncomingMessage({
      gmailMessageId: 'm3', gmailThreadId: 'thread-day3', fromHeader: 'arpit@example.com',
      authResultsHeader: 'mx.google.com; dmarc=fail header.from=example.com', plainBody: 'Saved 10'
    }, deps).status,
    'rejected'
  );
  assert.equal(db.state.pendingConfirmations.length, 0);
  assert.equal(sentEmails.length, 0);
});

test('scheduled notifications prevent duplicates, handle crash ambiguity safely, and skip evening if saved today', () => {
  const { db, sentEmails, deps } = makeFixture();
  const m1 = Core.sendScheduledNotification('daily_morning', deps);
  assert.equal(m1.status, 'sent');
  assert.equal(m1.suggestedAmount, 3);
  const m2 = Core.sendScheduledNotification('daily_morning', deps);
  assert.equal(m2.status, 'skipped');
  assert.equal(m2.reason, 'duplicate_slot');

  deps.sendNewEmailFn = () => { throw new Error('Network reset after Gmail accept'); };
  const eCrash = Core.sendScheduledNotification('daily_evening', deps);
  assert.equal(eCrash.status, 'unknown_delivery');
  const eRetry = Core.sendScheduledNotification('daily_evening', deps);
  assert.equal(eRetry.status, 'skipped');
  assert.equal(eRetry.reason, 'duplicate_slot');

  deps.todayISO = '2026-12-26';
  db.state.deposits.push({ user_id: 'user-1', amount: 10, deposit_date: '2026-12-26', source: 'website' });
  const e2 = Core.sendScheduledNotification('daily_evening', deps);
  assert.equal(e2.status, 'skipped');
  assert.equal(e2.reason, 'already_saved_today');
  assert.equal(sentEmails.length, 1);
});
