/**
 * Save365 — Apps Script Configuration Loader
 *
 * ALL secrets are read strictly from Script Properties (Project Settings -> Script Properties).
 * NEVER hardcode NVIDIA_API_KEY, SUPABASE_SERVICE_ROLE_KEY, or personal emails in source files.
 *
 * Multi-user support (optional — choose ONE):
 *   AUTHORIZED_USERS_JSON      Recommended explicit allowlist array of objects:
 *                              [{"userId":"uuid-1","email":"u1@gmail.com","displayName":"Arpit"},
 *                               {"userId":"uuid-2","email":"u2@gmail.com","displayName":"Friend"}]
 *   MULTI_USER_MODE            'true' to load all profiles from Supabase `public.profiles`
 *                              (only enable when self-signup is controlled/invite-only!)
 *
 * Legacy single-user fallback (used if AUTHORIZED_USERS_JSON is unset and MULTI_USER_MODE != 'true'):
 *   AUTHORIZED_USER_ID         UUID from Supabase auth.users for this Save365 user
 *   AUTHORIZED_USER_EMAIL      Exact email address allowed to send reply commands
 *
 * Optional Script Properties:
 *   NVIDIA_API_KEY             NVIDIA NIM API key (if omitted, deterministic fallback parser is used)
 *   NVIDIA_MODEL               Configurable model ID (set after running discoverNvidiaModels())
 *   NVIDIA_BASE_URL            Default: https://integrate.api.nvidia.com/v1
 *   DISPLAY_NAME               Default: Arpit
 *   WEB_APP_URL                Your GitHub Pages URL for footer links in reminder emails
 *   GMAIL_PROCESSED_LABEL      Default: Save365/Processed
 *   GMAIL_REJECTED_LABEL       Default: Save365/Rejected
 *   ALLOW_SELF_EMAIL_IN_TEST   'false' by default; set 'true' only if Gmail sender == recipient
 */
var Save365Config = (function () {
  var DEFAULTS = {
    NVIDIA_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    NVIDIA_MODEL: '',
    DISPLAY_NAME: 'Arpit',
    TIMEZONE: 'Asia/Kolkata',
    TARGET_TOTAL: 66795,
    MIN_AMOUNT: 1,
    MAX_AMOUNT: 365,
    MILESTONES: [10, 25, 50, 75, 100],
    GMAIL_PROCESSED_LABEL: 'Save365/Processed',
    GMAIL_REJECTED_LABEL: 'Save365/Rejected',
    MAX_EMAIL_CHARS: 1500
  };

  function getProps() {
    var ps = PropertiesService.getScriptProperties();
    return ps ? ps.getProperties() : {};
  }

  function load() {
    var p = getProps();
    return {
      automationEnabled: String(p.SAVE365_AUTOMATION_ENABLED || 'false').toLowerCase() === 'true',
      supabaseUrl: String(p.SUPABASE_URL || '').replace(/\/+$/, ''),
      supabaseServiceRoleKey: String(p.SUPABASE_SERVICE_ROLE_KEY || ''),
      authorizedUserId: String(p.AUTHORIZED_USER_ID || '').trim(),
      authorizedUserEmail: String(p.AUTHORIZED_USER_EMAIL || '').trim().toLowerCase(),
      authorizedUsersJson: String(p.AUTHORIZED_USERS_JSON || '').trim(),
      multiUserMode: String(p.MULTI_USER_MODE || 'false').toLowerCase() === 'true',
      nvidiaApiKey: String(p.NVIDIA_API_KEY || '').trim(),
      nvidiaBaseUrl: String(p.NVIDIA_BASE_URL || DEFAULTS.NVIDIA_BASE_URL).replace(/\/+$/, ''),
      nvidiaModel: String(p.NVIDIA_MODEL || DEFAULTS.NVIDIA_MODEL).trim(),
      displayName: String(p.DISPLAY_NAME || DEFAULTS.DISPLAY_NAME).trim(),
      webAppUrl: String(p.WEB_APP_URL || '').trim(),
      processedLabel: String(p.GMAIL_PROCESSED_LABEL || DEFAULTS.GMAIL_PROCESSED_LABEL).trim(),
      rejectedLabel: String(p.GMAIL_REJECTED_LABEL || DEFAULTS.GMAIL_REJECTED_LABEL).trim(),
      timezone: DEFAULTS.TIMEZONE,
      targetTotal: DEFAULTS.TARGET_TOTAL,
      minAmount: DEFAULTS.MIN_AMOUNT,
      maxAmount: DEFAULTS.MAX_AMOUNT,
      milestones: DEFAULTS.MILESTONES,
      maxEmailChars: DEFAULTS.MAX_EMAIL_CHARS
    };
  }

  function normalizeUserEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var userId = String(raw.userId || raw.user_id || '').trim();
    var email = String(raw.email || '').trim().toLowerCase();
    var displayName = String(raw.displayName || raw.display_name || 'Saver').trim().slice(0, 60) || 'Saver';
    if (!userId || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return null;
    return { userId: userId, email: email, displayName: displayName };
  }

  /**
   * Deduplicate authorized users by normalized email.
   * If two different userIds share the same email, drop BOTH (fail closed — never misroute!).
   */
  function deduplicateUsersByEmail(entries) {
    var counts = {};
    var normalized = [];
    for (var i = 0; i < (entries || []).length; i++) {
      var u = normalizeUserEntry(entries[i]);
      if (!u) continue;
      normalized.push(u);
      counts[u.email] = (counts[u.email] || 0) + 1;
    }
    var seenIds = {};
    return normalized.filter(function (u) {
      if (counts[u.email] !== 1) return false;
      if (seenIds[u.userId]) return false;
      seenIds[u.userId] = true;
      return true;
    });
  }

  function resolveAuthorizedUsers(cfg, db) {
    if (cfg.authorizedUsersJson) {
      var parsed = JSON.parse(cfg.authorizedUsersJson);
      if (!Array.isArray(parsed)) {
        throw new Error('AUTHORIZED_USERS_JSON must be a JSON array.');
      }
      return deduplicateUsersByEmail(parsed);
    }
    if (cfg.multiUserMode && db && typeof db.listProfiles === 'function') {
      var profiles = db.listProfiles();
      return deduplicateUsersByEmail(profiles);
    }
    return deduplicateUsersByEmail([
      {
        userId: cfg.authorizedUserId,
        email: cfg.authorizedUserEmail,
        displayName: cfg.displayName
      }
    ]);
  }

  function validateRequired(cfg) {
    var missing = [];
    if (!cfg.supabaseUrl) missing.push('SUPABASE_URL');
    if (!cfg.supabaseServiceRoleKey) missing.push('SUPABASE_SERVICE_ROLE_KEY');
    var hasUserSource =
      Boolean(cfg.authorizedUsersJson) ||
      Boolean(cfg.multiUserMode) ||
      (Boolean(cfg.authorizedUserId) && Boolean(cfg.authorizedUserEmail));
    if (!hasUserSource) {
      missing.push('AUTHORIZED_USERS_JSON (or MULTI_USER_MODE=true, or AUTHORIZED_USER_ID + AUTHORIZED_USER_EMAIL)');
    }
    return { ok: missing.length === 0, missing: missing };
  }

  return {
    DEFAULTS: DEFAULTS,
    load: load,
    validateRequired: validateRequired,
    deduplicateUsersByEmail: deduplicateUsersByEmail,
    resolveAuthorizedUsers: resolveAuthorizedUsers
  };
})();

if (typeof module === 'object' && module.exports) {
  module.exports = Save365Config;
}
