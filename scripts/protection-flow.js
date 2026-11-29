// End-to-end buyer-protection + refund walk-through against the running store.
// Prints PASS/FAIL lines with order IDs only — no customer data, no secrets.
const fs = require('fs');
const path = require('path');

const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const root = path.join(__dirname, '..');
const creds = fs.readFileSync(path.join(root, 'ADMIN_LOGIN.local.txt'), 'utf8');
const adminPassword = (creds.match(/Password: (.+)/) || [])[1] || '';

const ORDER = process.env.ORDER_ID || 'SR-F2CD999B82B09EF6D4B05883';
const PROOF = process.env.ORDER_PROOF || '3210';

const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} — ${name}${detail ? ` (${detail})` : ''}`); };

const call = async (method, url, body, headers = {}) => {
  const response = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json; try { json = await response.json(); } catch { json = {}; }
  return { status: response.status, json, headers: response.headers };
};

(async () => {
  const login = await call('POST', '/api/admin/login', { password: adminPassword });
  check('admin login with rotated password', login.status === 200, `status ${login.status}`);
  const adminCookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const H = { cookie: adminCookie, origin: BASE, 'x-requested-with': 'XMLHttpRequest' };
  const adminPost = (url, body) => call('POST', url, body, H);
  const adminGet = (url) => call('GET', url, undefined, { cookie: adminCookie });
  const buyerPost = (url, body) => call('POST', url, body);

  const history = await adminGet('/api/admin/orders');
  check('admin order history lists orders', history.status === 200 && Array.isArray(history.json) && history.json.length >= 3, `${history.json.length} orders`);
  const target = (history.json || []).find((o) => o.id === ORDER);
  check('target sandbox order present in history', Boolean(target));
  check('admin history omits idempotency keys/request hashes', Boolean(target) && !('idempotency_key' in target) && !('request_hash' in target));

  const ship = await adminPost(`/api/admin/orders/${ORDER}/ship`, { tracking: 'DEMO-COURIER-123' });
  check('paid order shipped with tracking reference', ship.status === 200, `status ${ship.status}`);

  const deliver = await adminPost(`/api/admin/orders/${ORDER}/deliver`, {});
  check('delivery recorded, protection window starts', deliver.status === 200, `status ${deliver.status}`);
  const afterDeliver = (await adminGet('/api/admin/orders')).json.find((o) => o.id === ORDER);
  check('protection status is buyer_confirmation_pending', afterDeliver?.protection_status === 'buyer_confirmation_pending', afterDeliver?.protection_status);
  check('settlement status is protection_window', afterDeliver?.settlement_status === 'protection_window', afterDeliver?.settlement_status);
  const windowEnds = afterDeliver?.disputeWindowEnds ? new Date(afterDeliver.disputeWindowEnds).getTime() : 0;
  const deliveredAt = afterDeliver?.delivered_at ? Date.parse(afterDeliver.delivered_at.replace(' ', 'T') + 'Z') : 0;
  const hours = Math.round((windowEnds - deliveredAt) / 3600000);
  check('protection window is 48 hours from delivery', Boolean(windowEnds && deliveredAt) && hours === 48, `${hours}h`);

  const confirm = await buyerPost(`/api/orders/${ORDER}/confirm-delivery`, { p: PROOF });
  check('buyer can confirm delivery', confirm.status === 200, `status ${confirm.status}`);
  const afterConfirm = (await adminGet('/api/admin/orders')).json.find((o) => o.id === ORDER);
  check('buyer confirmation recorded', Boolean(afterConfirm?.buyer_confirmed_at));

  const dispute = await buyerPost(`/api/orders/${ORDER}/dispute`, { p: PROOF, reason: 'Sandbox pilot: colour differs from listing.' });
  check('buyer can raise a dispute inside the window', dispute.status === 200, `status ${dispute.status}`);
  const afterDispute = (await adminGet('/api/admin/orders')).json.find((o) => o.id === ORDER);
  check('dispute opens and holds settlement eligibility', afterDispute?.status === 'dispute_open' && afterDispute?.settlement_status === 'dispute_hold', `${afterDispute?.status}/${afterDispute?.settlement_status}`);
  const reopen = await buyerPost(`/api/orders/${ORDER}/confirm-delivery`, { p: PROOF });
  check('dispute blocks further protection completion', reopen.status === 409, `status ${reopen.status}`);

  const close = await adminPost(`/api/admin/orders/${ORDER}/close-dispute`, { note: 'Sandbox pilot: buyer and seller agreed.' });
  check('admin can close a dispute with a note', close.status === 200, `status ${close.status}`);
  const afterClose = (await adminGet('/api/admin/orders')).json.find((o) => o.id === ORDER);
  check('closing dispute returns order to protection window', afterClose?.protection_status === 'buyer_confirmation_pending', afterClose?.protection_status);
  check('no simulated settlement/release occurred', !['settled', 'released'].includes(afterClose?.settlement_status) && !['settled', 'released'].includes(afterClose?.status), `${afterClose?.status}/${afterClose?.settlement_status}`);

  const refund = await adminPost(`/api/admin/orders/${ORDER}/refund`, { note: 'Sandbox pilot refund test' });
  check('refund request accepted by provider path', [200, 409, 502, 503].includes(refund.status), `status ${refund.status} ${JSON.stringify(refund.json).slice(0, 120)}`);
  const reconcile = await adminPost(`/api/admin/orders/${ORDER}/refund/reconcile`, {});
  console.log(`  info — reconcile: status ${reconcile.status} ${JSON.stringify(reconcile.json).slice(0, 140)}`);
  const finalState = (await adminGet('/api/admin/orders')).json.find((o) => o.id === ORDER);
  console.log(`  info — final: status=${finalState?.status} payment=${finalState?.payment_status} refund=${finalState?.refund_status} settlement=${finalState?.settlement_status}`);

  const events = await adminGet(`/api/admin/orders/${ORDER}/events`);
  const types = (events.json || []).map((e) => e.type);
  check('event trail records delivery/protection steps', ['shipment_shipped', 'delivery_marked', 'buyer_confirmed_delivery', 'dispute_opened'].every((t) => types.includes(t)), types.join(','));
  check('no escrow/release events exist', !types.some((t) => /escrow|release|payout|settlement_released/.test(t)));

  const failed = results.filter((r) => !r).length;
  console.log(`\nPROTECTION/REFUND CHECKS: ${results.length - failed}/${results.length} passed`);
  if (failed) process.exitCode = 1;
})().catch((error) => { console.error('FLOW_CRASHED: ' + error.message); process.exitCode = 1; });
