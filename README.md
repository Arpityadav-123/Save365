# Save365 — 365 Days Savings Challenge

A lightweight, mobile-responsive, installable PWA for tracking a personal **₹1 to ₹365** savings challenge (**₹66,795** total target) with zero heavy frameworks, Supabase free-tier PostgreSQL + RLS, Cloudflare Workers static hosting with HTTP security headers, Google Apps Script two-way Gmail automation, and optional NVIDIA NIM AI reply classification with deterministic fallback.

- **Live Website:** https://save365.yadavarpit1819.workers.dev/
- **Repository:** https://github.com/Arpityadav-123/Save365

---

## What's Built

### Frontend (3 Screens, Zero Frameworks, Installable PWA)
- **Home** ([index.html](index.html), [js/ui.js](js/ui.js)): Total saved, remaining balance, completed `/365`, daily streak, milestone progress bar (`10%`, `25%`, `50%`, `75%`, `100%`), suggested amount card (`Sequential`, `Random`, `Manual`), manual deposit form (multiple deposits/day allowed), interactive 1–365 challenge board (green = completed, neutral = pending, amber = suggested), conditional pending unverified email confirmation card, and monthly **Daily Activity Calendar**.
- **History**: Date-wise deposit history with `Website` / `Email` source badges, Edit (in-modal `role="alert"` error feedback) / Undo support, formula-safe CSV export, and collapsible Activity Log. Honest subtitle switches between browser-only demo log vs Supabase-backed log.
- **Settings**: Display name, authorized email address, challenge start date, default selection mode, configurable IST reminder toggles, JSON backup download, and Demo Data reset / Supabase sign-out.
- **Offline Shell & PWA**: [manifest.webmanifest](manifest.webmanifest), [sw.js](sw.js) (prefix-scoped cleanup, fixed query-free static shell allowlist, bypasses query strings/`Authorization`/`js/config.js`), SVG & PNG icons (`192x192`, `512x512`, maskable `512x512`).

### Deterministic Logic & Storage Adapters
- [js/domain.js](js/domain.js): Pure business logic shared by browser and Node tests (`₹66,795` target, strict integer `1–365` validation, unique completion, streaks, milestones, calendar matrix, CSV sanitization).
- [js/storage.js](js/storage.js):
  - `LocalDemoStore`: Offline synthetic dataset persisted in `localStorage`.
  - `SupabaseStore`: Pure `fetch` client using **only** the public publishable/`anon` key + authenticated user JWT, with `expires_at` tracking, single-flight refresh-token rotation, `401` retry-once, callback URL cleanup, and logout cleanup. Best-effort sanity check rejects `sb_secret_*` and `role: "service_role"` JWTs (not relied upon as a disclosure boundary).

### Database Schema (`supabase/`)
- [supabase/schema.sql](supabase/schema.sql): 8 tables (`profiles`, `challenge_deposits`, `idempotency_records`, `reminder_threads`, `processed_emails`, `pending_email_confirmations`, `notification_log`, `activity_log`) with `ENABLE` + `FORCE ROW LEVEL SECURITY` on every table, zero `anon` access, zero direct-mutation policies on RPC-managed tables, immutable append-only `activity_log` (`BEFORE UPDATE OR DELETE` trigger), unified internal atomic engine (`_apply_deposits_atomic`), idempotent undo retries, and strict `EXECUTE` revokes from `PUBLIC`/`anon`/`authenticated`.
- [supabase/rls_verification.sql](supabase/rls_verification.sql): Rollback-wrapped synthetic-only verification script (`BEGIN; ... ROLLBACK;`).
- [supabase/seed_synthetic.sql](supabase/seed_synthetic.sql): Optional commented dev-only synthetic seed script.

### Deployment & Security Headers
- [tools/build_site.js](tools/build_site.js): Zero-dependency builder assembling **only** public frontend assets into `_site/` and generating `_site/js/config.js` from `SUPABASE_URL` / `SUPABASE_ANON_KEY` build variables (refuses `sb_secret_*` / `service_role` JWTs).
- [wrangler.jsonc](wrangler.jsonc): Serves `./_site` on Cloudflare Workers Static Assets.
- [_headers](_headers): HTTP security headers (`Content-Security-Policy: frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Cache-Control: no-store` on `/js/config.js`).
- `.github/workflows/pages.yml`: Alternative GitHub Pages workflow (currently unused due to GitHub Actions account billing lock).

