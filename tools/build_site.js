/* Save365 Static Site Builder (Cloudflare Pages / Netlify / local bundle)
 * Zero dependencies. Copies ONLY public frontend assets into `_site/` and
 * generates `_site/js/config.js` from environment variables (SUPABASE_URL, SUPABASE_ANON_KEY).
 *
 * Usage:
 *   node tools/build_site.js
 * Output directory:
 *   _site
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, '_site');

const PUBLIC_FILES = [
  'index.html',
  'manifest.webmanifest',
  'sw.js',
  '_headers',
  'css/styles.css',
  'js/config.example.js',
  'js/domain.js',
  'js/storage.js',
  'js/ui.js',
  'js/app.js'
];

function assertPublicKeyOnly(rawKey) {
  const key = String(rawKey || '').trim();
  if (/^sb_secret_/i.test(key)) {
    throw new Error('REFUSED: Supabase secret keys (sb_secret_*) must never be placed in public frontend config.');
  }
  const parts = key.split('.');
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (String(payload.role || '').toLowerCase() === 'service_role') {
        throw new Error('REFUSED: service_role JWT must never be placed in public frontend config.');
      }
    } catch (err) {
      if (err && /REFUSED:/.test(err.message)) throw err;
    }
  }
  return key;
}

function buildSite() {
  const url = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = assertPublicKeyOnly(process.env.SUPABASE_ANON_KEY || '');
  const live = url.startsWith('https://') && key.length > 20;

  // Clean output dir
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  // Copy explicit public file allowlist
  for (const rel of PUBLIC_FILES) {
    const src = path.join(ROOT, rel);
    const dst = path.join(OUT, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  // Copy public icons in assets/
  const assetsSrc = path.join(ROOT, 'assets');
  const assetsDst = path.join(OUT, 'assets');
  fs.mkdirSync(assetsDst, { recursive: true });
  for (const file of fs.readdirSync(assetsSrc)) {
    fs.copyFileSync(path.join(assetsSrc, file), path.join(assetsDst, file));
  }

  // Generate public config.js (NEVER commits local js/config.js)
  const configJs = [
    '/* Generated at build time from public environment variables. */',
    'window.SAVE365_CONFIG = Object.freeze(' +
      JSON.stringify(
        {
          DEMO_MODE: !live,
          SUPABASE_URL: live ? url : '',
          SUPABASE_ANON_KEY: live ? key : '',
          APP_NAME: 'Save365',
          TIMEZONE: 'Asia/Kolkata',
          DEFAULT_DISPLAY_NAME: 'Arpit'
        },
        null,
        2
      ) +
      ');',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(OUT, 'js/config.js'), configJs, 'utf8');

  console.log(
    live
      ? `Built _site/ with LIVE Supabase public config (${url}).`
      : 'Built _site/ in DEMO_MODE (set SUPABASE_URL and SUPABASE_ANON_KEY for live Supabase).'
  );
}

buildSite();
