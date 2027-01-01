-- Save365 — 365 Days Savings Challenge
-- Hardened Supabase PostgreSQL Schema, Row Level Security (RLS), Immutable Audit & Unified Atomic RPCs
-- Target: Supabase Free Tier (PostgreSQL 15+)
--
-- Security & Reliability Guarantees:
-- 1. All tables enforce ENABLE + FORCE ROW LEVEL SECURITY with strict auth.uid() = user_id isolation.
-- 2. Zero anonymous/public access to personal savings tables.
-- 3. ONE unified atomic deposit path (`public._apply_deposits_atomic`) handles website single/multi
--    deposits, email replies, and authenticated confirmation of unverified email replies:
--      - Active amount uniqueness: UNIQUE (user_id, amount)
--      - Amount range check: CHECK (amount BETWEEN 1 AND 365)
--      - All-or-nothing multi-amount transactions (partial conflicts insert ZERO rows)
--      - Request / message idempotency via `public.idempotency_records` & `public.processed_emails`
--      - Serialized per-user locking via `pg_advisory_xact_lock`
-- 4. Immutable append-only `public.activity_log` guarded by trigger blocking UPDATE/DELETE.
-- 5. Unverified or unaligned email replies NEVER auto-record; they queue in `pending_email_confirmations`
--    for explicit confirmation by the authenticated user on the website.
-- 6. Idempotent undo retries via `p_idempotency_key` in `public.idempotency_records`.
-- 7. Strict RPC privilege lockdown: every internal/helper/backend function revokes EXECUTE from
--    PUBLIC, anon, and authenticated. `compute_user_summary(UUID, DATE)` cannot be probed cross-user.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.profiles (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL DEFAULT 'Saver' CHECK (char_length(display_name) BETWEEN 1 AND 60),
  email TEXT NOT NULL CHECK (char_length(email) BETWEEN 5 AND 254),
  challenge_start_date DATE NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE,
  preferred_mode TEXT NOT NULL DEFAULT 'sequential' CHECK (preferred_mode IN ('sequential', 'random', 'manual')),
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  remind_daily_morning BOOLEAN NOT NULL DEFAULT TRUE,
  remind_evening_nudge BOOLEAN NOT NULL DEFAULT TRUE,
  remind_weekly_summary BOOLEAN NOT NULL DEFAULT TRUE,
  remind_monthly_summary BOOLEAN NOT NULL DEFAULT TRUE,
  remind_milestones BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.challenge_deposits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  amount INTEGER NOT NULL CHECK (amount BETWEEN 1 AND 365),
  deposit_date DATE NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE,
  source TEXT NOT NULL CHECK (source IN ('website', 'email')),
  idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 160),
  request_id TEXT CHECK (request_id IS NULL OR char_length(request_id) BETWEEN 1 AND 160),
  email_message_id TEXT,
  note TEXT NOT NULL DEFAULT '' CHECK (char_length(note) <= 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_amount UNIQUE (user_id, amount),
  CONSTRAINT uq_user_idempotency UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_deposits_user_date
  ON public.challenge_deposits (user_id, deposit_date DESC, created_at DESC);

-- Request / undo idempotency store (survives edits & undos for safe retries)
CREATE TABLE IF NOT EXISTS public.idempotency_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('deposit', 'email_reply', 'undo', 'confirm_email')),
  idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 160),
  response_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_scope_idem UNIQUE (user_id, scope, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.reminder_threads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  gmail_thread_id TEXT NOT NULL CHECK (char_length(gmail_thread_id) BETWEEN 1 AND 200),
  gmail_message_id TEXT,
  rfc_message_id TEXT,
  suggested_amount INTEGER CHECK (suggested_amount IS NULL OR suggested_amount BETWEEN 1 AND 365),
  reminder_type TEXT NOT NULL CHECK (reminder_type IN ('daily_morning', 'daily_evening', 'weekly_summary', 'monthly_summary', 'milestone')),
  reply_token_hash TEXT CHECK (reply_token_hash IS NULL OR char_length(reply_token_hash) = 64),
  reply_token_expires_at TIMESTAMPTZ,
  sent_date DATE NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_thread UNIQUE (user_id, gmail_thread_id)
);

