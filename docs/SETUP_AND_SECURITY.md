# Save365 — Setup, Permissions, Security & Limitations

This guide lists every manual step required to take the local Save365 build live using **only free-tier services**. No secrets belong in this repository or in frontend files.

---

## 1. Security Boundary Summary

| Secret / Config | Where It Lives | Allowed in Frontend / Git? |
| --- | --- | --- |
| `SUPABASE_URL` | Frontend public config + Apps Script Properties | Yes (public URL) |
| `SUPABASE_ANON_KEY` | Frontend public config | Yes (public publishable `sb_publishable_...` or legacy `anon` key ONLY; RLS protects every row) |
| `SUPABASE_SERVICE_ROLE_KEY` | **Apps Script Script Properties ONLY** | **NEVER** (do not rely on client-side checks to prevent disclosure!) |

> Note on client-side key sanity check: `js/storage.js` performs a best-effort check rejecting `sb_secret_*` prefixes and legacy JWTs whose payload has `role: "service_role"`, **solely as an accidental-misconfiguration guard**. It cannot reliably detect arbitrary secret formats — never place secret or service-role credentials in frontend code or public repositories.
| `NVIDIA_API_KEY` | **Apps Script Script Properties ONLY** | **NEVER** |
| `AUTHORIZED_USER_ID` | Apps Script Script Properties | No (keep private) |
| `AUTHORIZED_USER_EMAIL` | Apps Script Script Properties | No (keep private) |

> `js/config.js` is already listed in `.gitignore`. Keep real values out of git history.

---

## 2. Supabase Free-Tier Setup

1. Create a free project at Supabase (PostgreSQL 15+).
2. Open **SQL Editor** and run [supabase/schema.sql](../supabase/schema.sql).
3. Under **Authentication → Users**, create your personal user account (email magic link or email + password). Copy your user's **UUID** (`AUTHORIZED_USER_ID`).
4. Under **Authentication → URL Configuration**, add your GitHub Pages URL (e.g. `https://<username>.github.io/save365/`) to **Redirect URLs** so magic-link login works cleanly.
5. Run [supabase/rls_verification.sql](../supabase/rls_verification.sql) and verify:
   - All 6 tables have `rowsecurity = true`.
   - `anon` has **0** privileges on private tables.
   - `process_email_reply_tx` is executable **only** by `service_role`.
6. Optional: test cross-user isolation by creating a second throwaway test user and executing the commented `BEGIN; ... ROLLBACK;` block in `rls_verification.sql`.

---

## 3. Frontend Hosting (Cloudflare Workers Active / GitHub Pages Alternative)

- **Active Free Host — Cloudflare Workers Static Assets:**
  - Repository: `https://github.com/Arpityadav-123/Save365`
  - Live URL: `https://save365.yadavarpit1819.workers.dev/`
  - Build command: `node tools/build_site.js` (outputs only public frontend files into `_site/`, excluding `apps-script/`, `supabase/`, `tests/`, `docs/`, `tools/`, and local `js/config.js`).
  - Deploy command: `npx wrangler deploy` (configured via [wrangler.jsonc](../wrangler.jsonc) to serve `./_site`).
  - Build variables: `SUPABASE_URL` and public `SUPABASE_ANON_KEY` (publishable/`anon` key ONLY — never `sb_secret_*` or `service_role`).
  - Security headers: [_headers](../_headers) sets `Content-Security-Policy: frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, and `Cache-Control: no-store` on `/js/config.js`.
  - Add `https://save365.yadavarpit1819.workers.dev/` to Supabase → **Authentication → URL Configuration → Redirect URLs** (and Site URL).

- **Alternative — GitHub Pages** (requires GitHub Actions without billing holds):
  1. In **Settings → Secrets and variables → Actions → Variables** (not Secrets), add `SUPABASE_URL` and public `SUPABASE_ANON_KEY`.
  2. Enable **Settings → Pages → Source: GitHub Actions** (uses `.github/workflows/pages.yml`).
  3. **Clickjacking Header Limitation:** GitHub Pages ignores `_headers` and cannot set custom HTTP response headers; browsers ignore `frame-ancestors` inside `<meta http-equiv="Content-Security-Policy">`. Clickjacking protection is **not** enforced on GitHub Pages.

