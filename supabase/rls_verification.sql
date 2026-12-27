-- ============================================================================
-- Save365 — Synthetic-Only Supabase SQL Editor Verification Script
-- ============================================================================
-- PURPOSE:
--   Reviewable, self-contained verification script to run ONCE manually in the
--   Supabase SQL Editor on a NEW EMPTY project AFTER applying supabase/schema.sql.
--
-- SAFETY GUARANTEES:
--   - Uses ONLY synthetic RFC-reserved identities (*@example.invalid) and fixed UUIDs.
--   - Runs inside a single explicit transaction ending with `ROLLBACK;`.
--     No synthetic users, deposits, confirmations, or audit rows are persisted.
--   - Contains ZERO real emails, ZERO secrets, and makes ZERO external calls.
--
-- PREREQUISITES:
--   1. New empty Supabase project with `supabase/schema.sql` already applied.
--   2. Execute in Supabase SQL Editor as the privileged editor role (`postgres`),
--      which can switch roles via `SET LOCAL ROLE anon | authenticated | service_role`.
--   3. Confirm your Supabase `auth.users` accepts `(id, aud, role, email, raw_user_meta_data)`.
--      If your GoTrue schema adds extra NOT NULL columns, abort/adjust the two synthetic
--      INSERTs below (do NOT run against real user records).
--   4. Run the ENTIRE script together so the outer `BEGIN; ... ROLLBACK;` wraps everything.
--
-- WHAT A SINGLE SQL EDITOR SESSION *CANNOT* PROVE:
--   - True multi-session concurrency: `pg_advisory_xact_lock` serialization, lock contention,
--     deadlocks, or simultaneous website+email races require >= 2 parallel DB connections.
--   - PostgREST/GoTrue HTTP behavior: JWT signature verification, refresh-token rotation,
--     CORS, API rate limits, or HTTP status code mapping.
--   - Protection against a DB owner/superuser who can ALTER/DROP `trg_activity_log_immutable`.
--   - Gmail header provenance, Apps Script trigger timing, or NVIDIA NIM live endpoints.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 0. Create two synthetic identities inside this rolled-back transaction
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'Run this verification script as the SQL Editor owner role (e.g. postgres), not %', current_user;
  END IF;
END;
$$;

INSERT INTO auth.users (id, aud, role, email, raw_user_meta_data)
VALUES
  ('00000000-0000-4000-8000-00000000000a', 'authenticated', 'authenticated', 'synthetic-a@example.invalid', '{"display_name":"Synthetic A"}'::jsonb),
  ('00000000-0000-4000-8000-00000000000b', 'authenticated', 'authenticated', 'synthetic-b@example.invalid', '{"display_name":"Synthetic B"}'::jsonb);

-- Sanity check: auth trigger auto-created isolated profiles
DO $$
DECLARE
  v_cnt INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_cnt
  FROM public.profiles
  WHERE user_id IN (
    '00000000-0000-4000-8000-00000000000a',
    '00000000-0000-4000-8000-00000000000b'
  );
  IF v_cnt <> 2 THEN
    RAISE EXCEPTION 'FAIL [0]: Expected 2 auto-provisioned profiles, got %', v_cnt;
  END IF;
  RAISE NOTICE 'PASS [0]: Synthetic identities and profiles created inside rolled-back tx';
END;
$$;

-- ----------------------------------------------------------------------------
-- 1. Assert ENABLE + FORCE RLS on all 8 tables & no direct-mutation policies
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_table TEXT;
  v_rls BOOLEAN;
  v_force BOOLEAN;
  v_bad_policies INTEGER;
  v_tables CONSTANT TEXT[] := ARRAY[
    'profiles',
    'challenge_deposits',
    'idempotency_records',
    'reminder_threads',
    'processed_emails',
    'pending_email_confirmations',
    'notification_log',
    'activity_log'
  ];