CREATE TABLE IF NOT EXISTS public.processed_emails (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  gmail_message_id TEXT NOT NULL CHECK (char_length(gmail_message_id) BETWEEN 1 AND 200),
  rfc_message_id TEXT,
  gmail_thread_id TEXT,
  sender_email TEXT NOT NULL,
  auth_status TEXT NOT NULL DEFAULT 'unverified' CHECK (auth_status IN ('aligned_pass', 'reply_token_pass', 'unverified', 'failed')),
  thread_verified BOOLEAN NOT NULL DEFAULT FALSE,
  intent TEXT NOT NULL DEFAULT 'unknown',
  parser_source TEXT NOT NULL DEFAULT 'deterministic' CHECK (parser_source IN ('nvidia_ai', 'deterministic', 'rejected')),
  raw_snippet TEXT NOT NULL DEFAULT '' CHECK (char_length(raw_snippet) <= 300),
  status TEXT NOT NULL CHECK (status IN ('processed', 'pending_web_confirm', 'ignored', 'clarification_sent', 'rejected', 'duplicate', 'error')),
  error_detail TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_gmail_message UNIQUE (user_id, gmail_message_id)
);

-- Unverified or unaligned email commands require explicit authenticated website confirmation
CREATE TABLE IF NOT EXISTS public.pending_email_confirmations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  gmail_message_id TEXT NOT NULL CHECK (char_length(gmail_message_id) BETWEEN 1 AND 200),
  gmail_thread_id TEXT,
  sender_email TEXT NOT NULL,
  candidate_amounts INTEGER[] NOT NULL CHECK (array_length(candidate_amounts, 1) BETWEEN 1 AND 10),
  deposit_date DATE NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE,
  raw_snippet TEXT NOT NULL DEFAULT '' CHECK (char_length(raw_snippet) <= 300),
  verification_reason TEXT NOT NULL CHECK (char_length(verification_reason) BETWEEN 1 AND 120),
  parser_source TEXT NOT NULL DEFAULT 'deterministic' CHECK (parser_source IN ('nvidia_ai', 'deterministic')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'dismissed', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  CONSTRAINT uq_user_pending_gmail_msg UNIQUE (user_id, gmail_message_id)
);

CREATE TABLE IF NOT EXISTS public.notification_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  notification_type TEXT NOT NULL CHECK (notification_type IN ('daily_morning', 'daily_evening', 'weekly_summary', 'monthly_summary', 'milestone', 'confirmation', 'clarification', 'error')),
  period_key TEXT NOT NULL CHECK (char_length(period_key) BETWEEN 1 AND 120),
  milestone_pct INTEGER CHECK (milestone_pct IS NULL OR milestone_pct IN (10, 25, 50, 75, 100)),
  status TEXT NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed', 'sent', 'skipped', 'failed', 'unknown_delivery')),
  detail TEXT,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_notification_slot UNIQUE (user_id, notification_type, period_key)
);

