/* Save365 Deterministic Domain Logic
 * Shared cleanly between browser (window.Save365Domain) and Node tests (module.exports).
 * All calculations, validations, streaks, milestones, and suggestions live here — NEVER in AI.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.Save365Domain = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MIN_AMOUNT = 1;
  const MAX_AMOUNT = 365;
  const TARGET_TOTAL = (MAX_AMOUNT * (MAX_AMOUNT + 1)) / 2; // 66795
  const MILESTONES = Object.freeze([10, 25, 50, 75, 100]);
  const VALID_SOURCES = Object.freeze(['website', 'email']);
  const VALID_MODES = Object.freeze(['sequential', 'random', 'manual']);
  const DEFAULT_TIMEZONE = 'Asia/Kolkata';

  const DEFAULT_SETTINGS = Object.freeze({
    displayName: 'Arpit',
    email: 'arpit.demo@example.com',
    challengeStartDate: '2026-12-18',
    preferredMode: 'sequential',
    timezone: DEFAULT_TIMEZONE,
    reminders: Object.freeze({
      dailyMorning: true,     // 10:30 AM IST
      eveningNudge: true,     // 9:00 PM IST (only if no deposit today)
      weeklySummary: true,    // Sunday 8:00 PM IST
      monthlySummary: true,   // Month-end 8:30 PM IST
      milestones: true        // 10%, 25%, 50%, 75%, 100%
    })
  });

  /**
   * Format an integer rupee amount using Indian numbering (e.g. ₹66,795).
   */
  function formatINR(amount) {
    const num = Number(amount);
    if (!Number.isFinite(num)) return '₹0';
    return '₹' + Math.round(num).toLocaleString('en-IN');
  }

  /**
   * Format a Date object into YYYY-MM-DD in the given IANA timezone (defaults to Asia/Kolkata).
   */
  function getTodayISO(timeZone, nowDate) {
    const tz = timeZone || DEFAULT_TIMEZONE;
    const d = nowDate instanceof Date ? nowDate : new Date();
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).formatToParts(d);
      const y = parts.find((p) => p.type === 'year').value;
      const m = parts.find((p) => p.type === 'month').value;
      const day = parts.find((p) => p.type === 'day').value;
      return `${y}-${m}-${day}`;
    } catch (_err) {
      return d.toISOString().slice(0, 10);
    }
  }

  /**
   * Add integer days to a YYYY-MM-DD string (UTC calendar arithmetic, DST-safe).
   */
  function addDaysISO(dateISO, deltaDays) {
    if (!isValidDateISO(dateISO)) return dateISO;
    const [y, m, d] = dateISO.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
    return dt.toISOString().slice(0, 10);
  }

  /**
   * Validate a YYYY-MM-DD date string strictly.
   */
  function isValidDateISO(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return false;
    }
    const [y, m, d] = value.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return (
      dt.getUTCFullYear() === y &&
      dt.getUTCMonth() === m - 1 &&
      dt.getUTCDate() === d
    );
  }

  /**
   * Validate an email address strictly for settings/auth UI.
   */
  function isValidEmail(email) {
    if (typeof email !== 'string') return false;
    const trimmed = email.trim();
    if (trimmed.length < 5 || trimmed.length > 254) return false;
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
  }

  /**
   * Validate a single challenge deposit amount.
   * Returns { ok: boolean, amount?: number, code?: string, error?: string }.
   */
  function validateDepositAmount(rawAmount, completedAmountsSet, options) {
    const opts = options || {};
    const num = typeof rawAmount === 'number' ? rawAmount : Number(String(rawAmount).trim());
    if (!Number.isFinite(num) || !Number.isInteger(num)) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT',
        error: 'Please enter a whole rupee amount between ₹1 and ₹365.'
      };
    }
    if (num < MIN_AMOUNT || num > MAX_AMOUNT) {
      return {
        ok: false,
        code: 'OUT_OF_RANGE',
        error: `Amount ₹${num} is outside the ₹${MIN_AMOUNT}–₹${MAX_AMOUNT} challenge range.`
      };
    }
    if (!opts.allowCompleted && completedAmountsSet && completedAmountsSet.has(num)) {
      return {
        ok: false,
        code: 'ALREADY_COMPLETED',
        error: `₹${num} is already completed. Each challenge amount can only be saved once.`
      };
    }
    return { ok: true, amount: num };
  }

  /**
   * Validate source label.
   */
  function normalizeSource(source) {
    const s = String(source || 'website').toLowerCase().trim();
    return VALID_SOURCES.includes(s) ? s : 'website';
  }

  /**
   * Escape HTML special characters to safely render untrusted text (e.g. email notes).
   */
  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Return sorted array of pending amounts between MIN_AMOUNT and MAX_AMOUNT.
   */
  function getPendingAmounts(deposits, maxAmountCap) {
    const completed = new Set((deposits || []).map((d) => Number(d.amount)));
    const cap =
      typeof maxAmountCap === 'number' && maxAmountCap >= MIN_AMOUNT
        ? Math.min(MAX_AMOUNT, Math.floor(maxAmountCap))
        : MAX_AMOUNT;
    const pending = [];
    for (let i = MIN_AMOUNT; i <= cap; i++) {
      if (!completed.has(i)) pending.push(i);
    }
    return pending;
  }

  /**
   * Suggest a pending challenge amount using sequential, random, or manual mode.
   * For random mode, callers may pass an optional rng() returning [0, 1).
   */
  function suggestAmount(deposits, mode, options) {
    const opts = options || {};
    const maxCap = opts.maxAmount;
    const exclude = opts.excludeAmount != null ? Number(opts.excludeAmount) : null;
    let pending = getPendingAmounts(deposits, maxCap);
    if (pending.length === 0) return null;

    if (exclude !== null && pending.length > 1) {
      pending = pending.filter((a) => a !== exclude);
    }

    const normalizedMode = VALID_MODES.includes(mode) ? mode : 'sequential';
    if (normalizedMode === 'random') {
      const rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
      const idx = Math.floor(rng() * pending.length);
      return pending[Math.max(0, Math.min(pending.length - 1, idx))];
    }
    // Both sequential and manual default suggestion highlight the smallest pending amount
    return pending[0];
  }

  /**
   * Compute consecutive daily savings streak ending today (or yesterday if today has no deposit yet).
   */
  function calculateStreak(deposits, todayISO) {
    const uniqueDates = new Set(
      (deposits || [])
        .map((d) => d.deposit_date || d.date)
        .filter(isValidDateISO)
    );
    if (uniqueDates.size === 0) {
      return { current: 0, longest: 0, savedToday: false };
    }

    const refToday = isValidDateISO(todayISO) ? todayISO : getTodayISO();
    const savedToday = uniqueDates.has(refToday);
    let current = 0;
    let cursor = savedToday ? refToday : addDaysISO(refToday, -1);

    while (uniqueDates.has(cursor)) {
      current += 1;
      cursor = addDaysISO(cursor, -1);
    }

    // Calculate longest streak across all recorded dates
    const sorted = Array.from(uniqueDates).sort();
    let longest = 0;
    let run = 0;
    for (let i = 0; i < sorted.length; i++) {
      if (i === 0) {
        run = 1;
      } else if (addDaysISO(sorted[i - 1], 1) === sorted[i]) {
        run += 1;
      } else {
        run = 1;
      }
      if (run > longest) longest = run;
    }

    return { current, longest, savedToday };
  }

  /**
   * Determine which milestone percentages are reached by progressPct.
   */
  function getReachedMilestones(progressPct) {
    const pct = Number(progressPct) || 0;
    return MILESTONES.filter((m) => pct + 1e-9 >= m);
  }

  /**
   * Detect milestones newly crossed between previous and next progress percentages.
   */
  function getNewlyCrossedMilestones(prevTotal, nextTotal) {
    const prevPct = (Number(prevTotal || 0) / TARGET_TOTAL) * 100;
    const nextPct = (Number(nextTotal || 0) / TARGET_TOTAL) * 100;
    return MILESTONES.filter((m) => prevPct + 1e-9 < m && nextPct + 1e-9 >= m);
  }

  /**
   * Compute full deterministic savings statistics from deposit records.
   */
  function calculateStats(deposits, todayISO) {
    const refToday = isValidDateISO(todayISO) ? todayISO : getTodayISO();
    const seen = new Set();
    let totalSaved = 0;
    let todayTotal = 0;
    let todayCount = 0;

    // 7-day rolling window (today and previous 6 days)
    const weekStartISO = addDaysISO(refToday, -6);
    const monthPrefix = refToday.slice(0, 7);
    let weekTotal = 0;
    let weekCount = 0;
    let monthTotal = 0;
    let monthCount = 0;
    let websiteCount = 0;
    let emailCount = 0;

    for (const d of deposits || []) {
      const amount = Number(d.amount);
      if (!Number.isInteger(amount) || amount < MIN_AMOUNT || amount > MAX_AMOUNT) continue;
      if (seen.has(amount)) continue; // Defensive deduplication
      seen.add(amount);
      totalSaved += amount;

      const dateStr = d.deposit_date || d.date || '';
      if (dateStr === refToday) {
        todayTotal += amount;
        todayCount += 1;
      }
      if (dateStr >= weekStartISO && dateStr <= refToday) {
        weekTotal += amount;
        weekCount += 1;
      }
      if (dateStr.slice(0, 7) === monthPrefix) {
        monthTotal += amount;
        monthCount += 1;
      }

      const src = normalizeSource(d.source);
      if (src === 'email') emailCount += 1;
      else websiteCount += 1;
    }

    const completedCount = seen.size;
    const pendingCount = MAX_AMOUNT - completedCount;
    const remaining = TARGET_TOTAL - totalSaved;
    const progressPct = Number(((totalSaved / TARGET_TOTAL) * 100).toFixed(2));
    const countProgressPct = Number(((completedCount / MAX_AMOUNT) * 100).toFixed(2));
    const streak = calculateStreak(deposits, refToday);
    const reachedMilestones = getReachedMilestones(progressPct);
    const nextMilestone = MILESTONES.find((m) => m > progressPct + 1e-9) || null;

    return {
      targetTotal: TARGET_TOTAL,
      totalSaved,
      remaining,
      completedCount,
      pendingCount,
      progressPct,
      countProgressPct,
      dailyStreak: streak.current,
      longestStreak: streak.longest,
      savedToday: streak.savedToday,
      todayTotal,
      todayCount,
      weekTotal,
      weekCount,
      monthTotal,
      monthCount,
      websiteCount,
      emailCount,
      reachedMilestones,
      nextMilestone,
      todayISO: refToday
    };
  }

  /**
   * Group deposits by date (descending) for the History screen.
   */
  function groupDepositsByDate(deposits) {
    const map = new Map();
    for (const d of deposits || []) {
      const dateStr = d.deposit_date || d.date || 'unknown';
      if (!map.has(dateStr)) {
        map.set(dateStr, { date: dateStr, total: 0, items: [] });
      }
      const group = map.get(dateStr);
      group.total += Number(d.amount) || 0;
      group.items.push(d);
    }

    const groups = Array.from(map.values());
    groups.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    for (const g of groups) {
      g.items.sort((a, b) => {
        const ta = String(a.created_at || '');
        const tb = String(b.created_at || '');
        if (ta !== tb) return ta < tb ? 1 : -1;
        return Number(b.amount) - Number(a.amount);
      });
    }
    return groups;
  }

  /**
   * Build a calendar month matrix (Sunday-first) with daily savings totals and counts.
   */
  function buildCalendarMonth(deposits, year, monthZeroIndexed, todayISO) {
    const refToday = isValidDateISO(todayISO) ? todayISO : getTodayISO();
    const byDate = new Map();
    for (const d of deposits || []) {
      const dateStr = d.deposit_date || d.date;
      if (!isValidDateISO(dateStr)) continue;
      if (!byDate.has(dateStr)) {
        byDate.set(dateStr, { total: 0, count: 0, amounts: [] });
      }
      const entry = byDate.get(dateStr);
      entry.total += Number(d.amount) || 0;
      entry.count += 1;
      entry.amounts.push(Number(d.amount));
    }

    const firstDay = new Date(Date.UTC(year, monthZeroIndexed, 1));
    const startWeekday = firstDay.getUTCDay(); // 0=Sun..6=Sat
    const daysInMonth = new Date(Date.UTC(year, monthZeroIndexed + 1, 0)).getUTCDate();

    const cells = [];
    for (let i = 0; i < startWeekday; i++) {
      cells.push({ empty: true });
    }

    let monthTotal = 0;
    let activeDays = 0;
    for (let day = 1; day <= daysInMonth; day++) {
      const mm = String(monthZeroIndexed + 1).padStart(2, '0');
      const dd = String(day).padStart(2, '0');
      const iso = `${year}-${mm}-${dd}`;
      const info = byDate.get(iso) || { total: 0, count: 0, amounts: [] };
      if (info.count > 0) {
        activeDays += 1;
        monthTotal += info.total;
      }
      let level = 0;
      if (info.total >= 300) level = 4;
      else if (info.total >= 150) level = 3;
      else if (info.total >= 50) level = 2;
      else if (info.total > 0) level = 1;

      cells.push({
        empty: false,
        day,
        iso,
        isToday: iso === refToday,
        total: info.total,
        count: info.count,
        amounts: info.amounts.slice().sort((a, b) => a - b),
        level
      });
    }

    const monthLabel = new Intl.DateTimeFormat('en-IN', {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC'
    }).format(firstDay);

    return {
      year,
      month: monthZeroIndexed,
      label: monthLabel,
      monthTotal,
      activeDays,
      cells
    };
  }

  /**
   * Build synthetic demo deposits relative to todayISO so calendar, streak, and history look alive.
   */
  function createSyntheticDemoData(todayISO) {
    const today = isValidDateISO(todayISO) ? todayISO : getTodayISO();
    const d = (offset, amount, source, note, timeSuffix) => {
      const date = addDaysISO(today, offset);
      return {
        id: `demo-${date}-${amount}`,
        amount,
        deposit_date: date,
        source,
        note: note || '',
        idempotency_key: `seed-${date}-${amount}`,
        created_at: `${date}T${timeSuffix || '05:15:00.000Z'}`
      };
    };

    const deposits = [
      d(-7, 1, 'website', 'Day 1 kickoff', '05:05:00.000Z'),
      d(-6, 2, 'email', 'Morning reply: Done', '05:12:00.000Z'),
      d(-5, 3, 'website', 'Quick morning deposit', '04:40:00.000Z'),
      d(-4, 15, 'email', 'Aaj 15 rupaye save kiye', '05:25:00.000Z'),
      d(-3, 12, 'email', 'Saved 12 and 35 today', '06:10:00.000Z'),
      d(-3, 35, 'email', 'Saved 12 and 35 today', '06:10:01.000Z'),
      d(-2, 23, 'email', 'Today savings 23 rs.', '05:18:00.000Z'),
      d(-2, 50, 'website', 'Bonus deposit', '13:40:00.000Z'),
      d(-1, 48, 'website', 'Evening deposit', '14:20:00.000Z'),
      d(-1, 100, 'website', 'Weekend top-up', '15:05:00.000Z'),
      d(0, 20, 'website', 'Synthetic demo entry', '04:50:00.000Z')
    ];

    const activityLog = [
      {
        id: 'act-1',
        actor_source: 'website',
        action: 'deposit_recorded',
        amount: 20,
        detail: 'Recorded ₹20 on Website (synthetic demo).',
        created_at: `${today}T04:50:00.000Z`
      },
      {
        id: 'act-2',
        actor_source: 'email',
        action: 'deposit_recorded',
        amount: 23,
        detail: 'Parsed email reply "Today savings 23 rs." (synthetic demo).',
        created_at: `${addDaysISO(today, -2)}T05:18:00.000Z`
      },
      {
        id: 'act-3',
        actor_source: 'system',
        action: 'reminder_sent',
        amount: 4,
        detail: 'Simulated 10:30 AM IST daily reminder suggesting ₹4.',
        created_at: `${today}T05:00:00.000Z`
      }
    ];

    const settings = {
      displayName: DEFAULT_SETTINGS.displayName,
      email: DEFAULT_SETTINGS.email,
      challengeStartDate: addDaysISO(today, -7),
      preferredMode: DEFAULT_SETTINGS.preferredMode,
      timezone: DEFAULT_TIMEZONE,
      reminders: Object.assign({}, DEFAULT_SETTINGS.reminders)
    };

    return { deposits, settings, activityLog };
  }

  /**
   * Generate a lightweight UUID/idempotency key in browser or Node.
   */
  function generateId(prefix) {
    const p = prefix ? prefix + '-' : '';
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return p + crypto.randomUUID();
    }
    return p + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  /**
   * Export deposits as CSV (safe formula-injection neutralization).
   */
  function depositsToCsv(deposits) {
    const sanitizeCell = (val) => {
      let s = String(val == null ? '' : val);
      if (/^[=+\-@\t\r]/.test(s)) {
        s = "'" + s;
      }
      if (/[",\n\r]/.test(s)) {
        s = '"' + s.replace(/"/g, '""') + '"';
      }
      return s;
    };
    const header = ['date', 'amount_inr', 'source', 'note', 'created_at'].join(',');
    const rows = (deposits || [])
      .slice()
      .sort((a, b) => (a.deposit_date < b.deposit_date ? 1 : a.deposit_date > b.deposit_date ? -1 : b.amount - a.amount))
      .map((d) =>
        [
          sanitizeCell(d.deposit_date || d.date),
          sanitizeCell(d.amount),
          sanitizeCell(normalizeSource(d.source)),
          sanitizeCell(d.note || ''),
          sanitizeCell(d.created_at || '')
        ].join(',')
      );
    return [header].concat(rows).join('\n');
  }

  return {
    MIN_AMOUNT,
    MAX_AMOUNT,
    TARGET_TOTAL,
    MILESTONES,
    VALID_SOURCES,
    VALID_MODES,
    DEFAULT_TIMEZONE,
    DEFAULT_SETTINGS,
    formatINR,
    getTodayISO,
    addDaysISO,
    isValidDateISO,
    isValidEmail,
    validateDepositAmount,
    normalizeSource,
    escapeHtml,
    getPendingAmounts,
    suggestAmount,
    calculateStreak,
    getReachedMilestones,
    getNewlyCrossedMilestones,
    calculateStats,
    groupDepositsByDate,
    buildCalendarMonth,
    createSyntheticDemoData,
    generateId,
    depositsToCsv
  };
});