BEGIN
  FOREACH v_table IN ARRAY v_tables LOOP
    SELECT c.relrowsecurity, c.relforcerowsecurity
      INTO v_rls, v_force
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = v_table;

    IF v_rls IS DISTINCT FROM TRUE OR v_force IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'FAIL [1]: Table public.% missing ENABLE/FORCE RLS (enable=%, force=%)', v_table, v_rls, v_force;
    END IF;
  END LOOP;

  SELECT COUNT(*) INTO v_bad_policies
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN (
      'challenge_deposits',
      'idempotency_records',
      'reminder_threads',
      'processed_emails',
      'pending_email_confirmations',
      'notification_log',
      'activity_log'
    )
    AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL');

  IF v_bad_policies <> 0 THEN
    RAISE EXCEPTION 'FAIL [1]: Found % direct-mutation RLS policies on RPC-managed tables', v_bad_policies;
  END IF;

  RAISE NOTICE 'PASS [1]: All 8 tables have ENABLE+FORCE RLS and zero direct-mutation policies on RPC-managed tables';
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. Assert EFFECTIVE table grants (including privileges inherited from PUBLIC)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_table TEXT;
  v_priv TEXT;
  v_tables CONSTANT TEXT[] := ARRAY[
    'profiles',
    'challenge_deposits',
    'idempotency_records',
    'reminder_threads',
    'processed_emails',
    'pending_email_confirmations',
    'notification_log',
    'activity_log'
  ];
  v_rpc_tables CONSTANT TEXT[] := ARRAY[
    'challenge_deposits',
    'idempotency_records',
    'reminder_threads',
    'processed_emails',
    'pending_email_confirmations',
    'notification_log',
    'activity_log'
  ];
  v_all_privs CONSTANT TEXT[] := ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  v_mut_privs CONSTANT TEXT[] := ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'];
BEGIN
  -- 2a. anon must have ZERO effective privileges on any private table
  FOREACH v_table IN ARRAY v_tables LOOP
    FOREACH v_priv IN ARRAY v_all_privs LOOP
      IF has_table_privilege('anon', 'public.' || v_table, v_priv) THEN
        RAISE EXCEPTION 'FAIL [2a]: anon unexpectedly has effective % on public.% (check direct or PUBLIC grants)', v_priv, v_table;
      END IF;
    END LOOP;
  END LOOP;

  -- 2b. authenticated must have ZERO effective DML/TRUNCATE on RPC-managed tables
  FOREACH v_table IN ARRAY v_rpc_tables LOOP
    FOREACH v_priv IN ARRAY v_mut_privs LOOP
      IF has_table_privilege('authenticated', 'public.' || v_table, v_priv) THEN
        RAISE EXCEPTION 'FAIL [2b]: authenticated unexpectedly has effective % on public.%', v_priv, v_table;
      END IF;
    END LOOP;
  END LOOP;

  -- 2c. service_role must NOT have UPDATE/DELETE/TRUNCATE on immutable activity_log
  FOREACH v_priv IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE'] LOOP
    IF has_table_privilege('service_role', 'public.activity_log', v_priv) THEN
      RAISE EXCEPTION 'FAIL [2c]: service_role unexpectedly has effective % on immutable public.activity_log', v_priv;
    END IF;
  END LOOP;

  RAISE NOTICE 'PASS [2]: Effective table grants verified (including inherited PUBLIC privileges)';
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Assert EFFECTIVE function EXECUTE privileges (including PUBLIC inheritance)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_fn TEXT;
  v_locked_fns CONSTANT TEXT[] := ARRAY[
    'public._apply_deposits_atomic(uuid,integer[],date,text,text,text,text,text)',
    'public.compute_user_summary(uuid,date)',
    'public.process_email_reply_tx(uuid,text,text,text,integer[],date,text,text,text,text)',
    'public.prevent_audit_mutation()',
    'public.set_updated_at()',
    'public.handle_new_auth_user()'
  ];
  v_auth_fns CONSTANT TEXT[] := ARRAY[
    'public.get_challenge_summary()',
    'public.record_deposit(integer,date,text,text,text,text)',
    'public.record_deposits_batch(integer[],date,text,text)',
    'public.edit_deposit_amount(uuid,integer,date,text)',
    'public.undo_deposit(uuid,text)',
    'public.resolve_pending_email_confirmation(uuid,text,text)'
  ];