---

## 4. Google Apps Script & Gmail Setup

1. Create a new project at [script.google.com](https://script.google.com) and set timezone to **India Standard Time (`Asia/Kolkata`)**.
2. Copy the files from `apps-script/`:
   - `appsscript.json` (enable *Show "appsscript.json" manifest file in editor* in Project Settings)
   - `Config.gs`, `EmailParser.gs`, `NvidiaClient.gs`, `SupabaseClient.gs`, `EmailService.gs`, `Code.gs`, `Triggers.gs`
3. Under **Project Settings → Script Properties**, add (leave `SAVE365_AUTOMATION_ENABLED` as `false` until every check below passes):
   - `SAVE365_AUTOMATION_ENABLED` — **`false`** (default safety gate; set to `true` only when supervised and ready to poll/send)
   - `SUPABASE_URL` — your project URL
   - `SUPABASE_SERVICE_ROLE_KEY` — from Supabase Project Settings → API
   - `AUTHORIZED_USER_ID` — your Supabase Auth user UUID
   - `AUTHORIZED_USER_EMAIL` — the exact Gmail address allowed to send reply commands
   - `NVIDIA_API_KEY` — your NVIDIA NIM API key
   - `DISPLAY_NAME` — e.g. `Arpit`
   - `WEB_APP_URL` — your GitHub Pages URL
4. **Sender Authentication & Per-Reminder Secret Reply Tokens (Option 1):**
   - `From`, subject, Gmail thread ID, **and** a literal `mx.google.com` substring inside `GmailMessage.getHeader('Authentication-Results')` do **not** prove Gmail supplied that header; `TRUSTED_HEADER_PROVENANCE_VERIFIED` remains hardcoded `false`.
   - Instead, each morning/evening reminder email embeds a random 128-bit **Reply Ref** token (`S365-XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX`, valid **48 hours**), and Supabase stores **only its SHA-256 hash** (`reminder_threads.reply_token_hash`, added via `supabase/migrations/20270101_add_reply_tokens.sql`).
   - **Auto-deposit triggers ONLY when ALL of the following pass together:**
     1. Exact authorized sender email (from `AUTHORIZED_USERS_JSON` allowlist or single-user config; duplicate emails fail closed).
     2. Zero explicit `spf=fail` / `dkim=fail` / `dmarc=fail` verdicts.
     3. Cross-user thread check (`reminder_threads.user_id === targetUserId`).
     4. Verified `In-Reply-To`/`References` exact match to stored `rfc_message_id`.
     5. Constant-time SHA-256 match of the `Reply Ref` token in the reply body (within 48 h expiry).
     6. Deterministic/AI-validated deposit intent and atomic `process_email_reply_tx` commit (confirmation sent **only** after DB commit).
   - **Any missing, mismatched, or expired token** routes the reply safely to `pending_email_confirmations` (zero auto-record, zero balance leak).
   - **Honest trade-off:** Forwarding a reminder email exposes its 48-hour Reply Ref token to the recipient of the forward (still guarded by matching sender email, thread, `In-Reply-To`, fail-verdict rejection, and atomic DB validation).
4. **OAuth Permissions Requested** (minimal required set in `appsscript.json`):
   - `https://www.googleapis.com/auth/gmail.modify` — read replies and apply `Save365/Processed` / `Save365/Rejected` labels (cannot permanently delete mail)
   - `https://www.googleapis.com/auth/gmail.send` — send reminders, confirmations, clarifications, and summaries
   - `https://www.googleapis.com/auth/script.external_request` — call Supabase REST/RPC and NVIDIA NIM API
   - `https://www.googleapis.com/auth/script.scriptapp` — install/manage time-driven triggers
5. **Sender/Recipient Reliability Note:**
   - Recommended: run Apps Script on a **dedicated sender Gmail** (e.g. `save365.bot@gmail.com`) and set `AUTHORIZED_USER_EMAIL` to your personal Gmail (`you@gmail.com`). That guarantees clean `From:` headers, SPF/DKIM authentication headers, and no self-reply loops.
   - Single-mailbox (self-to-self) mode works too, because `checkEmailReplies()` skips outbound non-`Re:` messages, but it is less clean for thread routing and header checks.

---

## 5. NVIDIA NIM Model Discovery & Endpoint Verification

Because external authenticated API calls were intentionally blocked during local implementation, **no live NVIDIA model has been selected yet**.

After saving `NVIDIA_API_KEY` in Script Properties:
1. Run `discoverAndPrintNvidiaModels()` in the Apps Script editor.
2. Review the execution log output:
   - It calls `GET https://integrate.api.nvidia.com/v1/models`.
   - It filters out embedding/vision/audio/safety models and ranks lightweight multilingual chat/instruct models suitable for English, Hindi, and Hinglish (e.g., 3B–9B instruct models).
   - It **probes** `POST /v1/chat/completions` on the top candidates until one returns HTTP `200`.
3. Copy the verified `selectedModel` ID into the `NVIDIA_MODEL` Script Property.
4. Keep `NVIDIA_MODEL` configurable — if NVIDIA deprecates or rate-limits that model later, re-run `discoverAndPrintNvidiaModels()` and update the property. If NVIDIA is down or key is removed, `Save365EmailParser.parseReplyDeterministic()` automatically takes over.

---

## 6. Reminder Schedule & Timing Limitations

Run `installTriggers()` once in Apps Script to register:

| Target Time (IST) | Handler | Purpose |
| --- | --- | --- |
| Daily ~10:30 AM | `sendDailyMorningReminder` | Daily suggestion & progress |
| Every 5 minutes | `checkEmailReplies` | Poll replies, parse, transact, confirm |
| Daily ~9:00 PM | `sendEveningReminder` | Nudge **only if** 0 deposits recorded today |
| Sunday ~8:00 PM | `sendWeeklySummary` | Weekly savings summary |
| Daily ~8:30 PM | `sendMonthlySummaryIfLastDay` | Fires summary **only** on last day of month |
| On crossing threshold | `processIncomingMessage` | Milestones at 10%, 25%, 50%, 75%, 100% |

**Known Google Apps Script Limitations:**
- Time-driven triggers have roughly **±15 minutes** execution jitter; exact wall-clock 10:30:00 AM is not guaranteed.
- Reply polling runs every **5 minutes** (not instant push); expect 1–7 minutes from reply send to confirmation email.
- Daily Apps Script trigger quotas on free personal Gmail accounts easily accommodate this schedule (1 morning + 1 evening + 1 monthly check + 288 5-min polls is ~291 invocations/day; ensure execution stays fast — short polls with no matching threads take < 1 second).
- Duplicate notifications are strictly prevented by the Supabase `notification_log` `UNIQUE (user_id, notification_type, period_key)` constraint.
- **Gmail / DB Crash Ambiguity (No Exactly-Once Email Delivery):** Because Gmail and Supabase do not share a distributed two-phase commit transaction, **exactly-once email delivery cannot be guaranteed across crashes**. Save365 uses a **claim-before-send** strategy:
  - If the script crashes or the network resets *after* `notification_log` claims the slot, status remains `claimed` (or becomes `unknown_delivery` if an exception is caught).
  - Retries will **not** re-send that slot (preventing duplicate email spam), even if the original send failed before Gmail accepted it. Review `claimed` / `unknown_delivery` rows in `notification_log` manually if a scheduled email did not arrive.
  - The same boundary applies to confirmation/clarification replies after `process_email_reply_tx` commits: DB state is authoritative even if a confirmation email fails to deliver.

---

## 7. Adding Additional Users (Multi-User Isolation)

Every database table (`profiles`, `challenge_deposits`, `activity_log`, `pending_email_confirmations`, etc.) is isolated per user by Supabase RLS (`auth.uid() = user_id`), and `on_auth_user_created` auto-creates each user's own `profiles` row.

### Website Sign-In / Sign-Up
- **Private / Invite-only:** Set `ALLOW_SELF_SIGNUP: false` in `js/config.js` and disable **Allow new users to sign up** in Supabase Auth. Add the 2nd user under **Supabase Dashboard → Authentication → Users → Add user** (or **Send invitation**). Both users sign in on the same website URL and see completely separate dashboards.
- **Self Sign-Up UI (enabled by default in `js/config.example.js`):** Keep `ALLOW_SELF_SIGNUP: true` in `js/config.js` (and ensure **Allow new users to sign up** is ON in Supabase Auth) to show the **Create Account** tab (display name + email + password min. 8 chars). Note: `sendMagicLink` respects `ALLOW_SELF_SIGNUP` via `create_user`.

### Multi-User Apps Script Reminders & Reply Routing
Choose **one** of these in **Apps Script → Project Settings → Script Properties**:
1. **Explicit allowlist (recommended):** Set `AUTHORIZED_USERS_JSON`:
   ```json
   [
     {"userId": "<USER_1_UUID>", "email": "user1@example.com", "displayName": "Arpit"},
     {"userId": "<USER_2_UUID>", "email": "user2@example.com", "displayName": "Friend"}
   ]
   ```
   Only explicitly listed users receive scheduled reminders or have email replies inspected.
2. **All profiles (`MULTI_USER_MODE=true`):** Loads all rows from `public.profiles` (use **only** when self-signup is restricted!).

**Isolation safeguards:**
- Duplicate email addresses across two different `userId`s are dropped (fail closed — never misrouted).
- If a reply arrives on a Gmail thread owned by a **different** `user_id`, it is hard-rejected (`cross_user_thread_mismatch`).
- Each user's reminder preferences (`remind_daily_morning`, `remind_evening_nudge`, `remind_weekly_summary`, `remind_monthly_summary`) are honored independently.
- `TRUSTED_HEADER_PROVENANCE_VERIFIED` remains hardcoded `false`: email replies queue into **that user's own** `pending_email_confirmations` (never auto-recorded).
- Gmail/Apps Script free daily quotas still apply across all users combined (each user receives up to 2–3 outbound emails/day).

---

## 8. Live Verification Checklist (Post-Deployment)

- [ ] Website login works via Supabase Auth and displays only your rows.
- [ ] Anonymous `curl` to `/rest/v1/challenge_deposits` returns empty or `401/403`.
- [ ] Record a deposit on website → appears in Supabase & persists across reload.
- [ ] Run `discoverAndPrintNvidiaModels()` → save verified `NVIDIA_MODEL`.
- [ ] Run `sendDailyMorningReminder()` → receive email and verify `reminder_threads` row exists.
- [ ] Reply `"Today savings 23 rs."` (even with seemingly aligned `mx.google.com; dmarc=pass` headers) → verify **NO** deposit is auto-recorded and **NO** balance email is sent; verify a row is created in `pending_email_confirmations` with `verification_reason = 'unverified_header_provenance'`.
- [ ] Sign into the website and confirm the pending ₹23 suggestion → verify deposit records atomically through `resolve_pending_email_confirmation`, tile turns green, and immutable `activity_log` records it.
- [ ] Reply `"Done"` on a reminder thread → verify it queues **that thread's** `suggested_amount` in `pending_email_confirmations` (not auto-recorded).
- [ ] Reply `"Saved 12 and 35 today."` → verify both appear as a single pending confirmation; confirming records both atomically (all-or-nothing).
- [ ] Reply `"I will save 50 tomorrow"`, `"Didn't save today"`, `"Should I save 100?"`, `"Maybe 20 or 30"` → zero DB deposits added and zero pending confirmations created.
- [ ] Reply from an unauthorized email address or with `spf=fail`/`dkim=fail`/`dmarc=fail` → hard-rejected & labeled `Save365/Rejected` (not queued).
- [ ] Verify automated deposits cannot be turned on by `SAVE365_AUTOMATION_ENABLED` alone while `TRUSTED_HEADER_PROVENANCE_VERIFIED === false`.
- [ ] Test mobile (Chrome/Safari) installability & responsive layout.
