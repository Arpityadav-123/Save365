/**
 * Save365 — Google Apps Script Time-Driven Trigger Entry Points
 *
 * Schedule (all times IST / Asia/Kolkata):
 *   - Daily ~10:30 AM IST:   sendDailyMorningReminder
 *   - Every 5 minutes:       checkEmailReplies
 *   - Daily ~9:00 PM IST:    sendEveningReminder (only if no deposit recorded today)
 *   - Sunday ~8:00 PM IST:   sendWeeklySummary
 *   - Daily ~8:30 PM IST:    sendMonthlySummaryIfLastDay (fires summary ONLY on last day of month)
 *
 * Timing Limitation:
 *   Google Apps Script time-driven triggers are NOT real-time cron; Google executes
 *   hourly/daily triggers within roughly ±15 minutes of the configured minute.
 *   Duplicate notifications are strictly prevented by the Supabase `notification_log`
 *   UNIQUE (user_id, notification_type, period_key) constraint.
 */

function getTodayIST_() {
  return Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
}

function isLastDayOfMonthIST_() {
  var tz = 'Asia/Kolkata';
  var now = new Date();
  var tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  return Utilities.formatDate(now, tz, 'MM') !== Utilities.formatDate(tomorrow, tz, 'MM');
}

function getOrCreateLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

function buildDeps_() {
  var cfg = Save365Config.load();
  if (!cfg.automationEnabled) {
    Logger.log('Save365 automation is OFF (SAVE365_AUTOMATION_ENABLED !== "true"). Skipping.');
    return null;
  }
  var check = Save365Config.validateRequired(cfg);
  if (!check.ok) {
    throw new Error('Missing required Script Properties: ' + check.missing.join(', '));
  }
  var db = Save365SupabaseClient.create(cfg);
  var authorizedUsers = Save365Config.resolveAuthorizedUsers(cfg, db);
  return {
    cfg: cfg,
    db: db,
    authorizedUsers: authorizedUsers,
    parser: Save365EmailParser,
    nvidia: Save365NvidiaClient,
    emailSvc: Save365EmailService,
    todayISO: getTodayIST_(),
    sendReplyFn: function (threadId, toEmail, subject, body) {
      if (threadId) {
        var thread = GmailApp.getThreadById(threadId);
        if (thread) {
          thread.reply(body);
          return;
        }
      }
      GmailApp.sendEmail(toEmail, subject, body);
    },
    sendNewEmailFn: function (toEmail, subject, body) {
      GmailApp.sendEmail(toEmail, subject, body);
      // Locate the freshly sent thread so replies map cleanly to suggested_amount
      Utilities.sleep(1000);
      var threads = GmailApp.search('in:sent subject:"' + subject.replace(/"/g, '') + '" newer_than:1d', 0, 1);
      if (threads && threads.length > 0) {
        var msgs = threads[0].getMessages();
        var last = msgs[msgs.length - 1];
        return {
          threadId: threads[0].getId(),
          messageId: last ? last.getId() : null,
          rfcMessageId: last ? (last.getHeader('Message-ID') || null) : null
        };
      }
      return { threadId: null, messageId: null, rfcMessageId: null };
    }
  };
}

function sendDailyMorningReminder() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return;
  try {
    var deps = buildDeps_();
    if (!deps) return;
    Logger.log(JSON.stringify(Save365Core.sendScheduledNotificationForAllUsers('daily_morning', deps)));
  } finally {
    lock.releaseLock();
  }
}

function sendEveningReminder() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return;
  try {
    var deps = buildDeps_();
    if (!deps) return;
    Logger.log(JSON.stringify(Save365Core.sendScheduledNotificationForAllUsers('daily_evening', deps)));
  } finally {
    lock.releaseLock();
  }
}

function sendWeeklySummary() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return;
  try {
    var deps = buildDeps_();
    if (!deps) return;
    Logger.log(JSON.stringify(Save365Core.sendScheduledNotificationForAllUsers('weekly_summary', deps)));
  } finally {
    lock.releaseLock();
  }
}

function sendMonthlySummaryIfLastDay() {
  if (!isLastDayOfMonthIST_()) return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return;
  try {
    var deps = buildDeps_();
    if (!deps) return;
    Logger.log(JSON.stringify(Save365Core.sendScheduledNotificationForAllUsers('monthly_summary', deps)));
  } finally {
    lock.releaseLock();
  }
}