BEGIN
  -- 3a. Internal/backend/trigger functions must NOT be executable by anon or authenticated
  FOREACH v_fn IN ARRAY v_locked_fns LOOP
    IF has_function_privilege('anon', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL [3a]: anon can EXECUTE locked function %', v_fn;
    END IF;
    IF has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL [3a]: authenticated can EXECUTE locked function %', v_fn;
    END IF;
  END LOOP;

  -- 3b. Authenticated RPCs must be executable by authenticated and NOT by anon
  FOREACH v_fn IN ARRAY v_auth_fns LOOP
    IF has_function_privilege('anon', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL [3b]: anon can EXECUTE authenticated RPC %', v_fn;
    END IF;
    IF NOT has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL [3b]: authenticated CANNOT EXECUTE required RPC %', v_fn;
    END IF;
  END LOOP;

  -- 3c. service_role can execute process_email_reply_tx and compute_user_summary
  IF NOT has_function_privilege('service_role', 'public.process_email_reply_tx(uuid,text,text,text,integer[],date,text,text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [3c]: service_role missing EXECUTE on process_email_reply_tx';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.compute_user_summary(uuid,date)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [3c]: service_role missing EXECUTE on compute_user_summary';
  END IF;

  RAISE NOTICE 'PASS [3]: Effective function EXECUTE privileges verified (including PUBLIC inheritance)';
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Verify anon runtime access is denied
-- ----------------------------------------------------------------------------
SET LOCAL ROLE anon;
DO $$
BEGIN
  BEGIN
    PERFORM COUNT(*) FROM public.challenge_deposits;
    RAISE EXCEPTION 'FAIL [4a]: anon unexpectedly SELECTed from challenge_deposits';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    PERFORM public.record_deposit(5, DATE '2026-12-25', 'website', 'anon-key', NULL, 'blocked');
    RAISE EXCEPTION 'FAIL [4b]: anon unexpectedly executed record_deposit';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  RAISE NOTICE 'PASS [4]: anon denied direct SELECT and RPC execution';
END;
$$;
RESET ROLE;

-- ----------------------------------------------------------------------------
-- 5. User A: direct DML denial, record, source spoof guard, edit, undo & idempotency
-- ----------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-00000000000a","role":"authenticated"}', true);

DO $$
DECLARE
  v_res JSONB;
  v_replay JSONB;
  v_dep_id UUID;
  v_undo JSONB;
  v_undo_retry JSONB;
  v_summary JSONB;
  v_batch_conflict JSONB;
  v_batch_ok JSONB;
  v_cnt INTEGER;
  v_audit_cnt INTEGER;
BEGIN
  -- 5a. Direct DML on challenge_deposits MUST fail
  BEGIN
    INSERT INTO public.challenge_deposits (user_id, amount, deposit_date, source, idempotency_key)
    VALUES ('00000000-0000-4000-8000-00000000000a', 1, DATE '2026-12-25', 'website', 'direct-bypass');
    RAISE EXCEPTION 'FAIL [5a]: authenticated directly INSERTed into challenge_deposits';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  -- 5b. record_deposit succeeds AND forces source='website' even if caller passes 'email'
  v_res := public.record_deposit(4, DATE '2026-12-25', 'email', 'idem-a-4', NULL, 'synthetic test');
  IF (v_res ->> 'ok')::boolean IS NOT TRUE OR (v_res -> 'deposit' ->> 'source') <> 'website' THEN
    RAISE EXCEPTION 'FAIL [5b]: record_deposit unexpected result: %', v_res;
  END IF;
  v_dep_id := (v_res -> 'deposit' ->> 'id')::uuid;

  -- 5c. Replaying the same idempotency key returns alreadyProcessed=true without duplicate row
  v_replay := public.record_deposit(4, DATE '2026-12-25', 'website', 'idem-a-4', NULL, 'retry');
  IF (v_replay ->> 'ok')::boolean IS NOT TRUE OR (v_replay ->> 'alreadyProcessed')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL [5c]: idempotent deposit replay failed: %', v_replay;
  END IF;

  -- 5d. Duplicate active amount with a DIFFERENT key fails cleanly
  v_res := public.record_deposit(4, DATE '2026-12-25', 'website', 'idem-a-4-dup', NULL, 'dup');
  IF (v_res ->> 'ok')::boolean IS NOT FALSE OR (v_res ->> 'code') <> 'ALREADY_COMPLETED' THEN
    RAISE EXCEPTION 'FAIL [5d]: duplicate amount not rejected cleanly: %', v_res;
  END IF;

  -- 5e. Direct UPDATE/DELETE on challenge_deposits MUST fail
  BEGIN
    UPDATE public.challenge_deposits SET amount = 99 WHERE id = v_dep_id;
    RAISE EXCEPTION 'FAIL [5e-1]: authenticated directly UPDATEd challenge_deposits';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  BEGIN
    DELETE FROM public.challenge_deposits WHERE id = v_dep_id;
    RAISE EXCEPTION 'FAIL [5e-2]: authenticated directly DELETEd challenge_deposits';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  -- 5f. Atomic multi-amount batch conflict rollback: [4, 20] where 4 exists -> ZERO new rows!
  v_batch_conflict := public.record_deposits_batch(ARRAY[4, 20], DATE '2026-12-25', 'idem-batch-conflict', 'partial');
  IF (v_batch_conflict ->> 'ok')::boolean IS NOT FALSE OR (v_batch_conflict ->> 'code') <> 'ALREADY_COMPLETED' THEN
    RAISE EXCEPTION 'FAIL [5f]: partial batch conflict not rejected: %', v_batch_conflict;
  END IF;
  SELECT COUNT(*) INTO v_cnt FROM public.challenge_deposits WHERE amount = 20;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FAIL [5f]: partial conflict leaked amount 20 into challenge_deposits!';
  END IF;

  -- 5g. Valid atomic batch inserts both [12, 35]; stash real User A deposit ID for cross-user test
  v_batch_ok := public.record_deposits_batch(ARRAY[12, 35], DATE '2026-12-25', 'idem-batch-ok', 'both');
  IF (v_batch_ok ->> 'ok')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL [5g]: valid batch failed: %', v_batch_ok;
  END IF;
  PERFORM set_config('save365.user_a_dep_id', v_batch_ok -> 'deposit' ->> 'id', true);

  -- 5h. edit_deposit_amount rejects collision with 12, then succeeds changing 4 -> 7
  v_res := public.edit_deposit_amount(v_dep_id, 12, DATE '2026-12-25', 'collide');
  IF (v_res ->> 'ok')::boolean IS NOT FALSE OR (v_res ->> 'code') <> 'ALREADY_COMPLETED' THEN
    RAISE EXCEPTION 'FAIL [5h-1]: edit collision not rejected: %', v_res;
  END IF;
  v_res := public.edit_deposit_amount(v_dep_id, 7, DATE '2026-12-25', 'edited');
  IF (v_res ->> 'ok')::boolean IS NOT TRUE OR (v_res -> 'deposit' ->> 'amount')::int <> 7 THEN
    RAISE EXCEPTION 'FAIL [5h-2]: valid edit failed: %', v_res;
  END IF;

  -- 5i. get_challenge_summary() works via SECURITY DEFINER wrapper (12 + 35 + 7 = 54)
  v_summary := public.get_challenge_summary();
  IF (v_summary ->> 'ok')::boolean IS NOT TRUE OR (v_summary -> 'stats' ->> 'totalSaved')::int <> 54 THEN
    RAISE EXCEPTION 'FAIL [5i]: get_challenge_summary wrong total: %', v_summary;
  END IF;

  -- 5j. undo_deposit succeeds, frees amount 7, and retry with same key is idempotent
  v_undo := public.undo_deposit(v_dep_id, 'undo-idem-a-7');
  IF (v_undo ->> 'ok')::boolean IS NOT TRUE OR (v_undo ->> 'alreadyUndone')::boolean IS NOT FALSE THEN
    RAISE EXCEPTION 'FAIL [5j-1]: undo_deposit failed: %', v_undo;
  END IF;
  v_undo_retry := public.undo_deposit(v_dep_id, 'undo-idem-a-7');
  IF (v_undo_retry ->> 'ok')::boolean IS NOT TRUE OR (v_undo_retry ->> 'alreadyUndone')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL [5j-2]: idempotent undo retry failed: %', v_undo_retry;
  END IF;

  -- 5k. Re-saving freed amount 7 succeeds; audit trail contains recorded + edited + undone + re-recorded
  v_res := public.record_deposit(7, DATE '2026-12-25', 'website', 'idem-a-7-resave', NULL, 're-saved');
  IF (v_res ->> 'ok')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL [5k]: re-saving undone amount failed: %', v_res;
  END IF;
  SELECT COUNT(*) INTO v_audit_cnt FROM public.activity_log;
  IF v_audit_cnt < 5 THEN
    RAISE EXCEPTION 'FAIL [5k]: expected >= 5 immutable audit rows for User A, got %', v_audit_cnt;
  END IF;

  -- 5l. Direct mutation on activity_log MUST fail for authenticated
  BEGIN
    INSERT INTO public.activity_log (user_id, actor_source, action)
    VALUES ('00000000-0000-4000-8000-00000000000a', 'website', 'forged');
    RAISE EXCEPTION 'FAIL [5l]: authenticated directly INSERTed into activity_log';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  RAISE NOTICE 'PASS [5]: User A direct DML denial, unified RPCs, batch rollback, edit, undo retry & audit verified';
END;
$$;
RESET ROLE;

-- ----------------------------------------------------------------------------
-- 6. Cross-user isolation: User B cannot read, edit, or undo User A's rows
-- ----------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-00000000000b","role":"authenticated"}', true);

DO $$
DECLARE
  v_cnt INTEGER;
  v_res JSONB;
  v_user_a_dep_id UUID := current_setting('save365.user_a_dep_id', true)::uuid;
BEGIN
  SELECT COUNT(*) INTO v_cnt FROM public.challenge_deposits;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FAIL [6a]: User B saw % deposits owned by User A!', v_cnt;
  END IF;

  SELECT COUNT(*) INTO v_cnt FROM public.activity_log;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FAIL [6b]: User B saw % activity_log rows owned by User A!', v_cnt;
  END IF;

  SELECT COUNT(*) INTO v_cnt FROM public.profiles;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'FAIL [6c]: User B expected to see exactly 1 own profile, saw %', v_cnt;
  END IF;

  -- User B CAN independently save ₹12 (per-user uniqueness, not global!)
  v_res := public.record_deposit(12, DATE '2026-12-25', 'website', 'idem-b-12', NULL, 'user B own 12');
  IF (v_res ->> 'ok')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL [6d]: User B blocked from saving their own amount 12: %', v_res;
  END IF;

  -- Cross-user edit and undo targeting User A's REAL deposit ID return identical NOT_FOUND
  v_res := public.edit_deposit_amount(v_user_a_dep_id, 99, DATE '2026-12-25', 'cross-user');
  IF (v_res ->> 'code') <> 'NOT_FOUND' THEN
    RAISE EXCEPTION 'FAIL [6e-1]: Expected NOT_FOUND on cross-user edit, got %', v_res;
  END IF;
  v_res := public.undo_deposit(v_user_a_dep_id, 'undo-probe-real');
  IF (v_res ->> 'code') <> 'NOT_FOUND' THEN
    RAISE EXCEPTION 'FAIL [6e-2]: Expected NOT_FOUND on cross-user undo, got %', v_res;
  END IF;

  -- Locked internal RPCs must fail at runtime for authenticated
  BEGIN
    PERFORM public.compute_user_summary('00000000-0000-4000-8000-00000000000a', DATE '2026-12-25');
    RAISE EXCEPTION 'FAIL [6f]: User B unexpectedly executed compute_user_summary on User A';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  RAISE NOTICE 'PASS [6]: Cross-user RLS isolation and RPC boundaries verified';
END;
$$;
RESET ROLE;

-- ----------------------------------------------------------------------------
-- 7. Immutable audit trigger test (even privileged owner cannot UPDATE/DELETE)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_log_id UUID;
BEGIN
  SELECT id INTO v_log_id FROM public.activity_log LIMIT 1;
  IF v_log_id IS NULL THEN
    RAISE EXCEPTION 'FAIL [7]: No activity_log row found to test immutability trigger';
  END IF;

  BEGIN
    UPDATE public.activity_log SET action = 'tampered' WHERE id = v_log_id;
    RAISE EXCEPTION 'FAIL [7a]: activity_log UPDATE was NOT blocked by trigger!';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%immutable and append-only%' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM public.activity_log WHERE id = v_log_id;
    RAISE EXCEPTION 'FAIL [7b]: activity_log DELETE was NOT blocked by trigger!';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%immutable and append-only%' THEN RAISE; END IF;
  END;

  RAISE NOTICE 'PASS [7]: activity_log immutability trigger blocked UPDATE and DELETE';
END;
$$;

-- ----------------------------------------------------------------------------
-- 8. Explicit rollback — ZERO synthetic users, deposits, or audit rows persist
-- ----------------------------------------------------------------------------
ROLLBACK;