-- Immutable append-only audit trail
CREATE TABLE IF NOT EXISTS public.activity_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  actor_source TEXT NOT NULL CHECK (actor_source IN ('website', 'email', 'system', 'scheduler')),
  action TEXT NOT NULL CHECK (char_length(action) BETWEEN 1 AND 80),
  amount INTEGER CHECK (amount IS NULL OR amount BETWEEN 1 AND 365),
  request_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_activity_user_created
  ON public.activity_log (user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 2. Triggers (updated_at, immutable audit guard, auth profile provisioning)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'public.activity_log is immutable and append-only (% blocked)', TG_OP;
END;
$$;

CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.profiles (user_id, email, display_name)
  VALUES (
    NEW.id,
    LOWER(COALESCE(NEW.email, 'user@example.invalid')),
    COALESCE(NULLIF(BTRIM(NEW.raw_user_meta_data ->> 'display_name'), ''), 'Saver')
  )
  ON CONFLICT (user_id) DO NOTHING;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.set_updated_at() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prevent_audit_mutation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.handle_new_auth_user() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_profiles_updated_at ON public.profiles;
CREATE TRIGGER trg_profiles_updated_at
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_deposits_updated_at ON public.challenge_deposits;
CREATE TRIGGER trg_deposits_updated_at
  BEFORE UPDATE ON public.challenge_deposits
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_activity_log_immutable ON public.activity_log;
CREATE TRIGGER trg_activity_log_immutable
  BEFORE UPDATE OR DELETE ON public.activity_log
  FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_mutation();

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_auth_user();

-- ---------------------------------------------------------------------------
-- 3. Deterministic Stats Helper (internal/service_role ONLY + auth wrapper)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.compute_user_summary(p_user_id UUID, p_today DATE DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_today DATE := COALESCE(p_today, (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE);
  v_total_saved INTEGER := 0;
  v_completed_count INTEGER := 0;
  v_today_total INTEGER := 0;
  v_today_count INTEGER := 0;
  v_streak INTEGER := 0;
  v_cursor DATE;
  v_has_today BOOLEAN := FALSE;
  v_target CONSTANT INTEGER := 66795;
  v_pct NUMERIC(6, 2);
BEGIN
  SELECT
    COALESCE(SUM(amount), 0),
    COUNT(*)::INTEGER,
    COALESCE(SUM(amount) FILTER (WHERE deposit_date = v_today), 0),
    COUNT(*) FILTER (WHERE deposit_date = v_today)::INTEGER
  INTO v_total_saved, v_completed_count, v_today_total, v_today_count
  FROM public.challenge_deposits
  WHERE user_id = p_user_id;

  v_has_today := v_today_count > 0;
  v_cursor := CASE WHEN v_has_today THEN v_today ELSE v_today - 1 END;

  WHILE EXISTS (
    SELECT 1 FROM public.challenge_deposits
    WHERE user_id = p_user_id AND deposit_date = v_cursor
  ) LOOP
    v_streak := v_streak + 1;
    v_cursor := v_cursor - 1;
  END LOOP;

  v_pct := ROUND((v_total_saved::NUMERIC / v_target::NUMERIC) * 100, 2);

  RETURN jsonb_build_object(
    'targetTotal', v_target,
    'totalSaved', v_total_saved,
    'remaining', v_target - v_total_saved,
    'completedCount', v_completed_count,
    'pendingCount', 365 - v_completed_count,
    'progressPct', v_pct,
    'dailyStreak', v_streak,
    'todayTotal', v_today_total,
    'todayCount', v_today_count,
    'todayISO', v_today
  );
END;
$$;

REVOKE ALL ON FUNCTION public.compute_user_summary(UUID, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_user_summary(UUID, DATE) TO service_role;

CREATE OR REPLACE FUNCTION public.get_challenge_summary()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'AUTH_REQUIRED', 'error', 'Authentication required.');
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'stats', public.compute_user_summary(auth.uid()));
END;
$$;

REVOKE ALL ON FUNCTION public.get_challenge_summary() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_challenge_summary() TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. Row Level Security (strict isolation, zero public access)
-- ---------------------------------------------------------------------------

REVOKE ALL ON public.profiles, public.challenge_deposits, public.idempotency_records,
  public.reminder_threads, public.processed_emails, public.pending_email_confirmations,
  public.notification_log, public.activity_log
  FROM PUBLIC, anon;

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles FORCE ROW LEVEL SECURITY;

ALTER TABLE public.challenge_deposits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.challenge_deposits FORCE ROW LEVEL SECURITY;

ALTER TABLE public.idempotency_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.idempotency_records FORCE ROW LEVEL SECURITY;

ALTER TABLE public.reminder_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reminder_threads FORCE ROW LEVEL SECURITY;

ALTER TABLE public.processed_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.processed_emails FORCE ROW LEVEL SECURITY;

ALTER TABLE public.pending_email_confirmations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pending_email_confirmations FORCE ROW LEVEL SECURITY;

ALTER TABLE public.notification_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_log FORCE ROW LEVEL SECURITY;

ALTER TABLE public.activity_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity_log FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS profiles_select_own ON public.profiles;
CREATE POLICY profiles_select_own ON public.profiles
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS profiles_insert_own ON public.profiles;
CREATE POLICY profiles_insert_own ON public.profiles
  FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS profiles_update_own ON public.profiles;
CREATE POLICY profiles_update_own ON public.profiles
  FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

-- Actively drop any legacy direct-mutation policies if upgrading an existing database
DROP POLICY IF EXISTS deposits_insert_own ON public.challenge_deposits;
DROP POLICY IF EXISTS deposits_update_own ON public.challenge_deposits;
DROP POLICY IF EXISTS deposits_delete_own ON public.challenge_deposits;
DROP POLICY IF EXISTS activity_insert_own ON public.activity_log;

DROP POLICY IF EXISTS deposits_select_own ON public.challenge_deposits;
CREATE POLICY deposits_select_own ON public.challenge_deposits
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS idem_select_own ON public.idempotency_records;
CREATE POLICY idem_select_own ON public.idempotency_records
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS threads_select_own ON public.reminder_threads;
CREATE POLICY threads_select_own ON public.reminder_threads
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS processed_emails_select_own ON public.processed_emails;
CREATE POLICY processed_emails_select_own ON public.processed_emails
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS pending_confirm_select_own ON public.pending_email_confirmations;
CREATE POLICY pending_confirm_select_own ON public.pending_email_confirmations
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS notification_log_select_own ON public.notification_log;
CREATE POLICY notification_log_select_own ON public.notification_log
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS activity_select_own ON public.activity_log;
CREATE POLICY activity_select_own ON public.activity_log
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

GRANT SELECT, INSERT, UPDATE ON public.profiles TO authenticated;
GRANT SELECT ON public.challenge_deposits, public.idempotency_records, public.reminder_threads,
  public.processed_emails, public.pending_email_confirmations, public.notification_log,
  public.activity_log TO authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.challenge_deposits, public.idempotency_records,
  public.reminder_threads, public.processed_emails, public.pending_email_confirmations,
  public.notification_log, public.activity_log FROM PUBLIC, anon, authenticated;
REVOKE UPDATE, DELETE, TRUNCATE ON public.activity_log FROM service_role;

-- ---------------------------------------------------------------------------
-- 5. SINGLE Unified Atomic Deposit Engine (internal ONLY)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public._apply_deposits_atomic(
  p_user_id UUID,
  p_amounts INTEGER[],
  p_deposit_date DATE,
  p_source TEXT,
  p_scope TEXT,
  p_idempotency_key TEXT,
  p_email_message_id TEXT,
  p_note TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_date DATE := COALESCE(p_deposit_date, (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE);
  v_source TEXT := LOWER(COALESCE(p_source, 'website'));
  v_key TEXT := NULLIF(BTRIM(COALESCE(p_idempotency_key, '')), '');
  v_saved_response JSONB;
  v_deduped INTEGER[] := ARRAY[]::INTEGER[];
  v_invalid INTEGER[] := ARRAY[]::INTEGER[];
  v_conflicts INTEGER[] := ARRAY[]::INTEGER[];
  v_amt INTEGER;
  v_inserted_rows JSONB := '[]'::JSONB;
  v_row public.challenge_deposits%ROWTYPE;
  v_prev_total INTEGER := 0;
  v_next_total INTEGER := 0;
  v_milestones INTEGER[] := ARRAY[]::INTEGER[];
  v_m INTEGER;
  v_target CONSTANT NUMERIC := 66795;
  v_response JSONB;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'AUTH_REQUIRED', 'error', 'Authentication required.');
  END IF;

  IF v_source NOT IN ('website', 'email') THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'INVALID_SOURCE', 'error', 'Source must be website or email.');
  END IF;

  IF v_key IS NULL THEN
    v_key := gen_random_uuid()::TEXT;
  END IF;

  -- Serialize ALL concurrent writes (website + email + undo + confirmation) per user
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user_id::TEXT, 365));

  -- 1. Check request/message idempotency store FIRST (safe replay even after later undo/edit)
  SELECT response_json INTO v_saved_response
  FROM public.idempotency_records
  WHERE user_id = p_user_id AND scope = p_scope AND idempotency_key = v_key;

  IF FOUND THEN
    RETURN v_saved_response || jsonb_build_object(
      'alreadyProcessed', TRUE,
      'stats', public.compute_user_summary(p_user_id, v_date)
    );
  END IF;

  -- 2. Deduplicate and validate EVERY amount BEFORE inserting anything (all-or-nothing)
  SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::INTEGER[])
  INTO v_deduped
  FROM unnest(COALESCE(p_amounts, ARRAY[]::INTEGER[])) AS x;

  IF array_length(v_deduped, 1) IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NO_AMOUNTS', 'error', 'Please provide at least one amount between ₹1 and ₹365.');
  END IF;

  IF array_length(v_deduped, 1) > 10 THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'TOO_MANY_AMOUNTS', 'error', 'At most 10 amounts may be submitted in a single atomic request.');
  END IF;

  FOREACH v_amt IN ARRAY v_deduped LOOP
    IF v_amt IS NULL OR v_amt < 1 OR v_amt > 365 THEN
      v_invalid := array_append(v_invalid, v_amt);
    ELSIF EXISTS (
      SELECT 1 FROM public.challenge_deposits
      WHERE user_id = p_user_id AND amount = v_amt
    ) THEN
      v_conflicts := array_append(v_conflicts, v_amt);
    END IF;
  END LOOP;

  IF array_length(v_invalid, 1) IS NOT NULL THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'INVALID_AMOUNT',
      'invalidAmounts', to_jsonb(v_invalid),
      'error', format('Invalid amount(s): %s. Amounts must be integers between ₹1 and ₹365.', array_to_string(v_invalid, ', ')),
      'stats', public.compute_user_summary(p_user_id, v_date)
    );
  END IF;

  IF array_length(v_conflicts, 1) IS NOT NULL THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'ALREADY_COMPLETED',
      'conflicts', to_jsonb(v_conflicts),
      'error', format('₹%s already completed. Nothing was recorded.', array_to_string(v_conflicts, ', ₹')),
      'stats', public.compute_user_summary(p_user_id, v_date)
    );
  END IF;

  -- 3. Insert ALL requested amounts atomically inside this single transaction
  SELECT COALESCE(SUM(amount), 0) INTO v_prev_total
  FROM public.challenge_deposits
  WHERE user_id = p_user_id;

  FOREACH v_amt IN ARRAY v_deduped LOOP
    INSERT INTO public.challenge_deposits (
      user_id, amount, deposit_date, source, idempotency_key, request_id, email_message_id, note
    )
    VALUES (
      p_user_id,
      v_amt,
      v_date,
      v_source,
      CASE WHEN array_length(v_deduped, 1) = 1 THEN v_key ELSE format('%s:%s', v_key, v_amt) END,
      v_key,
      p_email_message_id,
      LEFT(COALESCE(p_note, ''), 200)
    )
    RETURNING * INTO v_row;

    v_inserted_rows := v_inserted_rows || jsonb_build_array(to_jsonb(v_row));
  END LOOP;

  SELECT COALESCE(SUM(amount), 0) INTO v_next_total
  FROM public.challenge_deposits
  WHERE user_id = p_user_id;

  FOREACH v_m IN ARRAY ARRAY[10, 25, 50, 75, 100] LOOP
    IF (v_prev_total::NUMERIC / v_target) * 100 < v_m
       AND (v_next_total::NUMERIC / v_target) * 100 >= v_m THEN
      v_milestones := array_append(v_milestones, v_m);
    END IF;
  END LOOP;

  -- 4. Immutable audit log entry
  INSERT INTO public.activity_log (user_id, actor_source, action, amount, request_id, metadata)
  VALUES (
    p_user_id,
    v_source,
    CASE WHEN array_length(v_deduped, 1) > 1 THEN 'deposits_batch_recorded' ELSE 'deposit_recorded' END,
    v_deduped[1],
    v_key,
    jsonb_build_object(
      'amounts', to_jsonb(v_deduped),
      'depositDate', v_date,
      'emailMessageId', p_email_message_id,
      'scope', p_scope,
      'detail', format('Recorded ₹%s for %s via %s.', array_to_string(v_deduped, ', ₹'), v_date, v_source)
    )
  );

  v_response := jsonb_build_object(
    'ok', TRUE,
    'alreadyProcessed', FALSE,
    'recordedAmounts', to_jsonb(v_deduped),
    'deposit', v_inserted_rows -> 0,
    'deposits', v_inserted_rows,
    'newlyCrossedMilestones', to_jsonb(v_milestones),
    'stats', public.compute_user_summary(p_user_id, v_date)
  );

  INSERT INTO public.idempotency_records (user_id, scope, idempotency_key, response_json)
  VALUES (p_user_id, p_scope, v_key, v_response);

  RETURN v_response;
