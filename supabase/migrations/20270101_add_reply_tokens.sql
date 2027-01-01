-- Save365 Incremental Migration — Per-Reminder Secret Reply Tokens (Option 1)
-- Run ONCE in Supabase SQL Editor on an existing Save365 database.
-- Plaintext reply tokens are NEVER stored in the database — only SHA-256 hex hashes.

BEGIN;

ALTER TABLE public.reminder_threads
  ADD COLUMN IF NOT EXISTS reply_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS reply_token_expires_at TIMESTAMPTZ;

ALTER TABLE public.reminder_threads
  DROP CONSTRAINT IF EXISTS chk_reply_token_hash_len;
ALTER TABLE public.reminder_threads
  ADD CONSTRAINT chk_reply_token_hash_len
  CHECK (reply_token_hash IS NULL OR char_length(reply_token_hash) = 64);

-- Allow truthful audit recording of reply-token verification in processed_emails
ALTER TABLE public.processed_emails
  DROP CONSTRAINT IF EXISTS processed_emails_auth_status_check;
ALTER TABLE public.processed_emails
  ADD CONSTRAINT processed_emails_auth_status_check
  CHECK (auth_status IN ('aligned_pass', 'reply_token_pass', 'unverified', 'failed'));

COMMIT;