function checkEmailReplies() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return;
  try {
    var deps = buildDeps_();
    if (!deps) return;
    var cfg = deps.cfg;
    var processedLabel = getOrCreateLabel_(cfg.processedLabel);
    var rejectedLabel = getOrCreateLabel_(cfg.rejectedLabel);
    // Narrow strictly to Save365 reminder/summary threads (ignores GitHub/Supabase/Cloudflare emails).
    // Do NOT exclude Save365/Processed threads — new replies arrive on the same thread!
    // Per-message idempotency is strictly enforced by processed_emails (user_id, gmail_message_id).
    var query = 'newer_than:2d subject:("Save365 Daily Reminder" OR "Save365 Evening Check-in" OR "Save365 Weekly Summary" OR "Save365 Monthly Summary")';
    var threads = GmailApp.search(query, 0, 20);
    var authorizedEmails = {};
    for (var u = 0; u < (deps.authorizedUsers || []).length; u++) {
      authorizedEmails[String(deps.authorizedUsers[u].email || '').toLowerCase()] = true;
    }
    var summary = { authorizedUsers: (deps.authorizedUsers || []).length, threadsFound: threads.length, repliesInspected: 0, outcomes: [] };

    for (var i = 0; i < threads.length; i++) {
      var thread = threads[i];
      var messages = thread.getMessages();
      var threadHadRejection = false;
      var threadHadReply = false;

      for (var j = 0; j < messages.length; j++) {
        var msg = messages[j];
        var fromHeader = msg.getFrom();
        var subject = String(msg.getSubject() || '').trim();
        var inReplyTo = msg.getHeader('In-Reply-To') || '';
        var parsedSender = Save365EmailParser.extractSenderEmail(fromHeader);

        // Skip our own initial outbound notification messages (no Re: and no In-Reply-To)
        // without needing extra `userinfo.email` OAuth scope.
        if (!/^re:/i.test(subject) && !inReplyTo && /^Save365 (Daily Reminder|Evening Check-in|Weekly Summary|Monthly Summary|Milestone Unlocked)/i.test(subject)) {
          continue;
        }

        threadHadReply = true;
        summary.repliesInspected += 1;

        var outcome = Save365Core.processIncomingMessage({
          gmailMessageId: msg.getId(),
          gmailThreadId: thread.getId(),
          fromHeader: fromHeader,
          authResultsHeader: msg.getHeader('Authentication-Results') || '',
          inReplyToHeader: inReplyTo,
          referencesHeader: msg.getHeader('References') || '',
          plainBody: msg.getPlainBody() || ''
        }, deps);

        summary.outcomes.push({
          status: outcome.status,
          reason: outcome.reason || outcome.action || '',
          senderMatchedAuthorized: Boolean(parsedSender && authorizedEmails[parsedSender]),
          hasInReplyTo: Boolean(inReplyTo),
          candidateAmounts: outcome.candidateAmounts || []
        });

        if (outcome.status === 'rejected') {
          threadHadRejection = true;
        }
      }

      if (threadHadRejection) {
        thread.addLabel(rejectedLabel);
      } else if (threadHadReply) {
        thread.addLabel(processedLabel);
      }
    }
    Logger.log(JSON.stringify(summary, null, 2));
  } finally {
    lock.releaseLock();
  }
}

/**
 * Run manually ONCE in Apps Script after setting NVIDIA_API_KEY in Script Properties.
 * Logs discovered lightweight multilingual models and probes live endpoint availability.
 */
function discoverAndPrintNvidiaModels() {
  var cfg = Save365Config.load();
  var result = Save365NvidiaClient.discoverNvidiaModels(cfg);
  Logger.log(JSON.stringify(result, null, 2));
  if (result.ok && result.selectedModel) {
    Logger.log('Recommended NVIDIA_MODEL Script Property: ' + result.selectedModel);
  }
  return result;
}

/**
 * Install all Save365 triggers cleanly (removes old Save365 triggers first).
 */
function installTriggers() {
  removeTriggers();

  ScriptApp.newTrigger('sendDailyMorningReminder')
    .timeBased()
    .inTimezone('Asia/Kolkata')
    .atHour(10)
    .nearMinute(30)
    .everyDays(1)
    .create();

  ScriptApp.newTrigger('checkEmailReplies')
    .timeBased()
    .everyMinutes(5)
    .create();

  ScriptApp.newTrigger('sendEveningReminder')
    .timeBased()
    .inTimezone('Asia/Kolkata')
    .atHour(21)
    .nearMinute(0)
    .everyDays(1)
    .create();

  ScriptApp.newTrigger('sendWeeklySummary')
    .timeBased()
    .inTimezone('Asia/Kolkata')
    .onWeekDay(ScriptApp.WeekDay.SUNDAY)
    .atHour(20)
    .nearMinute(0)
    .create();

  ScriptApp.newTrigger('sendMonthlySummaryIfLastDay')
    .timeBased()
    .inTimezone('Asia/Kolkata')
    .atHour(20)
    .nearMinute(30)
    .everyDays(1)
    .create();

  Logger.log('Save365 triggers installed.');
}

function removeTriggers() {
  var names = [
    'sendDailyMorningReminder',
    'checkEmailReplies',
    'sendEveningReminder',
    'sendWeeklySummary',
    'sendMonthlySummaryIfLastDay'
  ];
  var existing = ScriptApp.getProjectTriggers();
  for (var i = 0; i < existing.length; i++) {
    if (names.indexOf(existing[i].getHandlerFunction()) !== -1) {
      ScriptApp.deleteTrigger(existing[i]);
    }
  }
}