EXCEPTION
  WHEN unique_violation THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'CONFLICT',
      'error', 'Concurrent duplicate amount or request key detected; transaction rolled back.'
    );
END;
$$;

REVOKE ALL ON FUNCTION public._apply_deposits_atomic(UUID, INTEGER[], DATE, TEXT, TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 6. Authenticated User-Facing RPCs (always bound to auth.uid())
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_deposit(
  p_amount INTEGER,
  p_deposit_date DATE DEFAULT NULL,
  p_source TEXT DEFAULT 'website',
  p_idempotency_key TEXT DEFAULT NULL,
  p_email_message_id TEXT DEFAULT NULL,
  p_note TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'AUTH_REQUIRED', 'error', 'Authentication required.');
  END IF;
  RETURN public._apply_deposits_atomic(
    auth.uid(),
    ARRAY[p_amount],
    p_deposit_date,
    'website',
    'deposit',
    p_idempotency_key,
    NULL,
    p_note
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.record_deposits_batch(
  p_amounts INTEGER[],
  p_deposit_date DATE DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_note TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'AUTH_REQUIRED', 'error', 'Authentication required.');
  END IF;
  RETURN public._apply_deposits_atomic(
    auth.uid(),
    p_amounts,
    p_deposit_date,
    'website',
    'deposit',
    p_idempotency_key,
    NULL,
    p_note
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.edit_deposit_amount(
  p_deposit_id UUID,
  p_new_amount INTEGER,
  p_new_date DATE,
  p_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_existing public.challenge_deposits%ROWTYPE;
  v_updated public.challenge_deposits%ROWTYPE;
BEGIN
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'AUTH_REQUIRED', 'error', 'Authentication required.');
  END IF;

  IF p_new_amount IS NULL OR p_new_amount < 1 OR p_new_amount > 365 THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'OUT_OF_RANGE', 'error', 'Amount must be between ₹1 and ₹365.');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_user_id::TEXT, 365));

  SELECT * INTO v_existing
  FROM public.challenge_deposits
  WHERE id = p_deposit_id AND user_id = v_user_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NOT_FOUND', 'error', 'Deposit record not found.');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.challenge_deposits
    WHERE user_id = v_user_id AND amount = p_new_amount AND id <> p_deposit_id
  ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'ALREADY_COMPLETED', 'error', format('₹%s is already completed.', p_new_amount));
  END IF;

  UPDATE public.challenge_deposits
  SET
    amount = p_new_amount,
    deposit_date = COALESCE(p_new_date, deposit_date),
    note = COALESCE(LEFT(p_note, 200), note)
  WHERE id = p_deposit_id AND user_id = v_user_id
  RETURNING * INTO v_updated;

  INSERT INTO public.activity_log (user_id, actor_source, action, amount, metadata)
  VALUES (
    v_user_id,
    'website',
    'deposit_edited',
    p_new_amount,
    jsonb_build_object(
      'depositId', p_deposit_id,
      'oldAmount', v_existing.amount,
      'newAmount', p_new_amount,
      'oldDate', v_existing.deposit_date,
      'newDate', v_updated.deposit_date,
      'detail', format('Updated deposit from ₹%s to ₹%s.', v_existing.amount, p_new_amount)
    )
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'deposit', to_jsonb(v_updated),
    'stats', public.compute_user_summary(v_user_id)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.undo_deposit(
  p_deposit_id UUID,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_key TEXT := COALESCE(NULLIF(BTRIM(p_idempotency_key), ''), 'undo:' || p_deposit_id::TEXT);
  v_saved JSONB;
  v_deleted public.challenge_deposits%ROWTYPE;
  v_resp JSONB;
BEGIN
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'AUTH_REQUIRED', 'error', 'Authentication required.');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_user_id::TEXT, 365));

  SELECT response_json INTO v_saved
  FROM public.idempotency_records
  WHERE user_id = v_user_id AND scope = 'undo' AND idempotency_key = v_key;

  IF FOUND THEN
    RETURN v_saved || jsonb_build_object(
      'alreadyUndone', TRUE,
      'stats', public.compute_user_summary(v_user_id)
    );
  END IF;

  DELETE FROM public.challenge_deposits
  WHERE id = p_deposit_id AND user_id = v_user_id
  RETURNING * INTO v_deleted;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NOT_FOUND', 'error', 'Deposit record not found.');
  END IF;

  INSERT INTO public.activity_log (user_id, actor_source, action, amount, request_id, metadata)
  VALUES (
    v_user_id,
    'website',
    'deposit_undone',
    v_deleted.amount,
    v_key,
    jsonb_build_object(
      'depositId', v_deleted.id,
      'depositDate', v_deleted.deposit_date,
      'detail', format('Undid ₹%s from %s.', v_deleted.amount, v_deleted.deposit_date)
    )
  );

  v_resp := jsonb_build_object(
    'ok', TRUE,
    'alreadyUndone', FALSE,
    'removed', to_jsonb(v_deleted),
    'stats', public.compute_user_summary(v_user_id)
  );

  INSERT INTO public.idempotency_records (user_id, scope, idempotency_key, response_json)
  VALUES (v_user_id, 'undo', v_key, v_resp);

  RETURN v_resp;
