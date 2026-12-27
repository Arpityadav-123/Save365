# Save365 — 365 Days Savings Challenge

A lightweight, mobile-responsive, installable PWA for tracking a personal **₹1 to ₹365** savings challenge (**₹66,795** total target) with zero heavy frameworks, Supabase free-tier PostgreSQL + RLS schema, Google Apps Script two-way Gmail automation, and optional NVIDIA NIM AI reply classification with deterministic fallback.

> **Current Status (Local Build Only):** Built and tested locally using synthetic demo data. No cloud resources, repositories, credentials, or email automations have been provisioned or connected yet. See [Integration Status](#integration-status) and [docs/SETUP_AND_SECURITY.md](docs/SETUP_AND_SECURITY.md) for supervised deployment steps.

---

## What's Built

### Frontend (3 Screens, Zero Frameworks, Installable PWA)
- **Home** ([index.html](index.html), [js/ui.js](js/ui.js)): Total saved, remaining balance, completed `/365`, daily streak, milestone progress bar (`10%`, `25%`, `50%`, `75%`, `100%`), suggested amount card (`Sequential`, `Random`, `Manual`), manual deposit form (multiple deposits/day allowed), interactive 1–365 challenge board (green = completed, neutral = pending, amber = suggested), and monthly **Daily Activity Calendar**.
- **History**: Date-wise deposit history with `Website` / `Email` source badges, Edit/Undo support, CSV export (formula-injection safe), and a collapsible Activity Log.
- **Settings**: Display name, authorized email address, challenge start date, default selection mode, configurable IST reminder toggles, JSON backup download, and Demo Data reset / Supabase sign-out.
- **Offline Shell & PWA**: [manifest.webmanifest](manifest.webmanifest), [sw.js](sw.js), SVG & PNG icons (`192x192`, `512x512`, maskable `512x512`). Service worker caches static shell files only — never authenticated API responses.

### Deterministic Logic & Storage Adapters
- [js/domain.js](js/domain.js): Pure business logic shared by browser and Node tests (`₹66,795` target, strict integer `1–365` validation, unique completion, streaks, milestones, calendar matrix, CSV sanitization).
- [js/storage.js](js/storage.js):
  - `LocalDemoStore`: Offline synthetic dataset persisted in `localStorage` (active by default when `DEMO_MODE: true`).
  - `SupabaseStore`: Pure `fetch` client using **only** the public `anon` key + authenticated user JWT (explicitly rejects `service_role` keys).

### Database Schema (`supabase/`)
- [supabase/schema.sql](supabase/schema.sql): 8 tables (`profiles`, `challenge_deposits`, `idempotency_records`, `reminder_threads`, `processed_emails`, `pending_email_confirmations`, `notification_log`, `activity_log`) with `ENABLE` + `FORCE ROW LEVEL SECURITY` on every table, zero `anon` access, immutable append-only `activity_log` (`BEFORE UPDATE OR DELETE` trigger), unique active amounts/emails/notifications, and **one unified internal atomic deposit engine** (`_apply_deposits_atomic`) shared by website RPCs (`record_deposit`, `record_deposits_batch`), pending-email confirmation (`resolve_pending_email_confirmation`), and `service_role`-only `process_email_reply_tx`. Undo retries are idempotent via `idempotency_records`. All internal/helper functions revoke `EXECUTE` from `PUBLIC`, `anon`, and `authenticated`.
- [supabase/rls_verification.sql](supabase/rls_verification.sql): Post-deploy SQL checks for RLS isolation, immutable audit, and RPC privilege lockdown.
- [supabase/seed_synthetic.sql](supabase/seed_synthetic.sql): Optional commented dev-only synthetic seed script.

### Google Apps Script Backend (`apps-script/`)
- [apps-script/Config.gs](apps-script/Config.gs): Reads all secrets exclusively from `PropertiesService.getScriptProperties()`.
- [apps-script/EmailParser.gs](apps-script/EmailParser.gs): Strips quoted replies & signatures, extracts/validates sender + SPF/DKIM failure checks, neutralizes prompt injections, and provides a deterministic English/Hindi/Hinglish fallback parser.
- [apps-script/NvidiaClient.gs](apps-script/NvidiaClient.gs): Live model discovery (`discoverNvidiaModels`), endpoint availability probing, strict JSON classification validator, numeric-hallucination guard on motivational copy, and automatic deterministic fallback.
- [apps-script/SupabaseClient.gs](apps-script/SupabaseClient.gs): REST/RPC backend client using `SUPABASE_SERVICE_ROLE_KEY` from Script Properties only.
- [apps-script/EmailService.gs](apps-script/EmailService.gs): Email templates and deterministic stats calculators.
- [apps-script/Code.gs](apps-script/Code.gs): Core email-to-DB-to-confirmation orchestration (strictly never confirms until DB transaction succeeds).
- [apps-script/Triggers.gs](apps-script/Triggers.gs): Trigger installers and IST entry points (`sendDailyMorningReminder`, `checkEmailReplies`, `sendEveningReminder`, `sendWeeklySummary`, `sendMonthlySummaryIfLastDay`).
- [apps-script/appsscript.json](apps-script/appsscript.json): Manifest with timezone `Asia/Kolkata` and minimal OAuth scopes.

---

## Architecture

```mermaid
flowchart LR
  User["User (Mobile / Desktop Browser)"] -->|"JWT + Anon Key (HTTPS)"| Pages["GitHub Pages PWA (HTML/CSS/JS)"]
  Pages -->|"RLS-Protected REST & RPC"| Supabase["Supabase PostgreSQL (Free Tier)"]
  Gmail["User Gmail"] -->|"Reply to Reminder Thread"| AppsScript["Google Apps Script (5-min Poll)"]
  AppsScript -->|"Untrusted Quoted-Stripped Text"| Nvidia["NVIDIA NIM API (Optional + Fallback)"]
  AppsScript -->|"service_role Atomic RPC"| Supabase
  AppsScript -->|"Confirm / Remind / Summary"| Gmail
```

---

## Run Locally & Test

### 1. Run Automated Tests (Zero Installs Required)
Requires Node.js (tested on v24.16.0):
```bash
node --test tests/*.test.js
```
Latest local run: **41 passed, 0 failed**.

### 2. Preview Locally (Demo Mode with Synthetic Data)
Serve the folder over localhost using Python:
```bash
python -m http.server 8080
```
Then open `http://localhost:8080` in your browser. All data is synthetic and stored only in your browser's `localStorage`.

---

## Integration Status

| Component | Status | Notes |
| --- | --- | --- |
| 3-screen PWA Frontend & Demo Mode | **Implemented & unit-tested** | Live browser visual test pending local preview |
| Deterministic domain logic & validation | **Implemented & tested (33 tests)** | Shared across browser & Node tests |
| Supabase SQL schema, RLS & atomic RPCs | **Written (unapplied)** | Not yet executed against a live Supabase project |
| Google Apps Script backend & triggers | **Written & simulated (automation OFF)** | All email replies currently route to `pending_email_confirmations` for signed-in website confirmation (`TRUSTED_HEADER_PROVENANCE_VERIFIED = false`); header provenance for auto-deposits is NOT established |
| NVIDIA NIM model discovery & live calls | **Client implemented (unverified live)** | `NVIDIA_API_KEY` not read/used here; run `discoverAndPrintNvidiaModels()` after configuring Script Properties |
| GitHub repo & GitHub Pages deployment | **Not provisioned** | Pending your approval & account setup |

---

## Next Steps (Supervised Setup)
Follow [docs/SETUP_AND_SECURITY.md](docs/SETUP_AND_SECURITY.md) for:
1. Creating the Supabase project, running `schema.sql`, and running `rls_verification.sql`.
2. Creating a separate private/public GitHub repository and enabling GitHub Pages safely (only public anon key in frontend).
3. Setting up Google Apps Script, Script Properties, minimal OAuth permissions, and running `discoverAndPrintNvidiaModels()`.
4. Installing triggers and running end-to-end live verification tests.
