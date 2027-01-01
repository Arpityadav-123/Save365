'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Parser = require('../apps-script/EmailParser.gs');
const Nvidia = require('../apps-script/NvidiaClient.gs');
const EmailSvc = require('../apps-script/EmailService.gs');
const Core = require('../apps-script/Code.gs');

const sha256Hex = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

test('generateReplyToken produces 128-bit formatted token and constantTimeEquals/verifyReplyToken work strictly', () => {
  const token = Parser.generateReplyToken(() => '0123456789abcdef0123456789abcdef');
  assert.equal(token, 'S365-01234567-89ABCDEF-01234567-89ABCDEF');
  assert.equal(Parser.constantTimeEquals(sha256Hex(token), sha256Hex(token)), true);
  assert.equal(Parser.constantTimeEquals(sha256Hex(token), sha256Hex('S365-00000000-00000000-00000000-00000000')), false);

  const nowMs = Date.parse('2027-01-01T10:00:00.000Z');
  const thread = {
    gmail_thread_id: 't1',
    rfc_message_id: '<rem@save365.local>',
    reply_token_hash: sha256Hex(token),
    reply_token_expires_at: new Date(nowMs + 3600_000).toISOString()
  };

  // Token inside quoted reminder body passes
  const quoted = `Today savings 23 rs.\n\nOn Fri, Jan 1, 2027 wrote:\n> Reply Ref: ${token}`;
  assert.equal(Parser.verifyReplyToken(quoted, thread, sha256Hex, nowMs).verified, true);
  // Missing token fails
  assert.equal(Parser.verifyReplyToken('Today savings 23 rs.', thread, sha256Hex, nowMs).reason, 'missing_reply_token');
  // Wrong token fails
  assert.equal(
    Parser.verifyReplyToken('Today savings 23 rs.\n> Reply Ref: S365-FFFFFFFF-FFFFFFFF-FFFFFFFF-FFFFFFFF', thread, sha256Hex, nowMs).reason,
    'reply_token_mismatch'
  );
  // Expired token fails
  assert.equal(
    Parser.verifyReplyToken(quoted, thread, sha256Hex, nowMs + 7200_000).reason,
    'reply_token_expired'
  );
});