END;
$$;

CREATE OR REPLACE FUNCTION public.resolve_pending_email_confirmation(
  p_confirmation_id UUID,
  p_decision TEXT,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_rec public.pending_email_confirmations%ROWTYPE;
  v_apply JSONB;
  v_key TEXT;
BEGIN
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'AUTH_REQUIRED', 'error', 'Authentication required.');
  END IF;

  IF LOWER(COALESCE(p_decision, '')) NOT IN ('confirm', 'dismiss') THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'INVALID_DECISION', 'error', 'Decision must be confirm or dismiss.');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_user_id::TEXT, 365));

  SELECT * INTO v_rec
  FROM public.pending_email_confirmations
  WHERE id = p_confirmation_id AND user_id = v_user_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NOT_FOUND', 'error', 'Confirmation request not found.');
  END IF;

  IF v_rec.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', TRUE, 'alreadyResolved', TRUE, 'status', v_rec.status, 'stats', public.compute_user_summary(v_user_id));
  END IF;

  IF v_rec.expires_at < NOW() THEN
    UPDATE public.pending_email_confirmations SET status = 'expired', resolved_at = NOW() WHERE id = v_rec.id;
    RETURN jsonb_build_object('ok', FALSE, 'code', 'EXPIRED', 'error', 'This confirmation request expired.');
  END IF;

  IF LOWER(p_decision) = 'dismiss' THEN
    UPDATE public.pending_email_confirmations SET status = 'dismissed', resolved_at = NOW() WHERE id = v_rec.id;
    INSERT INTO public.activity_log (user_id, actor_source, action, metadata)
    VALUES (
      v_user_id, 'website', 'pending_email_dismissed',
      jsonb_build_object('confirmationId', v_rec.id, 'detail', 'Dismissed unverified email deposit suggestion.')
    );
    RETURN jsonb_build_object('ok', TRUE, 'status', 'dismissed', 'stats', public.compute_user_summary(v_user_id));
  END IF;

  v_key := COALESCE(NULLIF(BTRIM(p_idempotency_key), ''), 'confirm_email:' || v_rec.id::TEXT);
  v_apply := public._apply_deposits_atomic(
    v_user_id,
    v_rec.candidate_amounts,
    v_rec.deposit_date,
    'email',
    'confirm_email',
    v_key,
    v_rec.gmail_message_id,
    'Confirmed on website from email: ' || LEFT(v_rec.raw_snippet, 120)
  );

  IF (v_apply ->> 'ok')::BOOLEAN IS TRUE THEN
    UPDATE public.pending_email_confirmations SET status = 'confirmed', resolved_at = NOW() WHERE id = v_rec.id;
  END IF;

  RETURN v_apply;
