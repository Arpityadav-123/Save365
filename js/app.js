/* Save365 Application Controller */
(function (root) {
  'use strict';

  const D = root.Save365Domain;
  const UI = root.Save365UI;
  const Storage = root.Save365Storage;

  const state = {
    deposits: [],
    settings: JSON.parse(JSON.stringify(D.DEFAULT_SETTINGS)),
    activityLog: [],
    pendingConfirmations: [],
    activeScreen: 'home',
    boardFilter: 'all',
    historySourceFilter: 'all',
    selectionMode: 'sequential',
    suggestedAmount: null,
    inspectedDepositId: null,
    selectedCalendarISO: null,
    calYear: 2026,
    calMonth: 11,
    deferredInstallPrompt: null,
    authMode: 'signin',
    busy: false
  };

  let store = null;
  let toastTimer = null;

  function showToast(message, type) {
    const el = document.getElementById('toast');
    el.textContent = message;
    el.className = `toast ${type === 'error' ? 'is-error' : 'is-success'}`;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, 3800);
  }

  function setScreen(screenName) {
    const valid = ['home', 'history', 'settings'].includes(screenName) ? screenName : 'home';
    state.activeScreen = valid;

    document.querySelectorAll('.screen').forEach((sec) => {
      sec.classList.toggle('is-active', sec.id === `screen-${valid}`);
    });
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      const active = btn.dataset.screen === valid;
      btn.classList.toggle('is-active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });

    if (location.hash !== `#${valid}`) {
      history.replaceState(null, '', `#${valid}`);
    }
    if (typeof window.scrollTo === 'function') {
      try {
        window.scrollTo({ top: 0, behavior: 'auto' });
      } catch (_err) {
        window.scrollTo(0, 0);
      }
    }
  }

  function recomputeSuggestion(options) {
    const opts = options || {};
    const stillPending =
      state.suggestedAmount != null &&
      !state.deposits.some((d) => Number(d.amount) === Number(state.suggestedAmount));

    if (!opts.force && stillPending && state.selectionMode !== 'sequential') {
      return state.suggestedAmount;
    }
    state.suggestedAmount = D.suggestAmount(state.deposits, state.selectionMode, {
      excludeAmount: opts.excludeAmount
    });
    return state.suggestedAmount;
  }

  function renderAll() {
    const todayISO = D.getTodayISO(state.settings.timezone);
    const stats = D.calculateStats(state.deposits, todayISO);
    recomputeSuggestion();

    UI.renderPendingConfirmations(state.pendingConfirmations);
    UI.renderStats(stats);
    UI.renderSuggested(state.suggestedAmount, state.selectionMode, stats);

    const calData = D.buildCalendarMonth(state.deposits, state.calYear, state.calMonth, todayISO);
    UI.renderCalendar(calData, state.selectedCalendarISO || todayISO);

    UI.renderBoard(state.deposits, state.suggestedAmount, state.boardFilter);
    const inspected = state.inspectedDepositId
      ? state.deposits.find((d) => d.id === state.inspectedDepositId) || null
      : null;
    UI.renderTileInspector(inspected);

    UI.renderHistory(state.deposits, state.historySourceFilter);
    UI.renderActivityLog(state.activityLog);
    UI.renderSettings(state.settings, store.mode);
  }

  async function refreshFromStore() {
    const data = await store.loadAll();
    state.deposits = data.deposits;
    state.settings = data.settings;
    state.activityLog = data.activityLog;
    state.pendingConfirmations = data.pendingConfirmations || [];
    state.selectionMode = data.settings.preferredMode || state.selectionMode;
    renderAll();
  }

  async function handleRecordDeposit(amount, date, note) {
    if (state.busy) return;
    state.busy = true;
    try {
      const res = await store.recordDeposit({
        amount,
        date: date || D.getTodayISO(state.settings.timezone),
        source: 'website',
        note: note || ''
      });
      if (!res.ok) {
        showToast(res.error || 'Could not record deposit.', 'error');
        return;
      }
      await refreshFromStore();
      if (res.newlyCrossedMilestones && res.newlyCrossedMilestones.length > 0) {
        showToast(
          `Saved ${D.formatINR(amount)}! Milestone reached: ${res.newlyCrossedMilestones.join('%, ')}%!`,
          'success'
        );
      } else {
        showToast(`Saved ${D.formatINR(amount)}!`, 'success');
      }
      recomputeSuggestion({ force: true });
      renderAll();
    } catch (err) {
      showToast(err.message || 'Unexpected error recording deposit.', 'error');
    } finally {
      state.busy = false;
    }
  }

  function setEditError(message) {
    const el = document.getElementById('edit-error');
    if (!el) return;
    if (!message) {
      el.textContent = '';
      el.classList.add('hidden');
      return;
    }
    el.textContent = message;
    el.classList.remove('hidden');
  }

  function openEditModal(depositId) {
    const dep = state.deposits.find((d) => d.id === depositId);
    if (!dep) return;
    document.getElementById('edit-deposit-id').value = dep.id;
    document.getElementById('edit-amount-input').value = dep.amount;
    document.getElementById('edit-date-input').value = dep.deposit_date;
    document.getElementById('edit-note-input').value = dep.note || '';
    setEditError('');
    document.getElementById('edit-modal').classList.remove('hidden');
  }

  function closeEditModal() {
    setEditError('');
    document.getElementById('edit-modal').classList.add('hidden');
  }

  async function handleUndo(depositId) {
    const dep = state.deposits.find((d) => d.id === depositId);
    if (!dep) return;
    if (!window.confirm(`Undo ${D.formatINR(dep.amount)} from ${dep.deposit_date}? It will become pending again.`)) {
      return;
    }
    const res = await store.undoDeposit(depositId);
    if (!res.ok) {
      showToast(res.error || 'Could not undo deposit.', 'error');
      return;
    }
    if (state.inspectedDepositId === depositId) state.inspectedDepositId = null;
    await refreshFromStore();
    recomputeSuggestion({ force: true });
    renderAll();
    showToast(`Undid ${D.formatINR(dep.amount)}. Amount is pending again.`, 'success');
  }

  function downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function bindEvents() {
    // Pending unverified email confirmation actions
    const pendingCard = document.getElementById('pending-confirmations-list');
    if (pendingCard) {
      pendingCard.addEventListener('click', async (e) => {
        const confirmId = e.target.dataset.confirmEmailId;
        const dismissId = e.target.dataset.dismissEmailId;
        if (!confirmId && !dismissId) return;
        const res = await store.resolvePendingConfirmation(
          confirmId || dismissId,
          confirmId ? 'confirm' : 'dismiss'
        );
        if (!res.ok) {
          showToast(res.error || 'Could not process confirmation.', 'error');
          return;
        }
        await refreshFromStore();
        showToast(confirmId ? 'Email deposit confirmed and recorded.' : 'Suggestion dismissed.', 'success');
      });
    }

    // Navigation buttons
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => setScreen(btn.dataset.screen));
    });

    window.addEventListener('hashchange', () => {
      const target = location.hash.replace(/^#/, '');
      if (['home', 'history', 'settings'].includes(target)) {
        setScreen(target);
      }
    });

    // Mode selection pills
    document.querySelectorAll('.mode-pills .pill').forEach((btn) => {
      btn.addEventListener('click', async () => {
        state.selectionMode = btn.dataset.mode;
        recomputeSuggestion({ force: true });
        renderAll();
      });
    });

    // Quick-complete suggested amount
    document.getElementById('complete-suggested-btn').addEventListener('click', () => {
      if (state.suggestedAmount != null) {
        handleRecordDeposit(state.suggestedAmount, D.getTodayISO(state.settings.timezone), 'Suggested amount');
      }
    });

    // Pick another suggestion
    document.getElementById('reroll-btn').addEventListener('click', () => {
      const prev = state.suggestedAmount;
      const mode = state.selectionMode === 'manual' ? 'random' : state.selectionMode;
      const next = D.suggestAmount(state.deposits, mode === 'sequential' ? 'random' : mode, {
        excludeAmount: prev
      });
      if (next != null) {
        state.suggestedAmount = next;
        renderAll();
      }
    });

    // Manual deposit form
    document.getElementById('manual-deposit-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const amountVal = document.getElementById('manual-amount-input').value;
      const dateVal = document.getElementById('manual-date-input').value;
      const noteVal = document.getElementById('manual-note-input').value;
      await handleRecordDeposit(amountVal, dateVal, noteVal);
      document.getElementById('manual-amount-input').value = '';
      document.getElementById('manual-note-input').value = '';
    });

    // Board filters
    document.querySelectorAll('.filter-pills .pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.boardFilter = btn.dataset.filter;
        renderAll();
      });
    });

    // 365 Challenge board click delegation
    document.getElementById('challenge-board').addEventListener('click', (e) => {
      const tile = e.target.closest('.tile');
      if (!tile) return;
      const amt = Number(tile.dataset.amount);
      const existing = state.deposits.find((d) => Number(d.amount) === amt);
      if (existing) {
        state.inspectedDepositId = existing.id;
        renderAll();
      } else {
        handleRecordDeposit(amt, D.getTodayISO(state.settings.timezone), '');
      }
    });

    // Tile inspector actions
    document.getElementById('tile-inspector').addEventListener('click', (e) => {
      if (e.target.dataset.inspectClose) {
        state.inspectedDepositId = null;
        renderAll();
      } else if (e.target.dataset.inspectEdit) {
        openEditModal(e.target.dataset.inspectEdit);
      } else if (e.target.dataset.inspectUndo) {
        handleUndo(e.target.dataset.inspectUndo);
      }
    });

    // Calendar navigation & day selection
    document.getElementById('cal-prev-btn').addEventListener('click', () => {
      state.calMonth -= 1;
      if (state.calMonth < 0) {
        state.calMonth = 11;
        state.calYear -= 1;
      }
      renderAll();
    });

    document.getElementById('cal-next-btn').addEventListener('click', () => {
      state.calMonth += 1;
      if (state.calMonth > 11) {
        state.calMonth = 0;
        state.calYear += 1;
      }
      renderAll();
    });

    document.getElementById('calendar-grid').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cal-date]');
      if (!btn) return;
      state.selectedCalendarISO = btn.dataset.calDate;
      renderAll();
    });

    // History filter & item actions
    document.getElementById('history-source-filter').addEventListener('change', (e) => {
      state.historySourceFilter = e.target.value;
      renderAll();
    });

    document.getElementById('history-list').addEventListener('click', (e) => {
      const editId = e.target.dataset.editId;
      const undoId = e.target.dataset.undoId;
      if (editId) openEditModal(editId);
      else if (undoId) handleUndo(undoId);
    });

    // Edit modal
    document.getElementById('cancel-edit-btn').addEventListener('click', closeEditModal);
    document.querySelector('#edit-modal .modal-backdrop').addEventListener('click', closeEditModal);
    document.getElementById('edit-deposit-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = document.getElementById('edit-deposit-id').value;
      const newAmount = document.getElementById('edit-amount-input').value;
      const newDate = document.getElementById('edit-date-input').value;
      const note = document.getElementById('edit-note-input').value;
      const res = await store.editDeposit({ id, newAmount, newDate, note });
      if (!res.ok) {
        setEditError(res.error || 'Could not update deposit.');
        return;
      }
      closeEditModal();
      await refreshFromStore();
      recomputeSuggestion({ force: true });
      renderAll();
      showToast(`Updated deposit to ${D.formatINR(newAmount)}.`, 'success');
    });

    // Settings form
    document.getElementById('settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const patch = {
        displayName: document.getElementById('set-name').value,
        email: document.getElementById('set-email').value,
        challengeStartDate: document.getElementById('set-start-date').value,
        preferredMode: document.getElementById('set-mode').value,
        reminders: {
          dailyMorning: document.getElementById('rem-morning').checked,
          eveningNudge: document.getElementById('rem-evening').checked,
          weeklySummary: document.getElementById('rem-weekly').checked,
          monthlySummary: document.getElementById('rem-monthly').checked,
          milestones: document.getElementById('rem-milestones').checked
        }
      };
      const res = await store.updateSettings(patch);
      if (!res.ok) {
        showToast(res.error || 'Could not save settings.', 'error');
        return;
      }
      await refreshFromStore();
      showToast('Settings saved.', 'success');
    });

    // Exports & demo reset
    document.getElementById('export-csv-btn').addEventListener('click', () => {
      downloadFile(`save365-history-${D.getTodayISO()}.csv`, D.depositsToCsv(state.deposits), 'text/csv;charset=utf-8');
    });

    document.getElementById('export-json-btn').addEventListener('click', () => {
      const payload = JSON.stringify(
        { exportedAt: new Date().toISOString(), settings: state.settings, deposits: state.deposits },
        null,
        2
      );
      downloadFile(`save365-backup-${D.getTodayISO()}.json`, payload, 'application/json;charset=utf-8');
    });

    document.getElementById('reset-demo-btn').addEventListener('click', async () => {
      if (store.mode !== 'demo') return;
      if (!window.confirm('Reset local demo data back to the initial synthetic dataset?')) return;
      await store.resetDemoData();
      state.inspectedDepositId = null;
      await refreshFromStore();
      showToast('Demo data reset.', 'success');
    });

    document.getElementById('signout-btn').addEventListener('click', async () => {
      if (store.mode === 'supabase') {
        await store.signOut();
        clearPrivateInMemoryState();
        renderAll();
        document.getElementById('auth-status').textContent = 'Signed out.';
        document.getElementById('auth-gate').classList.remove('hidden');
      }
    });

    // Auth gate (only active in live Supabase mode)
    function setAuthMode(mode) {
      const target = mode === 'signup' && store && store.allowSelfSignup ? 'signup' : 'signin';
      state.authMode = target;
      const isSignup = target === 'signup';
      document.getElementById('auth-title').textContent = isSignup ? 'Create your Save365 account' : 'Sign in to Save365';
      document.getElementById('auth-subtitle').textContent = isSignup
        ? 'You will get your own private dashboard, history, and settings.'
        : 'Your savings data is private and protected by Supabase Row Level Security.';
      document.getElementById('auth-name-field').classList.toggle('hidden', !isSignup);
      document.getElementById('auth-magic-btn').classList.toggle('hidden', isSignup);
      document.getElementById('auth-password-label').textContent = isSignup
        ? 'Password (min. 8 characters)'
        : 'Password (optional for magic link)';
      document.getElementById('auth-password').setAttribute('autocomplete', isSignup ? 'new-password' : 'current-password');
      document.getElementById('auth-submit-btn').textContent = isSignup ? 'Create Account' : 'Sign In';
      document.getElementById('auth-status').textContent = '';
      document.querySelectorAll('#auth-mode-tabs .pill').forEach((btn) => {
        btn.classList.toggle('is-active', btn.dataset.authMode === target);
      });
    }

    document.querySelectorAll('#auth-mode-tabs .pill').forEach((btn) => {
      btn.addEventListener('click', () => setAuthMode(btn.dataset.authMode));
    });

    document.getElementById('auth-magic-btn').addEventListener('click', async () => {
      const email = document.getElementById('auth-email').value;
      const status = document.getElementById('auth-status');
      try {
        const res = await store.sendMagicLink(email, location.href.split('#')[0]);
        status.textContent = res.ok
          ? 'Magic link sent. Check your inbox and open the link to sign in.'
          : res.error;
      } catch (err) {
        status.textContent = err.message;
      }
    });

    document.getElementById('auth-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = document.getElementById('auth-email').value;
      const password = document.getElementById('auth-password').value;
      const status = document.getElementById('auth-status');
      try {
        if (state.authMode === 'signup') {
          const displayName = document.getElementById('auth-name').value;
          const res = await store.signUpWithPassword(email, password, displayName, location.href.split('#')[0]);
          if (!res.ok) {
            status.textContent = res.error;
            return;
          }
          if (res.requiresEmailConfirm) {
            status.textContent = 'Account created! Check your inbox to confirm your email, then sign in.';
            document.getElementById('auth-password').value = '';
            return;
          }
        } else {
          const res = await store.signInWithPassword(email, password);
          if (!res.ok) {
            status.textContent = res.error;
            return;
          }
        }
        clearPrivateInMemoryState();
        document.getElementById('auth-password').value = '';
        document.getElementById('auth-gate').classList.add('hidden');
        await refreshFromStore();
      } catch (err) {
        status.textContent = err.message;
      }
    });

    // PWA install prompt
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      document.getElementById('install-btn').classList.remove('hidden');
    });

    document.getElementById('install-btn').addEventListener('click', async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      document.getElementById('install-btn').classList.add('hidden');
    });
  }

  function registerServiceWorker() {
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        // Offline SW registration failure should not block the app
      });
    }
  }

  function clearPrivateInMemoryState() {
    state.deposits = [];
    state.activityLog = [];
    state.pendingConfirmations = [];
    state.inspectedDepositId = null;
    state.suggestedAmount = null;
  }

  async function init() {
    store = Storage.createStore(root.SAVE365_CONFIG || {}, {
      onAuthExpired: () => {
        clearPrivateInMemoryState();
        renderAll();
        const status = document.getElementById('auth-status');
        if (status) status.textContent = 'Your session expired. Please sign in again.';
        document.getElementById('auth-gate').classList.remove('hidden');
      }
    });

    let callbackError = '';
    if (store.mode === 'supabase') {
      const tabs = document.getElementById('auth-mode-tabs');
      if (tabs) tabs.classList.toggle('hidden', !store.allowSelfSignup);
      const cb = store.consumeCallbackUrl(location.hash, location.search);
      if (cb.shouldCleanUrl) {
        history.replaceState(null, '', location.pathname + '#home');
      }
      if (cb.handled && cb.ok === false && cb.error) {
        callbackError = cb.error;
      }
    }

    const today = D.getTodayISO();
    const [y, m] = today.split('-').map(Number);
    state.calYear = y;
    state.calMonth = m - 1;
    state.selectedCalendarISO = today;
    document.getElementById('manual-date-input').value = today;

    bindEvents();

    const initialHash = location.hash.replace(/^#/, '');
    if (['home', 'history', 'settings'].includes(initialHash)) {
      setScreen(initialHash);
    }

    const session = await store.getSession();
    if (!session.authenticated) {
      if (callbackError) {
        document.getElementById('auth-status').textContent = callbackError;
      } else if (session.expired) {
        document.getElementById('auth-status').textContent = 'Your session expired. Please sign in again.';
      }
      document.getElementById('auth-gate').classList.remove('hidden');
    } else {
      await refreshFromStore();
    }

    registerServiceWorker();
  }

  document.addEventListener('DOMContentLoaded', init);
})(window);
