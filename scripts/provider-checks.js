// Live provider/webhook checks: notify URL, duplicate webhook idempotency,
// refund status refresh. Prints PASS/FAIL only.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const root = path.join(__dirname, '..');
const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
const envVal = (key) => (env.match(new RegExp(`^${key}=(.*)$`, 'm')) || [])[1] || '';
const SECRET = envVal('CASHFREE_SECRET_KEY');
const APP_ID = envVal('CASHFREE_APP_ID');

const PAID_ORDER = 'SR-F2CD999B82B09EF6D4B05883';
const PAYMENT_ID = '1480546215312627200';
const PUBLIC_URL = envVal('PUBLIC_URL');

const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} — ${name}${detail ? ` (${detail})` : ''}`); };

const cfGet = async (p) => {
  const r = await fetch(`https://sandbox.cashfree.com/pg${p}`, { headers: { 'x-api-version': '2026-01-01', 'x-client-id': APP_ID, 'x-client-secret': SECRET } });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};

(async () => {
  // 1. A freshly created order must register the live tunnel webhook/return URLs.
  const fresh = await fetch(`${BASE}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Idempotency-Key': `notify-url-check-${Date.now()}` },
    body: JSON.stringify({ name: 'URL Check', phone: '9876543219', address: '2 Station Road, Pune 411001', items: [{ id: 1, qty: 1 }] }),
  });
  const freshJson = await fresh.json().catch(() => ({}));
  check('fresh order created for URL verification', fresh.status === 201 && Boolean(freshJson.id), `status ${fresh.status}`);
  const order = await cfGet(`/orders/${freshJson.id}`);
  const notify = order.json?.order_meta?.notify_url || order.json?.notify_url || '';
  const ret = order.json?.order_meta?.return_url || order.json?.return_url || '';
  check('provider order reachable with configured credentials', order.status === 200, `status ${order.status}`);
  check('Cashfree notify_url matches the live webhook URL', notify === `${PUBLIC_URL}/api/webhooks/cashfree`, notify || 'not returned by API');
  check('Cashfree return_url points at the live tracking page', ret.startsWith(`${PUBLIC_URL}/order.html`), ret || 'not returned by API');

  // The earlier paid order still reports PAID at the provider.
  const paidOrder = await cfGet(`/orders/${PAID_ORDER}`);
  check('paid sandbox order still reports PAID', paidOrder.status === 200 && String(paidOrder.json?.order_status) === 'PAID', String(paidOrder.json?.order_status));

  // 2. Duplicate signed webhook: must be accepted and must not double-apply.
  const payload = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: PAID_ORDER }, payment: { cf_payment_id: PAYMENT_ID, payment_status: 'SUCCESS' } } });
  const ts = String(Math.floor(Date.now() / 1000));
  const headers = { 'content-type': 'application/json', 'x-webhook-signature': crypto.createHmac('sha256', SECRET).update(ts + payload).digest('base64'), 'x-webhook-timestamp': ts };
  const first = await fetch(`${BASE}/api/webhooks/cashfree`, { method: 'POST', headers, body: payload });
  const second = await fetch(`${BASE}/api/webhooks/cashfree`, { method: 'POST', headers, body: payload });
  check('duplicate signed webhook accepted twice', first.status === 200 && second.status === 200, `${first.status}/${second.status}`);

  // 3. Payment status refresh on the paid order.
  const refresh = await fetch(`${BASE}/api/orders/${PAID_ORDER}/verify-payment`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ p: '3210' }) });
  const refreshJson = await refresh.json().catch(() => ({}));
  check('paid order still reports paid after refresh', refreshJson.paymentStatus === 'paid', JSON.stringify(refreshJson));

  // 4. Refund status refresh against the provider.
  const refunds = await cfGet(`/orders/${PAID_ORDER}/refunds`);
  const refundList = Array.isArray(refunds.json) ? refunds.json : (refunds.json?.refunds || []);
  console.log(`  info — provider refunds: ${refundList.map((r) => `${r.refund_id || r.cf_refund_id}:${r.refund_status}`).join(', ') || 'none yet'}`);
  const reconcile = await (async () => {
    const login = await fetch(`${BASE}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: (fs.readFileSync(path.join(root, 'ADMIN_LOGIN.local.txt'), 'utf8').match(/Password: (.+)/) || [])[1] }) });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const r = await fetch(`${BASE}/api/admin/orders/${PAID_ORDER}/refund/reconcile`, { method: 'POST', headers: { cookie, origin: BASE, 'x-requested-with': 'XMLHttpRequest' } });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  })();
  console.log(`  info — refund reconcile: status ${reconcile.status} ${JSON.stringify(reconcile.json)}`);
  check('refund reconcile returns a provider-backed status', reconcile.status === 200 && ['pending', 'success', 'onhold', 'processing', 'review_required'].includes(reconcile.json.status), JSON.stringify(reconcile.json));

  const failed = results.filter((r) => !r).length;
  console.log(`\nPROVIDER/WEBHOOK CHECKS: ${results.length - failed}/${results.length} passed`);
  if (failed) process.exitCode = 1;
})().catch((error) => { console.error('CHECKS_CRASHED: ' + error.message); process.exitCode = 1; });
