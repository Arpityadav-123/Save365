'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('frontend files contain no secret keys or credentials', () => {
  const files = [
    'index.html',
    'css/styles.css',
    'js/config.example.js',
    'js/domain.js',
    'js/storage.js',
    'js/ui.js',
    'js/app.js',
    'sw.js',
    'manifest.webmanifest'
  ];
  const forbiddenPatterns = [
    /nvapi-[A-Za-z0-9_-]{10,}/,
    /sk-[A-Za-z0-9_-]{20,}/,
    /SUPABASE_SERVICE_ROLE_KEY\s*[:=]\s*['"][^'"]+['"]/,
    /NVIDIA_API_KEY\s*[:=]\s*['"][^'"]+['"]/
  ];
  for (const rel of files) {
    const content = readText(rel);
    for (const pat of forbiddenPatterns) {
      assert.equal(pat.test(content), false, `Potential secret pattern found in ${rel}: ${pat}`);
    }
  }
});

test('manifest.webmanifest is valid JSON with icons that exist on disk', () => {
  const manifest = JSON.parse(readText('manifest.webmanifest'));
  assert.equal(manifest.short_name, 'Save365');
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);
  for (const icon of manifest.icons) {
    const rel = icon.src.replace(/^\.\//, '');
    assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `Missing icon: ${rel}`);
  }
});

test('index.html has exactly three screens, clean meta CSP without ignored frame-ancestors, in-modal edit error, and honest history copy', () => {
  const html = readText('index.html');
  const screens = html.match(/id="screen-[a-z]+"/g) || [];
  assert.deepEqual(screens, ['id="screen-home"', 'id="screen-history"', 'id="screen-settings"']);
  assert.ok(html.includes('Content-Security-Policy'));
  assert.equal(html.includes('frame-ancestors'), false);
  assert.ok(html.includes('id="edit-error"'));
  assert.ok(html.includes('role="alert"'));
  assert.equal(/Permanent date-wise log/i.test(html), false);

  const appJs = readText('js/app.js');
  assert.ok(appJs.includes('setEditError('));
  assert.ok(appJs.includes('window.scrollTo('));
  assert.ok(appJs.includes("state.selectionMode !== 'sequential'"));
});

test('supabase/schema.sql enforces RLS, unified atomic path, immutable audit, and RPC lockdown', () => {
  const sql = readText('supabase/schema.sql');
  const tables = [
    'profiles',
    'challenge_deposits',
    'idempotency_records',
    'reminder_threads',
    'processed_emails',
    'pending_email_confirmations',
    'notification_log',
    'activity_log'
  ];
  for (const t of tables) {
    assert.ok(sql.includes(`ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY;`), `Missing ENABLE RLS for ${t}`);
    assert.ok(sql.includes(`ALTER TABLE public.${t} FORCE ROW LEVEL SECURITY;`), `Missing FORCE RLS for ${t}`);
  }
  assert.ok(sql.includes('CONSTRAINT uq_user_amount UNIQUE (user_id, amount)'));
  assert.ok(sql.includes('CONSTRAINT uq_user_gmail_message UNIQUE (user_id, gmail_message_id)'));
  assert.ok(sql.includes('CONSTRAINT uq_user_notification_slot UNIQUE (user_id, notification_type, period_key)'));
  assert.ok(sql.includes('DROP POLICY IF EXISTS deposits_insert_own ON public.challenge_deposits;'));
  assert.ok(sql.includes('DROP POLICY IF EXISTS deposits_update_own ON public.challenge_deposits;'));
  assert.ok(sql.includes('DROP POLICY IF EXISTS deposits_delete_own ON public.challenge_deposits;'));
  assert.ok(sql.includes('DROP POLICY IF EXISTS activity_insert_own ON public.activity_log;'));
  assert.equal(/CREATE POLICY deposits_(insert|update|delete)_own/i.test(sql), false);
  assert.equal(/CREATE POLICY activity_insert_own/i.test(sql), false);
  assert.ok(sql.includes('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.challenge_deposits'));
  assert.ok(sql.includes('REVOKE UPDATE, DELETE, TRUNCATE ON public.activity_log FROM service_role;'));
  assert.ok(sql.includes('public._apply_deposits_atomic('));
  assert.ok(sql.includes('REVOKE ALL ON FUNCTION public._apply_deposits_atomic'));
  assert.ok(sql.includes('REVOKE ALL ON FUNCTION public.compute_user_summary(UUID, DATE) FROM PUBLIC, anon, authenticated;'));
  assert.ok(sql.includes('REVOKE ALL ON FUNCTION public.process_email_reply_tx'));
  assert.ok(sql.includes('TO service_role;'));
  assert.ok(sql.includes('trg_activity_log_immutable'));
  assert.ok(sql.includes('prevent_audit_mutation'));

  // Verify synthetic-only SQL Editor verification script guarantees rollback & effective privilege checks
  const verifySql = readText('supabase/rls_verification.sql');
  assert.ok(/^BEGIN;/m.test(verifySql));
  assert.ok(/^ROLLBACK;\s*$/m.test(verifySql));
  assert.ok(verifySql.includes('has_table_privilege('));
  assert.ok(verifySql.includes('has_function_privilege('));
  assert.ok(verifySql.includes('relforcerowsecurity'));
  assert.ok(verifySql.includes('@example.invalid'));
  assert.equal(/COMMIT;/i.test(verifySql), false);

  // Ensure automation defaults strictly OFF in Apps Script config
  const cfgGs = readText('apps-script/Config.gs');
  assert.ok(cfgGs.includes("SAVE365_AUTOMATION_ENABLED || 'false'"));
});
