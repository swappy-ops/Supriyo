// Live security/endpoint checks against a running instance.
// Prints PASS/FAIL lines only — never secrets, passwords, hashes or customer data.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const root = path.join(__dirname, '..');
const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
const envVal = (key) => (env.match(new RegExp(`^${key}=(.*)$`, 'm')) || [])[1] || '';
const APP_ID = envVal('CASHFREE_APP_ID');
const SECRET = envVal('CASHFREE_SECRET_KEY');

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} — ${name}${detail ? ` (${detail})` : ''}`); };

const get = (url, opts) => fetch(url, { redirect: 'manual', ...opts }).catch((e) => ({ status: 0, text: async () => String(e.message) }));
const hasSecret = (text) => (APP_ID && text.includes(APP_ID)) || (SECRET && text.includes(SECRET));

(async () => {
  // 1. Public endpoints respond and never leak provider credentials.
  const cfg = await get(`${BASE}/api/config`);
  const cfgText = await cfg.text();
  check('GET /api/config returns 200', cfg.status === 200, `status ${cfg.status}`);
  check('config exposes no Cashfree credentials', !hasSecret(cfgText));
  check('config reports configured seller WhatsApp number', cfgText.includes('917982523582'));

  const products = await get(`${BASE}/api/products`);
  const prodText = await products.text();
  check('GET /api/products returns 200', products.status === 200, `status ${products.status}`);
  check('products response leaks no credentials', !hasSecret(prodText));

  const home = await get(`${BASE}/`);
  const homeText = await home.text();
  check('storefront returns 200', home.status === 200, `status ${home.status}`);
  check('storefront HTML leaks no credentials', !hasSecret(homeText));
  check('storefront HTML has no hardcoded seller/secret keys', !/CASHFREE_(APP_ID|SECRET)|x-client-secret/i.test(homeText));

  const adminPage = await get(`${BASE}/admin.html`);
  check('admin page shell loads (auth is on the API)', adminPage.status === 200, `status ${adminPage.status}`);
  const adminText = await adminPage.text();
  check('admin HTML leaks no credentials', !hasSecret(adminText));

  // 2. Admin API requires authentication.
  for (const p of ['/api/admin/settings', '/api/admin/orders', '/api/admin/orders/SR-FAKE/events']) {
    const r = await get(`${BASE}${p}`);
    check(`unauthenticated ${p} is rejected`, r.status === 401, `status ${r.status}`);
  }
  const ship = await fetch(`${BASE}/api/admin/orders/SR-FAKE/ship`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' }, body: '{}' });
  check('unauthenticated admin write is rejected', ship.status === 401, `status ${ship.status}`);

  // 3. Order data is not publicly readable without buyer proof.
  const noProof = await get(`${BASE}/api/orders/SR-DOES-NOT-EXIST`);
  check('order lookup without proof is rejected', [404].includes(noProof.status), `status ${noProof.status}`);
  const wrongProof = await get(`${BASE}/api/orders/SR-DOES-NOT-EXIST?p=0000`);
  check('order lookup with wrong proof is rejected', wrongProof.status === 404, `status ${wrongProof.status}`);

  // 4. Webhook signature validation.
  const payload = JSON.stringify({ type: 'PAYMENT_WEBHOOK', data: { order: { order_id: 'ORDER-LIVECHECK-NOOP' } } });
  const unsigned = await fetch(`${BASE}/api/webhooks/cashfree`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload });
  check('unsigned webhook rejected', unsigned.status === 401, `status ${unsigned.status}`);
  const badSig = await fetch(`${BASE}/api/webhooks/cashfree`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-signature': Buffer.from('nope').toString('base64'), 'x-webhook-timestamp': String(Math.floor(Date.now() / 1000)) }, body: payload });
  check('bad-signature webhook rejected', badSig.status === 401, `status ${badSig.status}`);
  const staleTs = await fetch(`${BASE}/api/webhooks/cashfree`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-signature': crypto.createHmac('sha256', SECRET).update('1000000000' + payload).digest('base64'), 'x-webhook-timestamp': '1000000000' }, body: payload });
  check('webhook with old timestamp rejected', staleTs.status === 401, `status ${staleTs.status}`);
  const ts = String(Math.floor(Date.now() / 1000));
  const signed = await fetch(`${BASE}/api/webhooks/cashfree`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-signature': crypto.createHmac('sha256', SECRET).update(ts + payload).digest('base64'), 'x-webhook-timestamp': ts }, body: payload });
  const signedText = await signed.text();
  check('correctly signed webhook accepted', signed.status === 200, `status ${signed.status} ${signedText}`);

  // 5. Failed admin login counts against the rate limit and never reveals state.
  const badLogin = await fetch(`${BASE}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'definitely-not-the-password' }) });
  check('wrong admin password rejected', badLogin.status === 401, `status ${badLogin.status}`);

  // 6. Real admin login with the rotated password (value read from the local file, never printed).
  const creds = fs.readFileSync(path.join(root, 'ADMIN_LOGIN.local.txt'), 'utf8');
  const realPassword = (creds.match(/Password: (.+)/) || [])[1] || '';
  const login = await fetch(`${BASE}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: realPassword }) });
  check('rotated admin password works', login.status === 200, `status ${login.status}`);
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const settings = await fetch(`${BASE}/api/admin/settings`, { headers: { cookie } });
  check('authenticated admin settings reachable', settings.status === 200, `status ${settings.status}`);
  const settingsText = await settings.text();
  check('admin settings leak no credentials', !hasSecret(settingsText));
  const noOrigin = await fetch(`${BASE}/api/admin/settings/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-requested-with': 'XMLHttpRequest' }, body: JSON.stringify({ whatsapp: '917982523582' }) });
  check('cross-origin admin write without Origin is rejected', noOrigin.status === 403, `status ${noOrigin.status}`);
  const logout = await fetch(`${BASE}/api/admin/logout`, { method: 'POST', headers: { cookie, 'x-requested-with': 'XMLHttpRequest' } });
  check('logout works', logout.status === 200, `status ${logout.status}`);
  const reuse = await fetch(`${BASE}/api/admin/settings`, { headers: { cookie } });
  check('session invalidated after logout', reuse.status === 401, `status ${reuse.status}`);

  const failed = results.filter((r) => !r.ok);
  console.log(`\nLIVE CHECKS: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
})().catch((error) => { console.error('LIVE_CHECKS_CRASHED: ' + error.message); process.exitCode = 1; });