test('Option 1 end-to-end: reminder emits hashed token -> valid reply auto-records -> confirm sent -> forged/wrong/expired blocked', () => {
  const nowMs = Date.parse('2027-01-01T05:00:00.000Z');
  const state = {
    profiles: {
      'u1': { user_id: 'u1', display_name: 'Arpit', email: 'arpit@example.com', preferred_mode: 'sequential', remind_daily_morning: true }
    },
    deposits: [
      { user_id: 'u1', amount: 1, deposit_date: '2026-12-30', source: 'website' },
      { user_id: 'u1', amount: 2, deposit_date: '2026-12-31', source: 'website' }
    ],
    threads: [],
    processed: [],
    pending: [],
    notifications: [],
    sentNew: [],
    sentReplies: [],
    txCalls: 0
  };

  const db = {
    getProfileAndDeposits: (uid) => ({
      profile: state.profiles[uid],
      deposits: state.deposits.filter((d) => d.user_id === uid)
    }),
    getReminderThread: (uid, tid) => state.threads.find((t) => t.user_id === uid && t.gmail_thread_id === tid) || null,
    getReminderThreadOwner: (tid) => state.threads.find((t) => t.gmail_thread_id === tid) || null,
    saveReminderThread: (rec) => state.threads.push(Object.assign({}, rec)),
    isEmailProcessed: (uid, mid) => state.processed.some((p) => p.user_id === uid && p.gmail_message_id === mid),
    recordProcessedEmail: (rec) => state.processed.push(Object.assign({}, rec)),
    createPendingEmailConfirmation: (rec) => state.pending.push(Object.assign({}, rec)),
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
    processEmailReplyTx: (params) => {
      state.txCalls += 1;
      const existing = new Set(state.deposits.filter((d) => d.user_id === params.userId).map((d) => d.amount));
      const conflicts = params.amounts.filter((a) => existing.has(a));
      if (conflicts.length > 0) {
        return { ok: false, code: 'ALREADY_COMPLETED', conflicts };
      }
      for (const a of params.amounts) {
        state.deposits.push({ user_id: params.userId, amount: a, deposit_date: params.depositDate, source: 'email' });
      }
      state.processed.push({ user_id: params.userId, gmail_message_id: params.gmailMessageId, status: 'processed' });
      const stats = EmailSvc.computeStats(state.deposits.filter((d) => d.user_id === params.userId), params.depositDate);
      return { ok: true, alreadyProcessed: false, recordedAmounts: params.amounts, newlyCrossedMilestones: [], stats };
    }
  };

  const deps = {
    cfg: { automationEnabled: true, authorizedUserId: 'u1', authorizedUserEmail: 'arpit@example.com', displayName: 'Arpit', webAppUrl: 'https://example.github.io/save365', nvidiaApiKey: '', nvidiaModel: '' },
    authorizedUsers: [{ userId: 'u1', email: 'arpit@example.com', displayName: 'Arpit' }],
    db,
    parser: Parser,
    nvidia: Nvidia,
    emailSvc: EmailSvc,
    todayISO: '2027-01-01',
    nowMs,
    sha256HexFn: sha256Hex,
    randomTokenHexFn: () => 'aaaabbbbccccddddeeeeffff00001111',
    sendReplyFn: (threadId, to, subject, body) => state.sentReplies.push({ threadId, to, subject, body }),
    sendNewEmailFn: (to, subject, body) => {
      state.sentNew.push({ to, subject, body });
      return { threadId: 'thread-r1', messageId: 'msg-r1', rfcMessageId: '<r1@save365.local>' };
    }
  };

  // 1. Morning reminder sends plaintext token in email & stores ONLY SHA-256 hash in DB
  const rem = Core.sendScheduledNotification('daily_morning', deps);
  assert.equal(rem.status, 'sent');
  assert.ok(state.sentNew[0].body.includes('Reply Ref: S365-AAAABBBB-CCCCDDDD-EEEEFFFF-00001111'));
  assert.equal(state.threads[0].reply_token_hash, sha256Hex('S365-AAAABBBB-CCCCDDDD-EEEEFFFF-00001111'));
  assert.equal(JSON.stringify(state.threads[0]).includes('AAAABBBB'), false); // plaintext NEVER stored!

  // 2. Spoofed reply with forged mx.google.com header BUT NO Reply Ref token -> blocked to pending_web_confirm!
  const noTok = Core.processIncomingMessage({
    gmailMessageId: 'msg-no-tok',
    gmailThreadId: 'thread-r1',
    inReplyToHeader: '<r1@save365.local>',
    fromHeader: 'arpit@example.com',
    authResultsHeader: 'mx.google.com; dmarc=pass header.from=example.com',
    plainBody: 'Today savings 23 rs.'
  }, deps);
  assert.equal(noTok.status, 'pending_web_confirm');
  assert.equal(noTok.reason, 'missing_reply_token');
  assert.equal(state.txCalls, 0);

  // 3. Valid reply quoting the reminder email (with Reply Ref token) -> AUTO-RECORDS & sends confirmation!
  const ok = Core.processIncomingMessage({
    gmailMessageId: 'msg-valid-23',
    gmailThreadId: 'thread-r1',
    inReplyToHeader: '<r1@save365.local>',
    fromHeader: 'Arpit <arpit@example.com>',
    authResultsHeader: '', // Works even without trusting header string!
    plainBody: 'Today savings 23 rs.\n\nOn Fri, Jan 1, 2027 Save365 wrote:\n> ' + state.sentNew[0].body.split('\n').join('\n> ')
  }, deps);
  assert.equal(ok.status, 'processed');
  assert.deepEqual(ok.amounts, [23]);
  assert.equal(state.txCalls, 1);
  assert.equal(state.deposits.some((d) => d.amount === 23), true);
  assert.equal(state.sentReplies.length, 1);
  assert.ok(state.sentReplies[0].body.includes('₹26')); // 1 + 2 + 23 = 26

  // 4. Duplicate reply with same gmailMessageId ignored cleanly
  const dup = Core.processIncomingMessage({
    gmailMessageId: 'msg-valid-23',
    gmailThreadId: 'thread-r1',
    inReplyToHeader: '<r1@save365.local>',
    fromHeader: 'arpit@example.com',
    plainBody: 'Today savings 23 rs.\n> Reply Ref: S365-AAAABBBB-CCCCDDDD-EEEEFFFF-00001111'
  }, deps);
  assert.equal(dup.status, 'duplicate');
  assert.equal(state.txCalls, 1);

  // 5. Second valid reply on SAME thread ("Done") auto-records suggested_amount (3)
  const done = Core.processIncomingMessage({
    gmailMessageId: 'msg-valid-done',
    gmailThreadId: 'thread-r1',
    inReplyToHeader: '<r1@save365.local>',
    fromHeader: 'arpit@example.com',
    plainBody: 'Done\n> Reply Ref: S365-AAAABBBB-CCCCDDDD-EEEEFFFF-00001111'
  }, deps);
  assert.equal(done.status, 'processed');
  assert.deepEqual(done.amounts, [3]);

  // 6. Explicit spf=fail EVEN with leaked token is STILL hard-rejected!
  const spfFail = Core.processIncomingMessage({
    gmailMessageId: 'msg-spf-fail',
    gmailThreadId: 'thread-r1',
    inReplyToHeader: '<r1@save365.local>',
    fromHeader: 'arpit@example.com',
    authResultsHeader: 'mx.google.com; spf=fail',
    plainBody: 'Saved 50\n> Reply Ref: S365-AAAABBBB-CCCCDDDD-EEEEFFFF-00001111'
  }, deps);
  assert.equal(spfFail.status, 'rejected');
  assert.equal(state.deposits.some((d) => d.amount === 50), false);
});
