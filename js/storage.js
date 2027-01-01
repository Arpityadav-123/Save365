/* Save365 Storage Layer
 * Two clean adapters implementing the same interface:
 * 1) LocalDemoStore — offline synthetic-data mode backed by localStorage (or in-memory for tests)
 * 2) SupabaseStore  — pure fetch client for Supabase Auth + PostgREST + transactional RPCs
 *
 * Security notes:
 * - SupabaseStore uses ONLY the public anon key + authenticated user JWT.
 * - Row Level Security (RLS) isolates every row by auth.uid() = user_id.
 * - NEVER pass service_role keys or NVIDIA API keys into this file.
 */
(function (root, factory) {
  const domain =
    typeof module === 'object' && module.exports
      ? require('./domain.js')
      : root.Save365Domain;
  const api = factory(domain);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.Save365Storage = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Domain) {
  'use strict';

  const DEMO_STORAGE_KEY = 'save365_demo_state_v1';
  const SESSION_STORAGE_KEY = 'save365_supabase_session_v1';

  /**
   * Minimal memory storage fallback when localStorage is unavailable (e.g. Node tests).
   */
  function createMemoryStorage() {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k)
    };
  }

  function getDefaultStorage() {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        return localStorage;
      }
    } catch (_err) {
      // ignore sandboxed storage errors
    }
    return createMemoryStorage();
  }

  class LocalDemoStore {
    constructor(options) {
      const opts = options || {};
      this.mode = 'demo';
      this.storage = opts.storage || getDefaultStorage();
      this.todayFn = opts.todayFn || (() => Domain.getTodayISO());
      this.state = this._loadOrSeed();
    }

    _loadOrSeed() {
      try {
        const raw = this.storage.getItem(DEMO_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Array.isArray(parsed.deposits) && parsed.settings) {
            return {
              deposits: parsed.deposits,
              settings: parsed.settings,
              activityLog: Array.isArray(parsed.activityLog) ? parsed.activityLog : [],
              idempotencyKeys: Array.isArray(parsed.idempotencyKeys) ? parsed.idempotencyKeys : [],
              undoResults: parsed.undoResults && typeof parsed.undoResults === 'object' ? parsed.undoResults : {},
              pendingConfirmations: Array.isArray(parsed.pendingConfirmations) ? parsed.pendingConfirmations : []
            };
          }
        }
      } catch (_err) {
        // Corrupted state — fall back to fresh synthetic seed
      }
      const seeded = Domain.createSyntheticDemoData(this.todayFn());
      const state = {
        deposits: seeded.deposits,
        settings: seeded.settings,
        activityLog: seeded.activityLog,
        idempotencyKeys: seeded.deposits.map((d) => d.idempotency_key).filter(Boolean),
        undoResults: {},
        pendingConfirmations: []
      };
      this._persist(state);
      return state;
    }

    _persist(state) {
      const target = state || this.state;
      try {
        this.storage.setItem(DEMO_STORAGE_KEY, JSON.stringify(target));
      } catch (_err) {
        // ignore quota errors in private browsing
      }
    }

    _appendLog(actorSource, action, amount, detail) {
      this.state.activityLog.unshift({
        id: Domain.generateId('act'),
        actor_source: actorSource,
        action,
        amount: amount != null ? Number(amount) : null,
        detail: String(detail || '').slice(0, 300),
        created_at: new Date().toISOString()
      });
      if (this.state.activityLog.length > 100) {
        this.state.activityLog.length = 100;
      }
    }

    async getSession() {
      return {
        authenticated: true,
        demo: true,
        user: { id: 'demo-local-user', email: this.state.settings.email }
      };
    }

    async loadAll() {
      return {
        deposits: this.state.deposits.map((d) => Object.assign({}, d)),
        settings: JSON.parse(JSON.stringify(this.state.settings)),
        activityLog: this.state.activityLog.slice(0, 50).map((a) => Object.assign({}, a)),
        pendingConfirmations: (this.state.pendingConfirmations || [])
          .filter((p) => p.status === 'pending')
          .map((p) => Object.assign({}, p))
      };
    }

    async recordDeposit({ amount, date, source, note, idempotencyKey }) {
      const key = idempotencyKey || Domain.generateId('dep');
      if (this.state.idempotencyKeys.includes(key)) {
        const existing = this.state.deposits.find((d) => d.idempotency_key === key);
        return {
          ok: true,
          alreadyProcessed: true,
          deposit: existing ? Object.assign({}, existing) : null,
          newlyCrossedMilestones: [],
          stats: Domain.calculateStats(this.state.deposits, this.todayFn())
        };
      }

      const completed = new Set(this.state.deposits.map((d) => Number(d.amount)));
      const check = Domain.validateDepositAmount(amount, completed);
      if (!check.ok) {
        return check;
      }

      const depositDate = Domain.isValidDateISO(date) ? date : this.todayFn();
      const src = Domain.normalizeSource(source);
      const prevTotal = this.state.deposits.reduce((sum, d) => sum + Number(d.amount), 0);
      const deposit = {
        id: Domain.generateId('dep'),
        amount: check.amount,
        deposit_date: depositDate,
        source: src,
        note: String(note || '').trim().slice(0, 200),
        idempotency_key: key,
        created_at: new Date().toISOString()
      };

      this.state.deposits.push(deposit);
      this.state.idempotencyKeys.push(key);
      this._appendLog(
        src,
        'deposit_recorded',
        deposit.amount,
        `Recorded ${Domain.formatINR(deposit.amount)} for ${depositDate} via ${src === 'email' ? 'Email' : 'Website'}.`
      );
      this._persist();

      const nextTotal = prevTotal + deposit.amount;
      return {
        ok: true,
        alreadyProcessed: false,
        deposit: Object.assign({}, deposit),
        newlyCrossedMilestones: Domain.getNewlyCrossedMilestones(prevTotal, nextTotal),
        stats: Domain.calculateStats(this.state.deposits, this.todayFn())
      };
    }

    async editDeposit({ id, newAmount, newDate, note }) {
      const idx = this.state.deposits.findIndex((d) => d.id === id);
      if (idx === -1) {
        return { ok: false, code: 'NOT_FOUND', error: 'Deposit record not found.' };
      }
      const existing = this.state.deposits[idx];
      const otherCompleted = new Set(
        this.state.deposits.filter((d) => d.id !== id).map((d) => Number(d.amount))
      );
      const check = Domain.validateDepositAmount(newAmount, otherCompleted);
      if (!check.ok) {
        return check;
      }
      const targetDate = Domain.isValidDateISO(newDate) ? newDate : existing.deposit_date;
      const oldAmount = existing.amount;
      this.state.deposits[idx] = Object.assign({}, existing, {
        amount: check.amount,
        deposit_date: targetDate,
        note: note !== undefined ? String(note || '').trim().slice(0, 200) : existing.note,
        updated_at: new Date().toISOString()
      });
      this._appendLog(
        'website',
        'deposit_edited',
        check.amount,
        `Updated deposit from ${Domain.formatINR(oldAmount)} to ${Domain.formatINR(check.amount)} (${targetDate}).`
      );
      this._persist();
      return {
        ok: true,
        deposit: Object.assign({}, this.state.deposits[idx]),
        stats: Domain.calculateStats(this.state.deposits, this.todayFn())
      };
    }

    async undoDeposit(id, idempotencyKey) {
      const key = idempotencyKey || `undo:${id}`;
      if (!this.state.undoResults) this.state.undoResults = {};
      if (this.state.undoResults[key]) {
        return Object.assign({}, this.state.undoResults[key], {
          alreadyUndone: true,
          stats: Domain.calculateStats(this.state.deposits, this.todayFn())
        });
      }
      const idx = this.state.deposits.findIndex((d) => d.id === id);
      if (idx === -1) {
        return { ok: false, code: 'NOT_FOUND', error: 'Deposit record not found.' };
      }
      const [removed] = this.state.deposits.splice(idx, 1);
      this._appendLog(
        'website',
        'deposit_undone',
        removed.amount,
        `Undid ${Domain.formatINR(removed.amount)} from ${removed.deposit_date}; amount is pending again.`
      );
      const res = {
        ok: true,
        alreadyUndone: false,
        removed: Object.assign({}, removed),
        stats: Domain.calculateStats(this.state.deposits, this.todayFn())
      };
      this.state.undoResults[key] = res;
      this._persist();
      return res;
    }

    async resolvePendingConfirmation(confirmationId, decision, idempotencyKey) {
      const list = this.state.pendingConfirmations || [];
      const item = list.find((p) => p.id === confirmationId);
      if (!item) return { ok: false, code: 'NOT_FOUND', error: 'Confirmation request not found.' };
      if (item.status !== 'pending') {
        return { ok: true, alreadyResolved: true, status: item.status };
      }
      if (decision === 'dismiss') {
        item.status = 'dismissed';
        this._appendLog('website', 'pending_email_dismissed', null, 'Dismissed unverified email suggestion.');
        this._persist();
        return { ok: true, status: 'dismissed' };
      }
      // All-or-nothing atomic check across candidate amounts
      const completed = new Set(this.state.deposits.map((d) => Number(d.amount)));
      const conflicts = (item.candidate_amounts || []).filter((a) => completed.has(Number(a)));
      if (conflicts.length > 0) {
        return { ok: false, code: 'ALREADY_COMPLETED', error: `₹${conflicts.join(', ₹')} already completed.` };
      }
      const keyBase = idempotencyKey || `confirm_email:${item.id}`;
      for (const amt of item.candidate_amounts) {
        await this.recordDeposit({
          amount: amt,
          date: item.deposit_date,
          source: 'email',
          note: `Confirmed on website: ${item.raw_snippet || ''}`,
          idempotencyKey: `${keyBase}:${amt}`
        });
      }
      item.status = 'confirmed';
      this._persist();
      return { ok: true, status: 'confirmed', stats: Domain.calculateStats(this.state.deposits, this.todayFn()) };
    }

    async updateSettings(patch) {
      const next = JSON.parse(JSON.stringify(this.state.settings));
      if (patch.displayName !== undefined) {
        next.displayName = String(patch.displayName).trim().slice(0, 60) || 'Saver';
      }
      if (patch.email !== undefined) {
        if (!Domain.isValidEmail(patch.email)) {
          return { ok: false, code: 'INVALID_EMAIL', error: 'Please enter a valid email address.' };
        }
        next.email = patch.email.trim().toLowerCase();
      }
      if (patch.challengeStartDate !== undefined) {
        if (!Domain.isValidDateISO(patch.challengeStartDate)) {
          return { ok: false, code: 'INVALID_DATE', error: 'Please select a valid start date.' };
        }
        next.challengeStartDate = patch.challengeStartDate;
      }
      if (patch.preferredMode !== undefined && Domain.VALID_MODES.includes(patch.preferredMode)) {
        next.preferredMode = patch.preferredMode;
      }
      if (patch.reminders && typeof patch.reminders === 'object') {
        next.reminders = {
          dailyMorning: Boolean(patch.reminders.dailyMorning),
          eveningNudge: Boolean(patch.reminders.eveningNudge),
          weeklySummary: Boolean(patch.reminders.weeklySummary),
          monthlySummary: Boolean(patch.reminders.monthlySummary),
          milestones: Boolean(patch.reminders.milestones)
        };
      }
      this.state.settings = next;
      this._appendLog('website', 'settings_updated', null, 'Updated reminder and challenge settings.');
      this._persist();
      return { ok: true, settings: JSON.parse(JSON.stringify(next)) };
    }

    async resetDemoData() {
      const seeded = Domain.createSyntheticDemoData(this.todayFn());
      this.state = {
        deposits: seeded.deposits,
        settings: seeded.settings,
        activityLog: seeded.activityLog,
        idempotencyKeys: seeded.deposits.map((d) => d.idempotency_key).filter(Boolean),
        undoResults: {},
        pendingConfirmations: []
      };
      this._persist();
      return this.loadAll();
    }
  }

  const EXPIRY_SKEW_SECONDS = 30;

  /**
   * Best-effort sanity check ONLY — NOT a disclosure boundary!
   * Rejects obvious non-public keys (Supabase `sb_secret_...` prefix or JWT with `role: "service_role"`).
   * Do NOT rely on client-side checks to prevent secret disclosure; only put public publishable/anon
   * keys in frontend config.
   */
  function validatePublicKeySanity(rawKey) {
    const key = String(rawKey || '').trim();
    if (!key) {
      throw new Error('CONFIGURATION ERROR: Missing public Supabase publishable/anon key.');
    }
    if (/^sb_secret_/i.test(key)) {
      throw new Error('SECURITY ERROR: Supabase secret keys (sb_secret_*) must never be used in frontend code.');
    }
    const parts = key.split('.');
    if (parts.length === 3) {
      try {
        const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
        const json =
          typeof atob === 'function'
            ? atob(padded)
            : typeof Buffer !== 'undefined'
              ? Buffer.from(padded, 'base64').toString('utf8')
              : '';
        if (json) {
          const payload = JSON.parse(json);
          if (payload && String(payload.role || '').toLowerCase() === 'service_role') {
            throw new Error('SECURITY ERROR: service_role JWT must never be used in frontend code.');
          }
        }
      } catch (err) {
        if (err && /SECURITY ERROR/.test(err.message)) throw err;
      }
    }
    return key;
  }

  class SupabaseStore {
    constructor(config, options) {
      const opts = options || {};
      this.mode = 'supabase';
      this.url = String(config.SUPABASE_URL || '').replace(/\/+$/, '');
      this.anonKey = validatePublicKeySanity(config.SUPABASE_ANON_KEY);
      this.allowSelfSignup = Boolean(config.ALLOW_SELF_SIGNUP);
      this.fetchFn = opts.fetchFn || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
      this.storage = opts.storage || getDefaultStorage();
      this.todayFn = opts.todayFn || (() => Domain.getTodayISO());
      this.nowFn = opts.nowFn || (() => Date.now());
      this.onAuthExpired = typeof opts.onAuthExpired === 'function' ? opts.onAuthExpired : null;
      this._refreshPromise = null;
      this.session = this._loadSession();
    }

    _nowSec() {
      return Math.floor(this.nowFn() / 1000);
    }

    _normalizeSession(raw, previousUser) {
      if (!raw || typeof raw !== 'object' || !raw.access_token) return null;
      const nowSec = this._nowSec();
      const expiresIn = Number(raw.expires_in);
      const explicitExp = Number(raw.expires_at);
      const expiresAt = Number.isFinite(explicitExp) && explicitExp > 0
        ? Math.floor(explicitExp)
        : Number.isFinite(expiresIn) && expiresIn > 0
          ? nowSec + Math.floor(expiresIn)
          : nowSec + 3600;
      return {
        access_token: String(raw.access_token),
        refresh_token: raw.refresh_token ? String(raw.refresh_token) : '',
        token_type: String(raw.token_type || 'bearer'),
        expires_in: Number.isFinite(expiresIn) && expiresIn > 0 ? Math.floor(expiresIn) : Math.max(0, expiresAt - nowSec),
        expires_at: expiresAt,
        user: raw.user || previousUser || null
      };
    }

    _isSessionExpired(session) {
      if (!session || !session.access_token) return true;
      const exp = Number(session.expires_at);
      if (!Number.isFinite(exp) || exp <= 0) return true;
      return exp - EXPIRY_SKEW_SECONDS <= this._nowSec();
    }

    _loadSession() {
      try {
        const raw = this.storage.getItem(SESSION_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        const normalized = this._normalizeSession(parsed);
        if (!normalized) {
          this.storage.removeItem(SESSION_STORAGE_KEY);
          return null;
        }
        return normalized;
      } catch (_err) {
        try { this.storage.removeItem(SESSION_STORAGE_KEY); } catch (_e) {}
        return null;
      }
    }

    _saveSession(session) {
      const normalized = session ? this._normalizeSession(session, this.session && this.session.user) : null;
      this.session = normalized;
      try {
        if (normalized) this.storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(normalized));
        else this.storage.removeItem(SESSION_STORAGE_KEY);
      } catch (_err) {
        // ignore storage errors
      }
    }

    _clearSessionAndNotify(reason) {
      this._refreshPromise = null;
      this._saveSession(null);
      if (this.onAuthExpired) {
        try { this.onAuthExpired(reason || 'expired'); } catch (_err) {}
      }
    }

    _headers(extra) {
      const headers = Object.assign(
        {
          apikey: this.anonKey,
          'Content-Type': 'application/json'
        },
        extra || {}
      );
      if (this.session && this.session.access_token) {
        headers.Authorization = `Bearer ${this.session.access_token}`;
      }
      return headers;
    }

    async _request(path, init) {
      if (!this.fetchFn) {
        throw new Error('Fetch API is unavailable in this environment.');
      }
      const res = await this.fetchFn(this.url + path, init);
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (_err) {
        data = { message: text };
      }
      if (!res.ok) {
        const msg =
          (data && (data.error_description || data.message || data.error || data.hint)) ||
          `HTTP ${res.status}`;
        const err = new Error(msg);
        err.status = res.status;
        err.code = data && data.code ? data.code : undefined;
        err.payload = data;
        throw err;
      }
      return data;
    }

    async refreshSession() {
      if (this._refreshPromise) {
        return this._refreshPromise;
      }
      if (!this.session || !this.session.refresh_token) {
        this._clearSessionAndNotify('no_refresh_token');
        return { ok: false, expired: true };
      }

      const refreshToken = this.session.refresh_token;
      const previousUser = this.session.user;
      this._refreshPromise = (async () => {
        try {
          const data = await this._request('/auth/v1/token?grant_type=refresh_token', {
            method: 'POST',
            headers: {
              apikey: this.anonKey,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ refresh_token: refreshToken })
          });
          if (!data || !data.access_token) {
            this._clearSessionAndNotify('invalid_refresh_response');
            return { ok: false, expired: true };
          }
          this._saveSession(Object.assign({}, data, { user: data.user || previousUser || null }));
          return { ok: true, session: this.session };
        } catch (err) {
          if (err.status === 400 || err.status === 401 || err.status === 403) {
            this._clearSessionAndNotify('refresh_rejected');
          }
          return { ok: false, expired: err.status === 400 || err.status === 401 || err.status === 403, error: err.message };
        } finally {
          this._refreshPromise = null;
        }
      })();

      return this._refreshPromise;
    }

    async _authedRequest(path, init) {
      if (!this.session || !this.session.access_token) {
        const err = new Error('Authentication required.');
        err.status = 401;
        err.code = 'AUTH_REQUIRED';
        throw err;
      }

      if (this._isSessionExpired(this.session)) {
        const refreshed = await this.refreshSession();
        if (!refreshed.ok) {
          const err = new Error('Session expired. Please sign in again.');
          err.status = 401;
          err.code = 'AUTH_EXPIRED';
          throw err;
        }
      }

      const opts = Object.assign({}, init, {
        headers: this._headers(init && init.headers)
      });

      try {
        return await this._request(path, opts);
      } catch (err) {
        if (err.status !== 401) throw err;
        const refreshed = await this.refreshSession();
        if (!refreshed.ok) {
          const authErr = new Error('Session expired. Please sign in again.');
          authErr.status = 401;
          authErr.code = 'AUTH_EXPIRED';
          throw authErr;
        }
        try {
          return await this._request(path, Object.assign({}, init, {
            headers: this._headers(init && init.headers)
          }));
        } catch (retryErr) {
          if (retryErr.status === 401) {
            this._clearSessionAndNotify('retry_unauthorized');
          }
          throw retryErr;
        }
      }
    }

    async getSession() {
      if (!this.session || !this.session.access_token) {
        return { authenticated: false, demo: false, user: null };
      }

      if (this._isSessionExpired(this.session)) {
        if (!this.session.refresh_token) {
          this._clearSessionAndNotify('expired_no_refresh');
          return { authenticated: false, demo: false, expired: true, user: null };
        }
        const refreshed = await this.refreshSession();
        if (!refreshed.ok) {
          return { authenticated: false, demo: false, expired: true, user: null };
        }
      }

      if (!this.session.user) {
        try {
          const user = await this._authedRequest('/auth/v1/user', { method: 'GET' });
          if (!user || !user.id) {
            this._clearSessionAndNotify('invalid_user');
            return { authenticated: false, demo: false, expired: true, user: null };
          }
          this._saveSession(Object.assign({}, this.session, { user }));
        } catch (err) {
          if (err.status === 401 || err.status === 403 || err.code === 'AUTH_EXPIRED') {
            this._clearSessionAndNotify('invalid_session');
            return { authenticated: false, demo: false, expired: true, user: null };
          }
          throw err;
        }
      }

      return { authenticated: true, demo: false, user: this.session.user };
    }

    async sendMagicLink(email, redirectTo) {
      if (!Domain.isValidEmail(email)) {
        return { ok: false, error: 'Please enter a valid email address.' };
      }
      await this._request('/auth/v1/otp', {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify({
          email: email.trim().toLowerCase(),
          create_user: this.allowSelfSignup,
          options: redirectTo ? { emailRedirectTo: redirectTo } : undefined
        })
      });
      return { ok: true };
    }

    async signUpWithPassword(email, password, displayName, redirectTo) {
      if (!this.allowSelfSignup) {
        return { ok: false, error: 'Self sign-up is disabled. Ask the owner to invite your email.' };
      }
      if (!Domain.isValidEmail(email)) {
        return { ok: false, error: 'Please enter a valid email address.' };
      }
      if (typeof password !== 'string' || password.length < 8) {
        return { ok: false, error: 'Password must be at least 8 characters long.' };
      }
      const cleanName = String(displayName || '').trim().slice(0, 60) || 'Saver';
      const path = redirectTo
        ? `/auth/v1/signup?redirect_to=${encodeURIComponent(redirectTo)}`
        : '/auth/v1/signup';
      const data = await this._request(path, {
        method: 'POST',
        headers: {
          apikey: this.anonKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          email: email.trim().toLowerCase(),
          password,
          data: { display_name: cleanName }
        })
      });
      // Auto-confirm ON returns access_token immediately; otherwise user must verify email first
      if (data && data.access_token) {
        this._saveSession(data);
        return { ok: true, requiresEmailConfirm: false, user: this.session ? this.session.user : null };
      }
      return { ok: true, requiresEmailConfirm: true, user: (data && data.user) || data || null };
    }

    async signInWithPassword(email, password) {
      if (!Domain.isValidEmail(email) || !password) {
        return { ok: false, error: 'Email and password are required.' };
      }
      const data = await this._request('/auth/v1/token?grant_type=password', {
        method: 'POST',
        headers: {
          apikey: this.anonKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ email: email.trim().toLowerCase(), password })
      });
      this._saveSession(data);
      return { ok: true, user: this.session ? this.session.user : null };
    }

    async signOut() {
      const token = this.session && this.session.access_token;
      try {
        if (token) {
          await this._request('/auth/v1/logout', {
            method: 'POST',
            headers: {
              apikey: this.anonKey,
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json'
            }
          });
        }
      } catch (_err) {
        // Clear local session regardless of network failure
      }
      this._refreshPromise = null;
      this._saveSession(null);
      return { ok: true };
    }

    consumeCallbackUrl(hashStr, searchStr) {
      const h = String(hashStr || '');
      const s = String(searchStr || '');
      const hasToken = /(?:^|[#&])(access_token|refresh_token)=/.test(h);
      const hasError = /(?:^|[#&])(error|error_description)=/.test(h) || /(?:^|[?&])(error|error_description|code)=/.test(s);
      if (!hasToken && !hasError) {
        return { handled: false, shouldCleanUrl: false };
      }

      const hParams = new URLSearchParams(h.replace(/^#/, ''));
      const sParams = new URLSearchParams(s.replace(/^\?/, ''));
      const errorMsg = hParams.get('error_description') || sParams.get('error_description') || hParams.get('error') || sParams.get('error');
      if (errorMsg) {
        this._clearSessionAndNotify('callback_error');
        return { handled: true, shouldCleanUrl: true, ok: false, error: errorMsg };
      }

      const accessToken = hParams.get('access_token');
      if (!accessToken) {
        return { handled: true, shouldCleanUrl: true, ok: false, error: 'Missing access token in callback URL.' };
      }

      const expiresInRaw = Number(hParams.get('expires_in') || 3600);
      const expiresAtRaw = Number(hParams.get('expires_at') || 0);
      this._saveSession({
        access_token: accessToken,
        refresh_token: hParams.get('refresh_token') || '',
        token_type: hParams.get('token_type') || 'bearer',
        expires_in: Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? expiresInRaw : 3600,
        expires_at: Number.isFinite(expiresAtRaw) && expiresAtRaw > 0 ? expiresAtRaw : undefined,
        user: null
      });
      return { handled: true, shouldCleanUrl: true, ok: true };
    }

    captureHashSession(hashStr) {
      const res = this.consumeCallbackUrl(hashStr, '');
      return Boolean(res.ok);
    }

    async loadAll() {
      if (!this.session || !this.session.user) {
        const s = await this.getSession();
        if (!s.authenticated) {
          const err = new Error('Session expired. Please sign in again.');
          err.status = 401;
          err.code = 'AUTH_EXPIRED';
          throw err;
        }
      }
      const [deposits, profiles, activity, pending] = await Promise.all([
        this._authedRequest('/rest/v1/challenge_deposits?select=id,amount,deposit_date,source,note,idempotency_key,created_at,updated_at&order=deposit_date.desc,created_at.desc', {
          method: 'GET'
        }),
        this._authedRequest('/rest/v1/profiles?select=display_name,email,challenge_start_date,preferred_mode,timezone,remind_daily_morning,remind_evening_nudge,remind_weekly_summary,remind_monthly_summary,remind_milestones&limit=1', {
          method: 'GET'
        }),
        this._authedRequest('/rest/v1/activity_log?select=id,actor_source,action,amount,metadata,created_at&order=created_at.desc&limit=50', {
          method: 'GET'
        }),
        this._authedRequest('/rest/v1/pending_email_confirmations?status=eq.pending&select=id,candidate_amounts,deposit_date,raw_snippet,verification_reason,expires_at&order=created_at.desc', {
          method: 'GET'
        }).catch((err) => {
          if (err && (err.status === 401 || err.code === 'AUTH_EXPIRED')) throw err;
          return [];
        })
      ]);

      const p = (profiles && profiles[0]) || {};
      const settings = {
        displayName: p.display_name || Domain.DEFAULT_SETTINGS.displayName,
        email: p.email || (this.session && this.session.user && this.session.user.email) || '',
        challengeStartDate: p.challenge_start_date || this.todayFn(),
        preferredMode: p.preferred_mode || 'sequential',
        timezone: p.timezone || Domain.DEFAULT_TIMEZONE,
        reminders: {
          dailyMorning: p.remind_daily_morning !== false,
          eveningNudge: p.remind_evening_nudge !== false,
          weeklySummary: p.remind_weekly_summary !== false,
          monthlySummary: p.remind_monthly_summary !== false,
          milestones: p.remind_milestones !== false
        }
      };

      return {
        deposits: Array.isArray(deposits) ? deposits : [],
        settings,
        activityLog: (Array.isArray(activity) ? activity : []).map((a) => ({
          id: a.id,
          actor_source: a.actor_source,
          action: a.action,
          amount: a.amount,
          detail: (a.metadata && a.metadata.detail) || a.action,
          created_at: a.created_at
        })),
        pendingConfirmations: Array.isArray(pending) ? pending : []
      };
    }

    async recordDeposit({ amount, date, source, note, idempotencyKey }) {
      const check = Domain.validateDepositAmount(amount, null);
      if (!check.ok) return check;
      const depositDate = Domain.isValidDateISO(date) ? date : this.todayFn();
      const key = idempotencyKey || Domain.generateId('web');

      try {
        const res = await this._authedRequest('/rest/v1/rpc/record_deposit', {
          method: 'POST',
          body: JSON.stringify({
            p_amount: check.amount,
            p_deposit_date: depositDate,
            p_source: Domain.normalizeSource(source),
            p_idempotency_key: key,
            p_email_message_id: null,
            p_note: String(note || '').trim().slice(0, 200)
          })
        });
        return res;
      } catch (err) {
        if (err.status === 409 || err.code === '23505') {
          return {
            ok: false,
            code: 'ALREADY_COMPLETED',
            error: `₹${check.amount} is already completed.`
          };
        }
        return { ok: false, code: 'NETWORK_OR_DB_ERROR', error: err.message };
      }
    }

    async editDeposit({ id, newAmount, newDate, note }) {
      const check = Domain.validateDepositAmount(newAmount, null);
      if (!check.ok) return check;
      try {
        return await this._authedRequest('/rest/v1/rpc/edit_deposit_amount', {
          method: 'POST',
          body: JSON.stringify({
            p_deposit_id: id,
            p_new_amount: check.amount,
            p_new_date: newDate,
            p_note: note !== undefined ? String(note || '').trim().slice(0, 200) : null
          })
        });
      } catch (err) {
        return { ok: false, code: err.code || 'UPDATE_ERROR', error: err.message };
      }
    }

    async undoDeposit(id, idempotencyKey) {
      try {
        return await this._authedRequest('/rest/v1/rpc/undo_deposit', {
          method: 'POST',
          body: JSON.stringify({
            p_deposit_id: id,
            p_idempotency_key: idempotencyKey || `undo:${id}`
          })
        });
      } catch (err) {
        return { ok: false, code: err.code || 'UNDO_ERROR', error: err.message };
      }
    }

    async resolvePendingConfirmation(confirmationId, decision, idempotencyKey) {
      try {
        return await this._authedRequest('/rest/v1/rpc/resolve_pending_email_confirmation', {
          method: 'POST',
          body: JSON.stringify({
            p_confirmation_id: confirmationId,
            p_decision: decision,
            p_idempotency_key: idempotencyKey || `confirm_email:${confirmationId}`
          })
        });
      } catch (err) {
        return { ok: false, code: err.code || 'CONFIRM_ERROR', error: err.message };
      }
    }

    async updateSettings(patch) {
      const payload = {};
      if (patch.displayName !== undefined) payload.display_name = String(patch.displayName).trim().slice(0, 60);
      if (patch.email !== undefined) {
        if (!Domain.isValidEmail(patch.email)) {
          return { ok: false, code: 'INVALID_EMAIL', error: 'Please enter a valid email address.' };
        }
        payload.email = patch.email.trim().toLowerCase();
      }
      if (patch.challengeStartDate !== undefined) {
        if (!Domain.isValidDateISO(patch.challengeStartDate)) {
          return { ok: false, code: 'INVALID_DATE', error: 'Please select a valid start date.' };
        }
        payload.challenge_start_date = patch.challengeStartDate;
      }
      if (patch.preferredMode !== undefined && Domain.VALID_MODES.includes(patch.preferredMode)) {
        payload.preferred_mode = patch.preferredMode;
      }
      if (patch.reminders) {
        payload.remind_daily_morning = Boolean(patch.reminders.dailyMorning);
        payload.remind_evening_nudge = Boolean(patch.reminders.eveningNudge);
        payload.remind_weekly_summary = Boolean(patch.reminders.weeklySummary);
        payload.remind_monthly_summary = Boolean(patch.reminders.monthlySummary);
        payload.remind_milestones = Boolean(patch.reminders.milestones);
      }

      const userId = this.session && this.session.user && this.session.user.id;
      if (!userId) {
        return { ok: false, code: 'AUTH_REQUIRED', error: 'Please sign in first.' };
      }
      try {
        await this._authedRequest(`/rest/v1/profiles?user_id=eq.${encodeURIComponent(userId)}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify(payload)
        });
        return { ok: true };
      } catch (err) {
        return { ok: false, code: 'SETTINGS_ERROR', error: err.message };
      }
    }
  }

  function createStore(config, options) {
    const cfg = config || {};
    const hasSupabase =
      !cfg.DEMO_MODE &&
      typeof cfg.SUPABASE_URL === 'string' &&
      cfg.SUPABASE_URL.startsWith('https://') &&
      typeof cfg.SUPABASE_ANON_KEY === 'string' &&
      cfg.SUPABASE_ANON_KEY.length > 20;

    if (hasSupabase) {
      return new SupabaseStore(cfg, options);
    }
    return new LocalDemoStore(options);
  }

  return {
    DEMO_STORAGE_KEY,
    SESSION_STORAGE_KEY,
    validatePublicKeySanity,
    createMemoryStorage,
    LocalDemoStore,
    SupabaseStore,
    createStore
  };
});
