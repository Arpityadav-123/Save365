/* Save365 Public Frontend Configuration Template
 *
 * SECURITY WARNING:
 * - Copy this file to js/config.js for live Supabase deployment (js/config.js is gitignored),
 *   OR inject public values during a GitHub Pages build step.
 * - ONLY place your Supabase Project URL and public publishable (`sb_publishable_...`)
 *   or legacy `anon` key here. RLS protects every row per authenticated user.
 * - NEVER put `sb_secret_...`, `service_role` JWTs, `NVIDIA_API_KEY`, Gmail tokens,
 *   or any secret credential in frontend code or public repositories.
 * - Client-side validation cannot reliably detect all secret key formats; treat key
 *   separation and human/CI review as the real security boundary.
 */
window.SAVE365_CONFIG = Object.freeze({
  DEMO_MODE: true,
  SUPABASE_URL: '',       // e.g. 'https://your-project-ref.supabase.co'
  SUPABASE_ANON_KEY: '',  // Public anon key ONLY (RLS protects every row)
  APP_NAME: 'Save365',
  ALLOW_SELF_SIGNUP: true, // Enabled so users can create their own private dashboard; set false for invite-only
  TIMEZONE: 'Asia/Kolkata',
  DEFAULT_DISPLAY_NAME: 'Arpit'
});