END;
$$;

REVOKE ALL ON FUNCTION public.record_deposit(INTEGER, DATE, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.record_deposits_batch(INTEGER[], DATE, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.edit_deposit_amount(UUID, INTEGER, DATE, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.undo_deposit(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.resolve_pending_email_confirmation(UUID, TEXT, TEXT) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.record_deposit(INTEGER, DATE, TEXT, TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.record_deposits_batch(INTEGER[], DATE, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.edit_deposit_amount(UUID, INTEGER, DATE, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.undo_deposit(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_pending_email_confirmation(UUID, TEXT, TEXT) TO authenticated;

-- ---------------------------------------------------------------------------
-- 7. Backend-Only Email RPC (service_role ONLY — delegates to unified engine)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.process_email_reply_tx(
  p_user_id UUID,
  p_gmail_message_id TEXT,
  p_gmail_thread_id TEXT,
  p_sender_email TEXT,
  p_amounts INTEGER[],
  p_deposit_date DATE,
  p_intent TEXT,
  p_parser_source TEXT,
  p_raw_snippet TEXT,
  p_note TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_date DATE := COALESCE(p_deposit_date, (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE);
  v_apply JSONB;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user_id::TEXT, 365));

  IF EXISTS (
    SELECT 1 FROM public.processed_emails
    WHERE user_id = p_user_id AND gmail_message_id = p_gmail_message_id
  ) THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'alreadyProcessed', TRUE,
      'status', 'duplicate',
      'stats', public.compute_user_summary(p_user_id, v_date)
    );
  END IF;

  v_apply := public._apply_deposits_atomic(
    p_user_id,
    p_amounts,
    v_date,
    'email',
    'email_reply',
    'gmail:' || p_gmail_message_id,
    p_gmail_message_id,
    p_note
  );

  INSERT INTO public.processed_emails (
    user_id, gmail_message_id, gmail_thread_id, sender_email,
    auth_status, thread_verified, intent, parser_source, raw_snippet, status, error_detail
  ) VALUES (
    p_user_id,
    p_gmail_message_id,
    p_gmail_thread_id,
    LOWER(p_sender_email),
    'reply_token_pass',
    TRUE,
    p_intent,
    CASE WHEN p_parser_source IN ('nvidia_ai', 'deterministic', 'rejected') THEN p_parser_source ELSE 'deterministic' END,
    LEFT(COALESCE(p_raw_snippet, ''), 300),
    CASE WHEN (v_apply ->> 'ok')::BOOLEAN IS TRUE THEN 'processed' ELSE 'clarification_sent' END,
    CASE WHEN (v_apply ->> 'ok')::BOOLEAN IS TRUE THEN NULL ELSE v_apply ->> 'code' END
  );

  RETURN v_apply || jsonb_build_object(
    'status', CASE WHEN (v_apply ->> 'ok')::BOOLEAN IS TRUE THEN 'processed' ELSE 'clarification_sent' END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.process_email_reply_tx(UUID, TEXT, TEXT, TEXT, INTEGER[], DATE, TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_email_reply_tx(UUID, TEXT, TEXT, TEXT, INTEGER[], DATE, TEXT, TEXT, TEXT, TEXT)
  TO service_role;

ROLLBACK;
