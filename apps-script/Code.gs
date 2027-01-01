/**
 * Save365 — Core Orchestration Engine
 *
 * Designed with clean dependency injection so the FULL email-to-database-to-confirmation
 * workflow can be tested deterministically in Node without touching live Gmail/Supabase/NVIDIA.
 */
var Save365Core = (function () {
  function resolveTargetUser(senderEmail, deps) {
    var cfg = deps.cfg;
    if (Array.isArray(deps.authorizedUsers)) {
      var matches = [];
      for (var i = 0; i < deps.authorizedUsers.length; i++) {
        var u = deps.authorizedUsers[i];
        if (u && String(u.email || '').trim().toLowerCase() === senderEmail) {
          matches.push(u);
        }
      }
      if (matches.length === 1) {
        return {
          ok: true,
          userId: matches[0].userId,
          email: senderEmail,
          displayName: matches[0].displayName || cfg.displayName
        };
      }
      if (matches.length > 1) {
        return { ok: false, reason: 'ambiguous_duplicate_email' };
      }
      return { ok: false, reason: 'unauthorized_sender' };
    }
    // Single-user backward compatibility
    if (senderEmail && cfg.authorizedUserEmail && senderEmail === cfg.authorizedUserEmail && cfg.authorizedUserId) {
      return {
        ok: true,
        userId: cfg.authorizedUserId,
        email: cfg.authorizedUserEmail,
        displayName: cfg.displayName
      };
    }
    return { ok: false, reason: 'unauthorized_sender' };
  }

  function scopedCfg(baseCfg, targetUser) {
    return Object.assign({}, baseCfg, {
      authorizedUserId: targetUser.userId,
      authorizedUserEmail: targetUser.email,
      displayName: targetUser.displayName || baseCfg.displayName
    });
  }

  /**
   * Process a single incoming Gmail message against strict security & idempotency rules.
   * Supports both single-user (`cfg.authorizedUserId`) and multi-user (`deps.authorizedUsers`).
   *
   * Returns a structured outcome object describing what happened:
   *   { status, action, amounts?, replySent?, reason? }
   */
  function processIncomingMessage(msgCtx, deps) {
    var baseCfg = deps.cfg;
    var db = deps.db;
    var parser = deps.parser;
    var nvidia = deps.nvidia;
    var emailSvc = deps.emailSvc;
    var sendReplyFn = deps.sendReplyFn;
    var todayISO = deps.todayISO;

    var senderEmail = parser.extractSenderEmail(msgCtx.fromHeader);
    var target = resolveTargetUser(senderEmail, deps);
    if (!target.ok) {
      // Log rejection only when a concrete single-user context exists (avoid writing orphan cross-user rows)
      if (!Array.isArray(deps.authorizedUsers) && baseCfg.authorizedUserId) {
        db.recordProcessedEmail({
          user_id: baseCfg.authorizedUserId,
          gmail_message_id: msgCtx.gmailMessageId,
          gmail_thread_id: msgCtx.gmailThreadId,
          sender_email: senderEmail || 'invalid',
          auth_status: 'failed',
          thread_verified: false,
          intent: 'unauthorized_or_failed_auth',
          parser_source: 'rejected',
          raw_snippet: '',
          status: 'rejected',
          error_detail: target.reason
        });
      }
      return { status: 'rejected', reason: target.reason, replySent: false };
    }

    var cfg = scopedCfg(baseCfg, target);
    var authCheck = parser.verifyAlignedGmailAuthentication(
      msgCtx.fromHeader,
      msgCtx.authResultsHeader,
      cfg.authorizedUserEmail
    );

    // 1. Explicit sender unauthorized or failed SPF/DKIM/DMARC verdict -> hard reject (zero leak, zero queue)
    if (authCheck.authStatus === 'failed') {
      db.recordProcessedEmail({
        user_id: cfg.authorizedUserId,
        gmail_message_id: msgCtx.gmailMessageId,
        gmail_thread_id: msgCtx.gmailThreadId,
        sender_email: senderEmail || 'invalid',
        auth_status: 'failed',
        thread_verified: false,
        intent: 'unauthorized_or_failed_auth',
        parser_source: 'rejected',
        raw_snippet: '',
        status: 'rejected',
        error_detail: authCheck.reason
      });
      return { status: 'rejected', reason: authCheck.reason, replySent: false };
    }

    // 1b. Strict cross-user thread isolation: if this Gmail thread belongs to ANOTHER user, hard-reject!
    if (typeof db.getReminderThreadOwner === 'function') {
      var threadOwner = db.getReminderThreadOwner(msgCtx.gmailThreadId);
      if (threadOwner && threadOwner.user_id !== cfg.authorizedUserId) {
        db.recordProcessedEmail({
          user_id: cfg.authorizedUserId,
          gmail_message_id: msgCtx.gmailMessageId,
          gmail_thread_id: msgCtx.gmailThreadId,
          sender_email: senderEmail,
          auth_status: authCheck.authStatus,
          thread_verified: false,
          intent: 'cross_user_thread_mismatch',
          parser_source: 'rejected',
          raw_snippet: '',
          status: 'rejected',
          error_detail: 'cross_user_thread_mismatch'
        });
        return { status: 'rejected', reason: 'cross_user_thread_mismatch', replySent: false };
      }
    }

    // 2. Duplicate message ID check BEFORE calling AI
    if (db.isEmailProcessed(cfg.authorizedUserId, msgCtx.gmailMessageId)) {
      return { status: 'duplicate', reason: 'message_already_processed', replySent: false };
    }

    // 3. Verified reminder-thread mapping (thread ID + RFC Message-ID when stored)
    var thread = db.getReminderThread(cfg.authorizedUserId, msgCtx.gmailThreadId);
    var threadCheck = parser.verifyReminderThreadMapping(
      thread,
      msgCtx.inReplyToHeader,
      msgCtx.referencesHeader
    );

    // 4. Strip quoted previous emails & sanitize untrusted text
    var cleanText = parser.stripQuotedReply(msgCtx.plainBody);
    var snippet = cleanText.slice(0, 200);

    // 5. Intent classification (NVIDIA NIM AI -> strict schema & safety validation -> deterministic fallback)
    var classification = nvidia.classifyReply(
      cleanText,
      { suggestedAmount: thread ? thread.suggested_amount : null },
      cfg,
      parser,
      deps.fetchFn
    );

    // 5b. Option 1 Verification Gate:
    //     Header provenance (`TRUSTED_HEADER_PROVENANCE_VERIFIED`) remains FALSE — literal
    //     `mx.google.com` header strings are never trusted on their own.
    //     Auto-deposit & email replies require BOTH:
    //       1. Verified reminder-thread mapping (stored gmail_thread_id + exact In-Reply-To/References rfc_message_id)
    //       2. Valid, non-expired per-reminder secret Reply Ref token (constant-time SHA-256 match)
    //     Otherwise route strictly to authenticated website confirmation with zero balance leak!
    var tokenCheck =
      typeof parser.verifyReplyToken === 'function'
        ? parser.verifyReplyToken(msgCtx.plainBody, thread, deps.sha256HexFn, deps.nowMs)
        : { verified: false, reason: 'missing_reply_token' };
    var replyVerified =
      (threadCheck.verified === true && tokenCheck.verified === true) ||
      (parser.TRUSTED_HEADER_PROVENANCE_VERIFIED === true &&
        authCheck.alignedPass === true &&
        threadCheck.verified === true);
    if (!replyVerified) {
      var verificationReason = !threadCheck.verified
        ? threadCheck.reason
        : !tokenCheck.verified
          ? tokenCheck.reason
          : authCheck.reason;
      var candidateAmounts = [];
      if (classification.intent === 'record_deposit') {
        candidateAmounts = classification.amounts.filter(function (n) {
          return Number.isInteger(n) && n >= 1 && n <= 365;
        });
      } else if (classification.intent === 'record_done' && thread && thread.suggested_amount) {
        candidateAmounts = [Number(thread.suggested_amount)];
      }

      if (candidateAmounts.length > 0 && typeof db.createPendingEmailConfirmation === 'function') {
        db.createPendingEmailConfirmation({
          user_id: cfg.authorizedUserId,
          gmail_message_id: msgCtx.gmailMessageId,
          gmail_thread_id: msgCtx.gmailThreadId,
          sender_email: senderEmail,
          candidate_amounts: candidateAmounts,
          deposit_date: todayISO,
          raw_snippet: snippet,
          verification_reason: verificationReason,
          parser_source: classification.parserSource === 'nvidia_ai' ? 'nvidia_ai' : 'deterministic',
          status: 'pending'
        });
        db.recordProcessedEmail({
          user_id: cfg.authorizedUserId,
          gmail_message_id: msgCtx.gmailMessageId,
          gmail_thread_id: msgCtx.gmailThreadId,
          sender_email: senderEmail,
          auth_status: authCheck.authStatus,
          thread_verified: threadCheck.verified,
          intent: classification.intent,
          parser_source: classification.parserSource,
          raw_snippet: snippet,
          status: 'pending_web_confirm',
          error_detail: verificationReason
        });
        db.logActivity(
          cfg.authorizedUserId,
          'system',
          'pending_web_confirmation_created',
          candidateAmounts[0],
          'Queued unverified email reply for website confirmation (' + verificationReason + ').'
        );
        return {
          status: 'pending_web_confirm',
          reason: verificationReason,
          candidateAmounts: candidateAmounts,
          replySent: false
        };
      }

      db.recordProcessedEmail({
        user_id: cfg.authorizedUserId,
        gmail_message_id: msgCtx.gmailMessageId,
        gmail_thread_id: msgCtx.gmailThreadId,
        sender_email: senderEmail,
        auth_status: authCheck.authStatus,
        thread_verified: threadCheck.verified,
        intent: classification.intent,
        parser_source: 'rejected',
        raw_snippet: '',
        status: 'rejected',
        error_detail: verificationReason
      });
      return { status: 'rejected', reason: verificationReason, replySent: false };
    }

    // 6. Query intents (read-only — never mutate DB!)
    if (classification.intent === 'query_progress') {
      var dataQ = db.getProfileAndDeposits(cfg.authorizedUserId);
      var statsQ = emailSvc.computeStats(dataQ.deposits, todayISO);
      var nameQ = (dataQ.profile && dataQ.profile.display_name) || cfg.displayName;
      sendReplyFn(
        msgCtx.gmailThreadId,
        senderEmail,
        'Save365 Progress — ' + emailSvc.formatINR(statsQ.totalSaved),
        [
          'Hi ' + nameQ + ',',
          '',
          'Total saved: ' + emailSvc.formatINR(statsQ.totalSaved),
          'Remaining: ' + emailSvc.formatINR(statsQ.remaining),
          'Completed: ' + statsQ.completedCount + '/365 (' + statsQ.progressPct.toFixed(2) + '%)',
          'Current streak: ' + statsQ.dailyStreak + (statsQ.dailyStreak === 1 ? ' day' : ' days')
        ].join('\n')
      );
      db.recordProcessedEmail({
        user_id: cfg.authorizedUserId,
        gmail_message_id: msgCtx.gmailMessageId,
        gmail_thread_id: msgCtx.gmailThreadId,
        sender_email: senderEmail,
        intent: 'query_progress',
        parser_source: classification.parserSource,
        raw_snippet: snippet,
        status: 'processed'
      });
      return { status: 'processed', action: 'query_progress', replySent: true };
    }

    if (classification.intent === 'suggest_amount') {
      var dataS = db.getProfileAndDeposits(cfg.authorizedUserId);
      var statsS = emailSvc.computeStats(dataS.deposits, todayISO);
      var cap = classification.maxAmount;
      var pick = emailSvc.suggestPending(statsS, 'random', cap, deps.rngFn);
      var nameS = (dataS.profile && dataS.profile.display_name) || cfg.displayName;
      var replyBody =
        pick != null
          ? 'Hi ' + nameS + ',\n\nHow about saving ' + emailSvc.formatINR(pick) + (cap ? ' (under ' + emailSvc.formatINR(cap) + ')' : '') + '?\nReply "Saved ' + pick + '" once done.'
          : 'Hi ' + nameS + ',\n\nNo pending challenge amounts match that limit.';
      sendReplyFn(msgCtx.gmailThreadId, senderEmail, 'Save365 Suggestion', replyBody);
      db.recordProcessedEmail({
        user_id: cfg.authorizedUserId,
        gmail_message_id: msgCtx.gmailMessageId,
        gmail_thread_id: msgCtx.gmailThreadId,
        sender_email: senderEmail,
        intent: 'suggest_amount',
        parser_source: classification.parserSource,
        raw_snippet: snippet,
        status: 'processed'
      });
      return { status: 'processed', action: 'suggest_amount', suggestedAmount: pick, replySent: true };
    }

    // 7. Non-deposit or ambiguous replies — NEVER mutate deposits!
    if (classification.intent === 'non_deposit' || classification.intent === 'ambiguous') {
      var clarifyMsg =
        classification.reason === 'future_commitment'
          ? 'That sounds like a future plan. Reply once you actually save the amount today.'
          : classification.reason === 'negative_statement'
            ? 'Got it — no saving recorded for that message.'
            : classification.reason === 'question_not_deposit'
              ? 'It looked like a question, so I did not record a deposit.'
              : 'I could not determine the exact amount you saved.';
      var emailOut = emailSvc.buildClarificationEmail(cfg.displayName, clarifyMsg);
      // Only send clarification email when ambiguous or clearly helpful (skip silent spam/injections)
      var shouldReply = classification.reason !== 'injection_or_bulk_rejected';
      if (shouldReply) {
        sendReplyFn(msgCtx.gmailThreadId, senderEmail, emailOut.subject, emailOut.body);
      }
      db.recordProcessedEmail({
        user_id: cfg.authorizedUserId,
        gmail_message_id: msgCtx.gmailMessageId,
        gmail_thread_id: msgCtx.gmailThreadId,
        sender_email: senderEmail,
        intent: classification.intent,
        parser_source: classification.parserSource,
        raw_snippet: snippet,
        status: shouldReply ? 'clarification_sent' : 'ignored',
        error_detail: classification.reason
      });
      return {
        status: shouldReply ? 'clarification_sent' : 'ignored',
        reason: classification.reason,
        replySent: shouldReply
      };
    }

    // 8. Resolve amounts deterministically
    var targetAmounts = [];
    if (classification.intent === 'record_done') {
      if (!thread.suggested_amount) {
        var missingSug = emailSvc.buildClarificationEmail(
          cfg.displayName,
          'This reminder thread does not have a single suggested amount linked to it. Please reply with the exact ₹1–₹365 amount you saved.'
        );
        sendReplyFn(msgCtx.gmailThreadId, senderEmail, missingSug.subject, missingSug.body);
        db.recordProcessedEmail({
          user_id: cfg.authorizedUserId,
          gmail_message_id: msgCtx.gmailMessageId,
          gmail_thread_id: msgCtx.gmailThreadId,
          sender_email: senderEmail,
          intent: 'record_done',
          parser_source: classification.parserSource,
          raw_snippet: snippet,
          status: 'clarification_sent',
          error_detail: 'missing_thread_suggestion'
        });
        return { status: 'clarification_sent', reason: 'missing_thread_suggestion', replySent: true };
      }
      targetAmounts = [Number(thread.suggested_amount)];
    } else {
      targetAmounts = classification.amounts.slice();
    }

    // 9. Atomic database transaction — NEVER send confirmation before this succeeds!
    var txResult;
    try {
      txResult = db.processEmailReplyTx({
        userId: cfg.authorizedUserId,
        gmailMessageId: msgCtx.gmailMessageId,
        gmailThreadId: msgCtx.gmailThreadId,
        senderEmail: senderEmail,
        amounts: targetAmounts,
        depositDate: todayISO,
        intent: classification.intent,
        parserSource: classification.parserSource,
        rawSnippet: snippet,
        note: 'Email reply: ' + snippet.slice(0, 140)
      });
    } catch (err) {
      // Critical reliability invariant: NEVER report success if DB failed!
      db.logActivity(cfg.authorizedUserId, 'system', 'email_tx_error', null, String(err && err.message ? err.message : err));
      return { status: 'error', reason: 'db_transaction_failed', replySent: false };
    }

    if (!txResult || !txResult.ok) {
      var errCode = (txResult && txResult.code) || 'VALIDATION_FAILED';
      var detailMsg = 'Please reply with a valid pending amount between ₹1 and ₹365.';
      if (errCode === 'ALREADY_COMPLETED' && txResult.conflicts) {
        detailMsg =
          txResult.conflicts.map(emailSvc.formatINR).join(', ') +
          ' already completed. Nothing new was recorded (all-or-nothing check).';
      } else if (errCode === 'INVALID_AMOUNT' && txResult.invalidAmounts) {
        detailMsg =
          txResult.invalidAmounts.join(', ') +
          ' is outside the ₹1–₹365 challenge range. Nothing was recorded.';
      }
      var clar = emailSvc.buildClarificationEmail(cfg.displayName, detailMsg);
      sendReplyFn(msgCtx.gmailThreadId, senderEmail, clar.subject, clar.body);
      return {
        status: 'clarification_sent',
        reason: errCode,
        conflicts: (txResult && txResult.conflicts) || [],
        replySent: true
      };
    }

    if (txResult.alreadyProcessed) {
      return { status: 'duplicate', reason: 'idempotent_tx_replay', replySent: false };
    }

    // 10. DB committed! Send confirmation email with authoritative DB stats.
    var recorded = txResult.recordedAmounts || targetAmounts;
    var milestones = txResult.newlyCrossedMilestones || [];
    var confirm = emailSvc.buildConfirmationEmail(
      cfg.displayName,
      recorded,
      txResult.stats,
      milestones,
      cfg.webAppUrl
    );
    sendReplyFn(msgCtx.gmailThreadId, senderEmail, confirm.subject, confirm.body);

    // 11. Send deduplicated milestone notification if crossed
    for (var m = 0; m < milestones.length; m++) {
      var pct = milestones[m];
      if (db.claimNotificationSlot(cfg.authorizedUserId, 'milestone', String(pct), pct)) {
        var mMail = emailSvc.buildMilestoneEmail(cfg.displayName, pct, txResult.stats);
        sendReplyFn(null, senderEmail, mMail.subject, mMail.body);
        db.markNotificationStatus(cfg.authorizedUserId, 'milestone', String(pct), 'sent', 'milestone_' + pct);
      }
    }

    return {
      status: 'processed',
      action: 'deposit_recorded',
      amounts: recorded,
      newlyCrossedMilestones: milestones,
      replySent: true
    };
  }

  /**
   * Send scheduled notification safely with idempotent slot claiming.
   */
  function sendScheduledNotification(kind, deps) {
    var cfg = deps.cfg;
    var db = deps.db;
    var emailSvc = deps.emailSvc;
    var nvidia = deps.nvidia;
    var sendNewEmailFn = deps.sendNewEmailFn;
    var todayISO = deps.todayISO;

    var data = db.getProfileAndDeposits(cfg.authorizedUserId);
    var profile = data.profile || {};
    var name = profile.display_name || cfg.displayName;
    var toEmail = String(profile.email || cfg.authorizedUserEmail).toLowerCase();
    var stats = emailSvc.computeStats(data.deposits, todayISO);

    // Respect configurable reminder preferences
    if (kind === 'daily_morning' && profile.remind_daily_morning === false) return { status: 'skipped', reason: 'disabled' };
    if (kind === 'daily_evening' && profile.remind_evening_nudge === false) return { status: 'skipped', reason: 'disabled' };
    if (kind === 'weekly_summary' && profile.remind_weekly_summary === false) return { status: 'skipped', reason: 'disabled' };
    if (kind === 'monthly_summary' && profile.remind_monthly_summary === false) return { status: 'skipped', reason: 'disabled' };

    // Evening nudge ONLY if no savings were recorded today
    if (kind === 'daily_evening' && stats.todayCount > 0) {
      return { status: 'skipped', reason: 'already_saved_today' };
    }

    // Complete challenge? Skip morning/evening reminders
    if ((kind === 'daily_morning' || kind === 'daily_evening') && stats.pendingCount === 0) {
      return { status: 'skipped', reason: 'challenge_complete' };
    }

    var periodKey =
      kind === 'monthly_summary' ? todayISO.slice(0, 7) : todayISO;

    // Duplicate notification guard
    if (!db.claimNotificationSlot(cfg.authorizedUserId, kind, periodKey, null)) {
      return { status: 'skipped', reason: 'duplicate_slot' };
    }

    var suggested = emailSvc.suggestPending(stats, profile.preferred_mode || 'sequential', null, deps.rngFn);
    var motivation = nvidia.generateMotivationLine(kind, stats, cfg, deps.fetchFn);
    var parser = deps.parser || (typeof Save365EmailParser !== 'undefined' ? Save365EmailParser : null);
    var isReplyableReminder = kind === 'daily_morning' || kind === 'daily_evening';
    var replyToken = null;
    var replyTokenHash = null;
    var replyTokenExpiresAt = null;
    if (isReplyableReminder && parser && typeof parser.generateReplyToken === 'function') {
      replyToken = parser.generateReplyToken(deps.randomTokenHexFn);
      replyTokenHash = parser.sha256Hex(replyToken, deps.sha256HexFn);
      var baseNow = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
      replyTokenExpiresAt = new Date(baseNow + 48 * 60 * 60 * 1000).toISOString();
    }

    var mail;
    if (kind === 'daily_morning') {
      mail = emailSvc.buildMorningReminderEmail(name, suggested, stats, motivation, cfg.webAppUrl, replyToken);
    } else if (kind === 'daily_evening') {
      mail = emailSvc.buildEveningReminderEmail(name, suggested, stats, replyToken);
    } else {
      mail = emailSvc.buildSummaryEmail(name, kind, stats, motivation);
    }

    // Gmail/DB crash ambiguity note:
    // Because Gmail and Supabase do not share a 2PC transaction, exactly-once email delivery
    // is NOT guaranteed. We claim-before-send so a post-send crash leaves status='claimed' or
    // 'unknown_delivery' and blocks duplicate retries (preferring manual review over duplicate spam).
    var sentInfo;
    try {
      sentInfo = sendNewEmailFn(toEmail, mail.subject, mail.body);
    } catch (err) {
      db.markNotificationStatus(
        cfg.authorizedUserId,
        kind,
        periodKey,
        'unknown_delivery',
        'send_error_review_manually: ' + String(err && err.message ? err.message : err)
      );
      db.logActivity(cfg.authorizedUserId, 'scheduler', 'notification_unknown_delivery', suggested, 'Send threw after slot claim for ' + kind);
      return { status: 'unknown_delivery', kind: kind, periodKey: periodKey };
    }

    if (sentInfo && sentInfo.threadId) {
      db.saveReminderThread({
        user_id: cfg.authorizedUserId,
        gmail_thread_id: sentInfo.threadId,
        gmail_message_id: sentInfo.messageId || null,
        rfc_message_id: sentInfo.rfcMessageId || null,
        suggested_amount: suggested,
        reminder_type: kind,
        reply_token_hash: replyTokenHash,
        reply_token_expires_at: replyTokenExpiresAt,
        sent_date: todayISO
      });
    }
    db.markNotificationStatus(cfg.authorizedUserId, kind, periodKey, 'sent', 'ok');
    db.logActivity(cfg.authorizedUserId, 'scheduler', 'notification_sent', suggested, 'Sent ' + kind + ' notification.');

    return { status: 'sent', kind: kind, periodKey: periodKey, suggestedAmount: suggested };
  }

  /**
   * Send scheduled notification safely to every resolved authorized user independently.
   * One user's skip/error never blocks another user.
   */
  function sendScheduledNotificationForAllUsers(kind, deps) {
    var users = Array.isArray(deps.authorizedUsers)
      ? deps.authorizedUsers
      : [
          {
            userId: deps.cfg.authorizedUserId,
            email: deps.cfg.authorizedUserEmail,
            displayName: deps.cfg.displayName
          }
        ];

    var results = [];
    for (var i = 0; i < users.length; i++) {
      var u = users[i];
      if (!u || !u.userId || !u.email) continue;
      var userDeps = Object.assign({}, deps, { cfg: scopedCfg(deps.cfg, u) });
      try {
        var r = sendScheduledNotification(kind, userDeps);
        results.push({ userId: u.userId, status: r.status, reason: r.reason || '' });
      } catch (err) {
        results.push({ userId: u.userId, status: 'error', reason: String(err && err.message ? err.message : err) });
      }
    }
    return { kind: kind, userCount: results.length, results: results };
  }

  return {
    processIncomingMessage: processIncomingMessage,
    sendScheduledNotification: sendScheduledNotification,
    sendScheduledNotificationForAllUsers: sendScheduledNotificationForAllUsers
  };
})();

if (typeof module === 'object' && module.exports) {
  module.exports = Save365Core;
}
