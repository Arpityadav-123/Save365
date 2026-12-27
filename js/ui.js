/* Save365 DOM Renderer — Pure view helpers with strict HTML escaping. */
(function (root) {
  'use strict';

  const D = root.Save365Domain;

  function formatDisplayDate(iso) {
    if (!D.isValidDateISO(iso)) return iso || 'Unknown date';
    const [y, m, d] = iso.split('-').map(Number);
    return new Intl.DateTimeFormat('en-IN', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC'
    }).format(new Date(Date.UTC(y, m - 1, d)));
  }

  function formatShortTime(isoTimestamp) {
    if (!isoTimestamp) return '';
    const dt = new Date(isoTimestamp);
    if (Number.isNaN(dt.getTime())) return '';
    return new Intl.DateTimeFormat('en-IN', {
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'Asia/Kolkata'
    }).format(dt);
  }

  function renderStats(stats) {
    document.getElementById('stat-total').textContent = D.formatINR(stats.totalSaved);
    document.getElementById('stat-target').textContent = `of ${D.formatINR(stats.targetTotal)} target`;
    document.getElementById('stat-remaining').textContent = D.formatINR(stats.remaining);
    document.getElementById('stat-pct').textContent = `${stats.progressPct.toFixed(1)}% complete`;
    document.getElementById('stat-completed').textContent = `${stats.completedCount} / ${D.MAX_AMOUNT}`;
    document.getElementById('stat-pending').textContent = `${stats.pendingCount} pending`;
    document.getElementById('stat-streak').textContent = `${stats.dailyStreak} ${stats.dailyStreak === 1 ? 'day' : 'days'}`;
    document.getElementById('stat-today').textContent =
      stats.todayCount > 0
        ? `Today: ${D.formatINR(stats.todayTotal)} (${stats.todayCount})`
        : 'Today: ₹0';

    document.getElementById('progress-label').textContent = `${stats.progressPct.toFixed(2)}%`;
    const clamped = Math.max(0, Math.min(100, stats.progressPct));
    document.getElementById('progress-fill').style.width = `${clamped}%`;
    document.getElementById('progress-bar').setAttribute('aria-valuenow', String(clamped));

    const mRow = document.getElementById('milestone-row');
    mRow.innerHTML = D.MILESTONES.map((m) => {
      const reached = stats.reachedMilestones.includes(m);
      return `<span class="milestone-chip ${reached ? 'is-reached' : ''}">${m}%</span>`;
    }).join('');
  }

  function renderSuggested(suggestedAmount, mode, stats) {
    const pills = document.querySelectorAll('.mode-pills .pill');
    pills.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.mode === mode);
    });

    const amtEl = document.getElementById('suggested-amount');
    const capEl = document.getElementById('suggested-caption');
    const completeBtn = document.getElementById('complete-suggested-btn');
    const rerollBtn = document.getElementById('reroll-btn');

    if (suggestedAmount == null || stats.pendingCount === 0) {
      amtEl.textContent = 'Done!';
      capEl.textContent = 'All 365 amounts completed — ₹66,795 achieved!';
      completeBtn.disabled = true;
      rerollBtn.disabled = true;
      return;
    }

    amtEl.textContent = D.formatINR(suggestedAmount);
    completeBtn.disabled = false;
    rerollBtn.disabled = stats.pendingCount <= 1;

    if (mode === 'random') {
      capEl.textContent = 'Random pending amount selected for today.';
    } else if (mode === 'manual') {
      capEl.textContent = 'Pick any tile below, or enter an amount manually.';
    } else {
      capEl.textContent = 'Next smallest pending amount (sequential mode).';
    }
  }

  function renderCalendar(calData, selectedISO) {
    document.getElementById('calendar-month-label').textContent = calData.label;
    document.getElementById('calendar-summary').textContent =
      `${calData.activeDays} active ${calData.activeDays === 1 ? 'day' : 'days'} · ${D.formatINR(calData.monthTotal)}`;

    const grid = document.getElementById('calendar-grid');
    grid.innerHTML = calData.cells
      .map((cell) => {
        if (cell.empty) {
          return '<div class="cal-cell cal-cell-empty" aria-hidden="true"></div>';
        }
        const classes = ['cal-cell'];
        if (cell.level > 0) classes.push(`cal-level-${cell.level}`);
        if (cell.isToday) classes.push('is-today');
        if (cell.iso === selectedISO) classes.push('is-selected');
        const label =
          cell.count > 0
            ? `${formatDisplayDate(cell.iso)}: ${D.formatINR(cell.total)} across ${cell.count} deposits`
            : `${formatDisplayDate(cell.iso)}: No deposit`;
        return `<button type="button" class="${classes.join(' ')}" data-cal-date="${D.escapeHtml(cell.iso)}" aria-label="${D.escapeHtml(label)}">
          <span class="cal-day-num">${cell.day}</span>
          <span class="cal-day-amt">${cell.total > 0 ? '₹' + cell.total : ''}</span>
        </button>`;
      })
      .join('');

    const detail = document.getElementById('calendar-day-detail');
    if (!selectedISO) {
      detail.textContent = 'Tap any day to see saved amounts.';
      return;
    }
    const found = calData.cells.find((c) => !c.empty && c.iso === selectedISO);
    if (!found) {
      detail.textContent = `${formatDisplayDate(selectedISO)}: No deposits recorded.`;
      return;
    }
    if (found.count === 0) {
      detail.textContent = `${formatDisplayDate(found.iso)}: No deposits recorded.`;
    } else {
      const list = found.amounts.map((a) => D.formatINR(a)).join(', ');
      detail.textContent = `${formatDisplayDate(found.iso)} — ${D.formatINR(found.total)} (${list})`;
    }
  }

  function renderBoard(deposits, suggestedAmount, filter) {
    const completedMap = new Map();
    for (const d of deposits) {
      completedMap.set(Number(d.amount), d);
    }

    document.querySelectorAll('.filter-pills .pill').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.filter === filter);
    });

    const board = document.getElementById('challenge-board');
    const htmlParts = [];
    for (let amt = D.MIN_AMOUNT; amt <= D.MAX_AMOUNT; amt++) {
      const dep = completedMap.get(amt);
      const isDone = Boolean(dep);
      if (filter === 'pending' && isDone) continue;
      if (filter === 'completed' && !isDone) continue;

      const isSuggested = !isDone && amt === suggestedAmount;
      const cls = ['tile'];
      if (isDone) cls.push('is-completed');
      else if (isSuggested) cls.push('is-suggested');

      const label = isDone
        ? `₹${amt} completed on ${dep.deposit_date} via ${dep.source}`
        : isSuggested
          ? `₹${amt} suggested pending amount`
          : `₹${amt} pending — click to save`;
      htmlParts.push(
        `<button type="button" class="${cls.join(' ')}" data-amount="${amt}" role="listitem" aria-label="${D.escapeHtml(label)}">₹${amt}</button>`
      );
    }
    board.innerHTML =
      htmlParts.length > 0
        ? htmlParts.join('')
        : '<p class="muted small">No amounts match this filter.</p>';
  }

  function renderTileInspector(deposit) {
    const el = document.getElementById('tile-inspector');
    if (!deposit) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    const srcLabel = D.normalizeSource(deposit.source) === 'email' ? 'Email' : 'Website';
    const notePart = deposit.note ? ` · ${D.escapeHtml(deposit.note)}` : '';
    el.classList.remove('hidden');
    el.innerHTML = `<div>
      <strong>${D.formatINR(deposit.amount)} completed</strong> on ${D.escapeHtml(formatDisplayDate(deposit.deposit_date))}
      <span class="badge badge-source ${srcLabel === 'Email' ? 'badge-email' : 'badge-website'}">${srcLabel}</span>${notePart}
    </div>
    <div class="history-item-actions">
      <button type="button" class="btn btn-secondary btn-sm" data-inspect-edit="${D.escapeHtml(deposit.id)}">Edit</button>
      <button type="button" class="btn btn-danger-outline btn-sm" data-inspect-undo="${D.escapeHtml(deposit.id)}">Undo</button>
      <button type="button" class="btn btn-ghost btn-sm" data-inspect-close="true">Close</button>
    </div>`;
  }

  function renderHistory(deposits, sourceFilter) {
    const filtered =
      sourceFilter === 'all'
        ? deposits
        : deposits.filter((d) => D.normalizeSource(d.source) === sourceFilter);
    const groups = D.groupDepositsByDate(filtered);
    const container = document.getElementById('history-list');

    if (groups.length === 0) {
      container.innerHTML =
        '<div class="card"><p class="muted small">No deposits found for this filter yet.</p></div>';
      return;
    }

    container.innerHTML = groups
      .map((g) => {
        const itemsHtml = g.items
          .map((item) => {
            const src = D.normalizeSource(item.source);
            const badgeCls = src === 'email' ? 'badge-email' : 'badge-website';
            const badgeTxt = src === 'email' ? 'Email' : 'Website';
            const timeStr = formatShortTime(item.created_at);
            const note = item.note ? D.escapeHtml(item.note) : 'No note';
            return `<div class="history-item">
              <div class="history-item-main">
                <div class="history-amount-row">
                  <span class="history-amount">${D.formatINR(item.amount)}</span>
                  <span class="badge badge-source ${badgeCls}">${badgeTxt}</span>
                  ${timeStr ? `<span class="muted tiny">${D.escapeHtml(timeStr)} IST</span>` : ''}
                </div>
                <span class="history-note">${note}</span>
              </div>
              <div class="history-item-actions">
                <button type="button" class="btn btn-secondary btn-sm" data-edit-id="${D.escapeHtml(item.id)}">Edit</button>
                <button type="button" class="btn btn-danger-outline btn-sm" data-undo-id="${D.escapeHtml(item.id)}">Undo</button>
              </div>
            </div>`;
          })
          .join('');
        return `<div class="card history-group">
          <div class="history-date-row">
            <span class="history-date-title">${D.escapeHtml(formatDisplayDate(g.date))}</span>
            <span class="mono-strong">${D.formatINR(g.total)}</span>
          </div>
          ${itemsHtml}
        </div>`;
      })
      .join('');
  }

  function renderActivityLog(activityLog) {
    const list = document.getElementById('activity-log-list');
    if (!activityLog || activityLog.length === 0) {
      list.innerHTML = '<li class="muted">No activity recorded yet.</li>';
      return;
    }
    list.innerHTML = activityLog
      .map((entry) => {
        const src = D.escapeHtml(entry.actor_source || 'system');
        const detail = D.escapeHtml(entry.detail || entry.action || '');
        const when = D.escapeHtml(formatShortTime(entry.created_at));
        return `<li>
          <span><strong>[${src}]</strong> ${detail}</span>
          <span class="muted tiny">${when}</span>
        </li>`;
      })
      .join('');
  }

  function renderSettings(settings, storeMode) {
    document.getElementById('set-name').value = settings.displayName || '';
    document.getElementById('set-email').value = settings.email || '';
    document.getElementById('set-start-date').value = settings.challengeStartDate || '';
    document.getElementById('set-mode').value = settings.preferredMode || 'sequential';

    const rem = settings.reminders || {};
    document.getElementById('rem-morning').checked = rem.dailyMorning !== false;
    document.getElementById('rem-evening').checked = rem.eveningNudge !== false;
    document.getElementById('rem-weekly').checked = rem.weeklySummary !== false;
    document.getElementById('rem-monthly').checked = rem.monthlySummary !== false;
    document.getElementById('rem-milestones').checked = rem.milestones !== false;

    const resetBtn = document.getElementById('reset-demo-btn');
    const signOutBtn = document.getElementById('signout-btn');
    const modeBadge = document.getElementById('mode-badge');
    const summary = document.getElementById('connection-summary');

    const historySub = document.getElementById('history-subtitle');
    if (storeMode === 'supabase') {
      resetBtn.classList.add('hidden');
      signOutBtn.classList.remove('hidden');
      modeBadge.textContent = 'Supabase';
      modeBadge.className = 'badge badge-live';
      modeBadge.title = 'Connected to Supabase with Row Level Security';
      summary.textContent = 'Connected to Supabase with authenticated Row Level Security isolation.';
      if (historySub) historySub.textContent = 'Date-wise deposit log stored in Supabase with Website and Email sources.';
    } else {
      resetBtn.classList.remove('hidden');
      signOutBtn.classList.add('hidden');
      modeBadge.textContent = 'Demo Data';
      modeBadge.className = 'badge badge-demo';
      modeBadge.title = 'Using local synthetic demo data';
      summary.textContent =
        'Running locally in Demo Mode with synthetic data stored in your browser. No emails are sent and no cloud database is connected.';
      if (historySub) historySub.textContent = 'Browser-only demo log (localStorage) with Website and Email sources — not permanent.';
    }
  }

  function renderPendingConfirmations(items) {
    const card = document.getElementById('pending-confirmations-card');
    const list = document.getElementById('pending-confirmations-list');
    if (!card || !list) return;
    if (!items || items.length === 0) {
      card.classList.add('hidden');
      list.innerHTML = '';
      return;
    }
    card.classList.remove('hidden');
    list.innerHTML = items
      .map((item) => {
        const amts = (item.candidate_amounts || []).map((a) => D.formatINR(a)).join(', ');
        const reason = D.escapeHtml(item.verification_reason || 'unverified_sender');
        const snippet = D.escapeHtml(item.raw_snippet || '');
        const id = D.escapeHtml(item.id);
        return `<div class="history-item">
          <div class="history-item-main">
            <div class="history-amount-row">
              <span class="history-amount">${D.escapeHtml(amts)}</span>
              <span class="badge badge-demo">${reason}</span>
            </div>
            <span class="history-note">${snippet}</span>
          </div>
          <div class="history-item-actions">
            <button type="button" class="btn btn-primary btn-sm" data-confirm-email-id="${id}">Confirm</button>
            <button type="button" class="btn btn-ghost btn-sm" data-dismiss-email-id="${id}">Dismiss</button>
          </div>
        </div>`;
      })
      .join('');
  }

  root.Save365UI = {
    renderPendingConfirmations,
    renderStats,
    renderSuggested,
    renderCalendar,
    renderBoard,
    renderTileInspector,
    renderHistory,
    renderActivityLog,
    renderSettings
  };
})(window);
