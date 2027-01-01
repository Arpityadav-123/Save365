/**
 * Save365 — Email Formatting & Deterministic Stats Helpers (Apps Script)
 * Produces clean plain-text + escaped HTML messages matching the Save365 spec.
 */
var Save365EmailService = (function () {
  var TARGET_TOTAL = 66795;
  var MILESTONES = [10, 25, 50, 75, 100];

  function formatINR(amount) {
    var n = Math.round(Number(amount) || 0);
    return '₹' + n.toLocaleString('en-IN');
  }

  function computeStats(deposits, todayISO) {
    var seen = {};
    var totalSaved = 0;
    var todayTotal = 0;
    var todayCount = 0;
    var dateMap = {};
    var weekStart = shiftDateISO(todayISO, -6);
    var monthPrefix = String(todayISO || '').slice(0, 7);
    var weekTotal = 0;
    var monthTotal = 0;

    for (var i = 0; i < (deposits || []).length; i++) {
      var d = deposits[i];
      var amt = Number(d.amount);
      if (!isFinite(amt) || Math.floor(amt) !== amt || amt < 1 || amt > 365 || seen[amt]) continue;
      seen[amt] = true;
      totalSaved += amt;
      var dt = String(d.deposit_date || '');
      if (dt) dateMap[dt] = true;
      if (dt === todayISO) {
        todayTotal += amt;
        todayCount += 1;
      }
      if (dt >= weekStart && dt <= todayISO) weekTotal += amt;
      if (dt.slice(0, 7) === monthPrefix) monthTotal += amt;
    }

    var completedCount = Object.keys(seen).length;
    var streak = 0;
    var cursor = dateMap[todayISO] ? todayISO : shiftDateISO(todayISO, -1);
    while (dateMap[cursor]) {
      streak += 1;
      cursor = shiftDateISO(cursor, -1);
    }

    var pending = [];
    for (var a = 1; a <= 365; a++) {
      if (!seen[a]) pending.push(a);
    }

    return {
      targetTotal: TARGET_TOTAL,
      totalSaved: totalSaved,
      remaining: TARGET_TOTAL - totalSaved,
      completedCount: completedCount,
      pendingCount: 365 - completedCount,
      progressPct: Number(((totalSaved / TARGET_TOTAL) * 100).toFixed(2)),
      dailyStreak: streak,
      todayTotal: todayTotal,
      todayCount: todayCount,
      weekTotal: weekTotal,
      monthTotal: monthTotal,
      pendingAmounts: pending
    };
  }

  function shiftDateISO(dateISO, deltaDays) {
    var parts = String(dateISO).split('-').map(Number);
    var dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + deltaDays));
    return dt.toISOString().slice(0, 10);
  }

  function suggestPending(stats, mode, maxCap, rngFn) {
    var list = (stats.pendingAmounts || []).filter(function (a) {
      return maxCap ? a <= maxCap : true;
    });
    if (list.length === 0) return null;
    if (mode === 'random') {
      var rng = rngFn || Math.random;
      return list[Math.floor(rng() * list.length)];
    }
    return list[0];
  }

  function buildMorningReminderEmail(name, suggestedAmount, stats, motivationLine, webAppUrl, replyToken) {
    var safeName = String(name || 'Saver');
    var subject = 'Save365 Daily Reminder — Suggesting ' + formatINR(suggestedAmount);
    var lines = [
      'Good morning, ' + safeName + '! \uD83D\uDCB0',
      '',
      "Today's suggested saving is " + formatINR(suggestedAmount) + '.',
      '',
      'You can also choose any pending amount.',
      '',
      'Total saved: ' + formatINR(stats.totalSaved),
      'Remaining: ' + formatINR(stats.remaining),
      'Completed: ' + stats.completedCount + '/365 (' + stats.progressPct.toFixed(2) + '%)',
      'Streak: ' + stats.dailyStreak + (stats.dailyStreak === 1 ? ' day' : ' days'),
      '',
      motivationLine || 'Small steps every day build a big habit.',
      '',
      'Simply reply with the amount you saved today (for example: "Today saved 23 rupees", "Aaj 48 rupaye save kiye", or "Done").'
    ];
    if (webAppUrl) lines.push('', 'Open Save365: ' + webAppUrl);
    if (replyToken) lines.push('', 'Reply Ref: ' + replyToken);
    return {
      subject: subject,
      body: lines.join('\n')
    };
  }

  function buildConfirmationEmail(name, recordedAmounts, stats, newlyCrossedMilestones, webAppUrl) {
    var formatted = recordedAmounts.map(formatINR).join(', ');
    var subject = 'Save365 Confirmed — Saved ' + formatted;
    var lines = [
      'Awesome work, ' + String(name || 'Saver') + '! \u2705',
      '',
      'Recorded ' + formatted + ' in Save365.',
      '',
      'Total saved: ' + formatINR(stats.totalSaved),
      'Remaining: ' + formatINR(stats.remaining),
      'Completed: ' + stats.completedCount + '/365 (' + stats.progressPct.toFixed(2) + '%)',
      'Streak: ' + stats.dailyStreak + (stats.dailyStreak === 1 ? ' day' : ' days')
    ];
    if (newlyCrossedMilestones && newlyCrossedMilestones.length > 0) {
      lines.push('', 'Milestone reached: ' + newlyCrossedMilestones.join('%, ') + '%! \uD83C\uDF89');
    }
    if (webAppUrl) lines.push('', 'View board: ' + webAppUrl);
    return { subject: subject, body: lines.join('\n') };
  }

  function buildClarificationEmail(name, message) {
    return {
      subject: 'Save365 — Could you clarify your reply?',
      body: [
        'Hi ' + String(name || 'Saver') + ',',
        '',
        message,
        '',
        'No deposit was recorded. Reply with a pending whole rupee amount between ₹1 and ₹365 (e.g., "Saved 23 today" or "Done").'
      ].join('\n')
    };
  }

  function buildEveningReminderEmail(name, suggestedAmount, stats, replyToken) {
    var lines = [
      'Hi ' + String(name || 'Saver') + ',',
      '',
      'No savings were recorded today yet. Suggested amount: ' + formatINR(suggestedAmount) + '.',
      '',
      'Total saved: ' + formatINR(stats.totalSaved),
      'Remaining: ' + formatINR(stats.remaining),
      'Completed: ' + stats.completedCount + '/365',
      '',
      'Reply with the amount you saved, or "Done" to save ' + formatINR(suggestedAmount) + '.'
    ];
    if (replyToken) lines.push('', 'Reply Ref: ' + replyToken);
    return {
      subject: 'Save365 Evening Check-in — Still time to save today',
      body: lines.join('\n')
    };
  }

  function buildSummaryEmail(name, kind, stats, motivationLine) {
    var title = kind === 'monthly_summary' ? 'Monthly' : 'Weekly';
    var periodTotal = kind === 'monthly_summary' ? stats.monthTotal : stats.weekTotal;
    return {
      subject: 'Save365 ' + title + ' Summary — ' + formatINR(stats.totalSaved) + ' total',
      body: [
        'Hi ' + String(name || 'Saver') + ',',
        '',
        'Here is your Save365 ' + title.toLowerCase() + ' progress summary:',
        '',
        title + ' saved: ' + formatINR(periodTotal),
        'Total saved: ' + formatINR(stats.totalSaved),
        'Remaining: ' + formatINR(stats.remaining),
        'Completed: ' + stats.completedCount + '/365 (' + stats.progressPct.toFixed(2) + '%)',
        'Current streak: ' + stats.dailyStreak + (stats.dailyStreak === 1 ? ' day' : ' days'),
        '',
        motivationLine || 'Keep going!'
      ].join('\n')
    };
  }

  function buildMilestoneEmail(name, milestonePct, stats) {
    return {
      subject: 'Save365 Milestone Unlocked — ' + milestonePct + '%!',
      body: [
        'Congratulations, ' + String(name || 'Saver') + '! 🎉',
        '',
        'You have reached ' + milestonePct + '% of your ₹66,795 Save365 challenge!',
        '',
        'Total saved: ' + formatINR(stats.totalSaved),
        'Remaining: ' + formatINR(stats.remaining),
        'Completed: ' + stats.completedCount + '/365'
      ].join('\n')
    };
  }

  return {
    TARGET_TOTAL: TARGET_TOTAL,
    MILESTONES: MILESTONES,
    formatINR: formatINR,
    computeStats: computeStats,
    shiftDateISO: shiftDateISO,
    suggestPending: suggestPending,
    buildMorningReminderEmail: buildMorningReminderEmail,
    buildConfirmationEmail: buildConfirmationEmail,
    buildClarificationEmail: buildClarificationEmail,
    buildEveningReminderEmail: buildEveningReminderEmail,
    buildSummaryEmail: buildSummaryEmail,
    buildMilestoneEmail: buildMilestoneEmail
  };
})();

if (typeof module === 'object' && module.exports) {
  module.exports = Save365EmailService;
}