### Google Apps Script Backend (`apps-script/`)
- [apps-script/Config.gs](apps-script/Config.gs): Reads all secrets exclusively from `PropertiesService.getScriptProperties()`. `SAVE365_AUTOMATION_ENABLED` defaults to `'false'`.
- [apps-script/EmailParser.gs](apps-script/EmailParser.gs): Strips quoted replies & signatures, enforces hardcoded `TRUSTED_HEADER_PROVENANCE_VERIFIED = false`, hard-rejects unauthorized senders and explicit SPF/DKIM/DMARC failures, blocks prompt injection / future / negative / question / ambiguous replies, and parses English/Hindi/Hinglish deterministically.
- [apps-script/NvidiaClient.gs](apps-script/NvidiaClient.gs): Live model discovery (`discoverNvidiaModels`), endpoint availability probing, strict 5-key JSON whitelist, literal-presence anti-hallucination guard, numeric guard on motivation lines, and deterministic fallback.
- [apps-script/SupabaseClient.gs](apps-script/SupabaseClient.gs), [apps-script/EmailService.gs](apps-script/EmailService.gs), [apps-script/Code.gs](apps-script/Code.gs), [apps-script/Triggers.gs](apps-script/Triggers.gs), [apps-script/appsscript.json](apps-script/appsscript.json).

---

## Architecture

```mermaid
flowchart LR
  User["User (Mobile / Desktop Browser)"] -->|"HTTPS + JWT + Publishable/Anon Key"| Host["Cloudflare Workers Static Assets (_site + _headers)"]
  Host -->|"RLS-Protected REST & RPC"| Supabase["Supabase PostgreSQL (Free Tier)"]
  Gmail["User Gmail"] -->|"Reply to Reminder Thread"| AppsScript["Google Apps Script (5-min Poll, OFF by default)"]
  AppsScript -->|"Untrusted Quoted-Stripped Text"| Nvidia["NVIDIA NIM API (Optional + Fallback)"]
  AppsScript -->|"pending_email_confirmations (no auto-deposit)"| Supabase
  User -->|"Confirm / Dismiss on Website"| Supabase
```

---

## Run Locally & Test

```bash
node --test tests/*.test.js
```
Latest local run: **41 passed, 0 failed**.

To preview locally:
```bash
python -m http.server 8080
```
Open `http://localhost:8080`. Local gitignored `js/config.js` switches between Demo Mode and Supabase mode.

---

## Integration Status

| Component | Status | Notes |
| --- | --- | --- |
| 3-screen PWA Frontend | **Live & unit-tested** | Deployed at `https://save365.yadavarpit1819.workers.dev/` via Cloudflare Workers |
| Cloudflare Workers builder & headers | **Live** | `node tools/build_site.js` + `wrangler.jsonc` + `_headers` |
| Deterministic logic, SW & auth lifecycle | **Tested (41/41 passing)** | Mocked `fetch` / `vm` / in-memory doubles |
| Supabase schema & RLS verification | **Applied & verified** | `schema.sql` committed; `rls_verification.sql` completed `PASS [0]`–`PASS [7]` with `ROLLBACK;` |
| Multi-session concurrency test | **Pending** | Single SQL Editor run cannot prove `pg_advisory_xact_lock` across 2 concurrent sessions |
| Google Apps Script & Gmail automation | **Pending user setup (OFF)** | Paste `apps-script/` files + Script Properties with `SAVE365_AUTOMATION_ENABLED=false`; auto-deposits remain blocked until trusted provenance exists |
| NVIDIA NIM model discovery & live calls | **Verified HTTP 200** | Live probe selected `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` (33 discovered; `gemma-3-4b-it`/`12b-it` returned 404). Reasoning model token-budget behavior untested on real replies; deterministic fallback active. |

See [docs/SETUP_AND_SECURITY.md](docs/SETUP_AND_SECURITY.md) for full setup, security boundaries, scheduler timing jitter (±15 min), and Gmail/DB crash-ambiguity notes (exactly-once email delivery is not guaranteed).
