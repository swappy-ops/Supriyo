// Local admin/settings + database integrity diagnostics (no secrets printed).
const fs = require('fs');
const path = require('path');
const { db } = require('../db');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const root = path.join(__dirname, '..');

(async () => {
  console.log(`integrity_check: ${db.prepare('PRAGMA integrity_check').get().integrity_check}`);
  console.log(`foreign_key_violations: ${db.prepare('PRAGMA foreign_key_check').all().length}`);
  console.log(`orders: ${db.prepare('SELECT COUNT(*) c FROM orders').get().c}, products: ${db.prepare('SELECT COUNT(*) c FROM products').get().c}, events: ${db.prepare('SELECT COUNT(*) c FROM events').get().c}`);
  const err = db.prepare("SELECT note FROM events WHERE type='provider_verification_error' ORDER BY id DESC LIMIT 1").get();
  console.log(`last_provider_verification_error: ${err ? err.note : 'none'}`);
  const wa = db.prepare("SELECT value FROM app_settings WHERE key='seller_whatsapp_number'").get();
  console.log(`db seller_whatsapp_number: ${wa && wa.value ? 'set (' + wa.value.slice(0, 4) + '****' + wa.value.slice(-4) + ')' : 'not set (env fallback in use)'}`);

  const pw = (fs.readFileSync(path.join(root, 'ADMIN_LOGIN.local.txt'), 'utf8').match(/Password: (.+)/) || [])[1];
  const login = await fetch(`${BASE}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: pw }) });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const H = { cookie, origin: BASE, 'x-requested-with': 'XMLHttpRequest', 'content-type': 'application/json' };
  console.log(`admin_login: ${login.status}`);
  const save = await fetch(`${BASE}/api/admin/settings/whatsapp`, { method: 'POST', headers: H, body: JSON.stringify({ whatsapp: '917982523582' }) });
  const saveJson = await save.json().catch(() => ({}));
  console.log(`save_seller_number: ${save.status} -> ${JSON.stringify(saveJson).replace(/917982523582/g, '9179****3582')}`);
  const short = await fetch(`${BASE}/api/admin/settings/whatsapp`, { method: 'POST', headers: H, body: JSON.stringify({ whatsapp: '123' }) });
  console.log(`short_number_rejected: ${short.status}`);
  const settings = await fetch(`${BASE}/api/admin/settings`, { headers: { cookie } });
  const settingsJson = await settings.json().catch(() => ({}));
  console.log(`settings: ${JSON.stringify(settingsJson).replace(/917982523582/g, '9179****3582')}`);
  const logout = await fetch(`${BASE}/api/admin/logout`, { method: 'POST', headers: H });
  console.log(`logout: ${logout.status}`);
  const reuse = await fetch(`${BASE}/api/admin/settings`, { headers: { cookie } });
  console.log(`session_after_logout: ${reuse.status}`);
})().catch((error) => { console.error('DIAG_CRASHED: ' + error.message); process.exitCode = 1; });
