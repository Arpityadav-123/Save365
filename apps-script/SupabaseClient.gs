/**
 * Save365 — Supabase Backend REST/RPC Client (Google Apps Script)
 *
 * Uses SUPABASE_SERVICE_ROLE_KEY strictly from Script Properties (NEVER frontend).
 * All email-driven deposits go through the atomic Postgres RPC `process_email_reply_tx`.
 * Never logs keys or Authorization headers.
 */
var Save365SupabaseClient = (function () {
  function create(cfg, fetchFn) {
    var httpFetch = fetchFn || (typeof UrlFetchApp !== 'undefined' ? UrlFetchApp.fetch : null);

    function headers(extra) {
      var h = {
        apikey: cfg.supabaseServiceRoleKey,
        Authorization: 'Bearer ' + cfg.supabaseServiceRoleKey,
        'Content-Type': 'application/json'
      };
      if (extra) {
        Object.keys(extra).forEach(function (k) { h[k] = extra[k]; });
      }
      return h;
    }

    function request(path, method, body, extraHeaders) {
      var opts = {
        method: method || 'get',
        headers: headers(extraHeaders),
        muteHttpExceptions: true
      };
      if (body !== undefined && body !== null) {
        opts.payload = JSON.stringify(body);
      }
      var res = httpFetch(cfg.supabaseUrl + path, opts);
      var code = res.getResponseCode();
      var text = res.getContentText() || '';
      var data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (_err) {
        data = { message: text };
      }
      if (code < 200 || code >= 300) {
        var errMsg = (data && (data.message || data.error || data.hint)) || ('HTTP ' + code);
        var err = new Error('Supabase request failed: ' + errMsg);
        err.status = code;
        err.payload = data;
        throw err;
      }
      return data;
    }

    function listProfiles() {
      var rows = request(
        '/rest/v1/profiles?select=user_id,display_name,email,preferred_mode,remind_daily_morning,remind_evening_nudge,remind_weekly_summary,remind_monthly_summary,remind_milestones',
        'get'
      );
      return Array.isArray(rows) ? rows : [];
    }

    function getReminderThreadOwner(gmailThreadId) {
      var rows = request(
        '/rest/v1/reminder_threads?gmail_thread_id=eq.' +
          encodeURIComponent(gmailThreadId) +
          '&select=user_id,gmail_thread_id,rfc_message_id,suggested_amount&limit=2',
        'get'
      );
      if (!Array.isArray(rows) || rows.length !== 1) return null;
      return rows[0];
    }

    function getProfileAndDeposits(userId) {
      var uid = encodeURIComponent(userId);
      var profiles = request('/rest/v1/profiles?user_id=eq.' + uid + '&select=*&limit=1', 'get');
      var deposits = request('/rest/v1/challenge_deposits?user_id=eq.' + uid + '&select=amount,deposit_date,source,created_at&order=deposit_date.desc', 'get');
      return {
        profile: (profiles && profiles[0]) || null,
        deposits: Array.isArray(deposits) ? deposits : []
      };
    }

    function getReminderThread(userId, gmailThreadId) {
      var rows = request(
        '/rest/v1/reminder_threads?user_id=eq.' +
          encodeURIComponent(userId) +
          '&gmail_thread_id=eq.' +
          encodeURIComponent(gmailThreadId) +
          '&select=*&limit=1',
        'get'
      );
      return (rows && rows[0]) || null;
    }

    function saveReminderThread(record) {
      return request('/rest/v1/reminder_threads', 'post', record, {
        Prefer: 'resolution=merge-duplicates,return=representation'
      });
    }

    function isEmailProcessed(userId, gmailMessageId) {
      var rows = request(
        '/rest/v1/processed_emails?user_id=eq.' +
          encodeURIComponent(userId) +
          '&gmail_message_id=eq.' +
          encodeURIComponent(gmailMessageId) +
          '&select=id,status&limit=1',
        'get'
      );
      return Boolean(rows && rows.length > 0);
    }

    function recordProcessedEmail(record) {
      return request('/rest/v1/processed_emails', 'post', record, {
        Prefer: 'resolution=ignore-duplicates,return=minimal'
      });
    }

    function createPendingEmailConfirmation(record) {
      return request('/rest/v1/pending_email_confirmations', 'post', record, {
        Prefer: 'resolution=ignore-duplicates,return=representation'
      });
    }

    function processEmailReplyTx(params) {
      return request('/rest/v1/rpc/process_email_reply_tx', 'post', {
        p_user_id: params.userId,
        p_gmail_message_id: params.gmailMessageId,
        p_gmail_thread_id: params.gmailThreadId,
        p_sender_email: params.senderEmail,
        p_amounts: params.amounts,
        p_deposit_date: params.depositDate,
        p_intent: params.intent,
        p_parser_source: params.parserSource,
        p_raw_snippet: params.rawSnippet,
        p_note: params.note
      });
    }

    function claimNotificationSlot(userId, notificationType, periodKey, milestonePct) {
      try {
        var rows = request('/rest/v1/notification_log', 'post', {
          user_id: userId,
          notification_type: notificationType,
          period_key: periodKey,
          milestone_pct: milestonePct || null,
          status: 'claimed'
        }, {
          Prefer: 'resolution=ignore-duplicates,return=representation'
        });
        return Array.isArray(rows) && rows.length > 0;
      } catch (_err) {
        return false;
      }
    }

    function markNotificationStatus(userId, notificationType, periodKey, status, detail) {
      return request(
        '/rest/v1/notification_log?user_id=eq.' +
          encodeURIComponent(userId) +
          '&notification_type=eq.' +
          encodeURIComponent(notificationType) +
          '&period_key=eq.' +
          encodeURIComponent(periodKey),
        'patch',
        { status: status, detail: String(detail || '').slice(0, 200) },
        { Prefer: 'return=minimal' }
      );
    }

    function logActivity(userId, actorSource, action, amount, detail) {
      return request('/rest/v1/activity_log', 'post', {
        user_id: userId,
        actor_source: actorSource,
        action: action,
        amount: amount || null,
        metadata: { detail: String(detail || '').slice(0, 300) }
      }, { Prefer: 'return=minimal' });
    }

    return {
      listProfiles: listProfiles,
      getReminderThreadOwner: getReminderThreadOwner,
      getProfileAndDeposits: getProfileAndDeposits,
      getReminderThread: getReminderThread,
      saveReminderThread: saveReminderThread,
      isEmailProcessed: isEmailProcessed,
      recordProcessedEmail: recordProcessedEmail,
      createPendingEmailConfirmation: createPendingEmailConfirmation,
      processEmailReplyTx: processEmailReplyTx,
      claimNotificationSlot: claimNotificationSlot,
      markNotificationStatus: markNotificationStatus,
      logActivity: logActivity
    };
  }

  return { create: create };
})();

if (typeof module === 'object' && module.exports) {
  module.exports = Save365SupabaseClient;
}
