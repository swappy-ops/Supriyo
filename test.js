// HTTP integration tests against an isolated SQLite database; Cashfree network calls are mocked.
const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { hashPassword } = require('./password');

(async () => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), `saree-test-${process.pid}-`));
  const dbPath = path.join(testDir, 'data', 'store.sqlite');
  Object.assign(process.env, {
    DATABASE_PATH: dbPath,
    ADMIN_PASSWORD_HASH: await hashPassword('pilot-admin-secret-123'),
    CASHFREE_APP_ID: 'sandbox-test-id',
    CASHFREE_SECRET_KEY: 'test_webhook_secret_only',
    CASHFREE_ENV: 'sandbox',
    PUBLIC_URL: 'http://localhost:3000',
    SELLER_WHATSAPP_NUMBER: '919999999999',
    PROTECTION_WINDOW_HOURS: '48',
  });
  const { app, cashfree, autoSettle, applyPaymentStatus, setPublicUrl } = require('./server');
  const { db, createStartupBackup } = require('./db');
  let n = 0;
  const ok = (label) => console.log(`  ✓ ${++n}. ${label}`);
  let mode = 'PENDING';
  const paymentsByOrder = new Map();
  const remoteOrderStatus = new Map();
  let refundState = 'PENDING';
  let refundAmountOverride = null;
  let capturedOrder;
  const realCreatePaymentSession = cashfree.createPaymentSession;
  let paymentAmountOverride = null;
  let failCheckoutAfterProviderCreate = false;
  const checkoutProviderOrderIds = [];
  cashfree.createPaymentSession = async (order, providerOrderId) => {
    capturedOrder = order;
    checkoutProviderOrderIds.push(providerOrderId);
    remoteOrderStatus.set(providerOrderId, 'ACTIVE');
    if (failCheckoutAfterProviderCreate) {
      failCheckoutAfterProviderCreate = false;
      throw new Error('Simulated connection loss after Cashfree created the order.');
    }
    return { paymentSessionId: `session_${providerOrderId}`, cfOrderId: providerOrderId };
  };
  cashfree.getOrder = async (providerOrderId) => ({ order_id: providerOrderId, order_status: remoteOrderStatus.get(providerOrderId) || 'ACTIVE' });
  cashfree.fetchPayments = async (providerOrderId) => paymentsByOrder.get(providerOrderId) || [];
  cashfree.fetchPayment = async (orderId, paymentId) => ({
    order_id: orderId, cf_payment_id: paymentId, payment_status: mode,
    payment_amount: paymentAmountOverride ?? capturedOrder.total, payment_currency: 'INR',
  });
  cashfree.createRefund = async (orderId, refundId, amount) => ({ refund_id: refundId, cf_refund_id: 'provider-ref-1', refund_status: refundState, refund_amount: refundAmountOverride ?? amount, refund_currency: 'INR', order_id: orderId });
  cashfree.fetchRefund = async (orderId, refundId) => ({ refund_id: refundId, cf_refund_id: 'provider-ref-1', refund_status: refundState, refund_amount: refundAmountOverride ?? capturedOrder.total, refund_currency: 'INR', order_id: orderId });

  const sign = (body, timestamp = String(Date.now())) => ({
    timestamp,
    signature: crypto.createHmac('sha256', process.env.CASHFREE_SECRET_KEY).update(timestamp + body).digest('base64'),
  });
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const origin = base;
  let cookie = '';
  const request = async (url, options = {}) => {
    const response = await fetch(base + url, options);
    const text = await response.text();
    let json; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, json, text, headers: response.headers };
  };
  const post = (url, body, headers = {}) => request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const adminPost = (url, body) => post(url, body, { Cookie: cookie, Origin: origin, 'X-Requested-With': 'XMLHttpRequest' });
  const adminGet = (url) => request(url, { headers: { Cookie: cookie } });

  try {
    assert.equal((await request('/')).status, 200); ok('server starts and serves storefront');
    assert.equal((await request('/api/config')).json.cashfreeReady, true); ok('public config reports sandbox setup without exposing secrets');
    const backupPath = await createStartupBackup();
    assert(fs.existsSync(backupPath));
    const backupDb = new (require('better-sqlite3'))(backupPath);
    assert.equal(backupDb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    backupDb.close();
    ok('SQLite online startup backup is created and readable');
    setPublicUrl('https://test-tunnel.trycloudflare.com');
    assert.equal((await request('/api/config')).json.publicUrl, 'https://test-tunnel.trycloudflare.com');
    const originalFetch = global.fetch;
    let providerCreateBody;
    global.fetch = async (_url, options) => {
      providerCreateBody = JSON.parse(options.body);
      return { ok: true, status: 200, json: async () => ({ order_id: 'tunnel-probe-01', payment_session_id: 'session-probe' }) };
    };
    await realCreatePaymentSession({ id: 'TUNNEL-PROBE', phone: '9876543210', customer_name: 'Probe', total: 100 }, 'tunnel-probe-01');
    global.fetch = originalFetch;
    assert.equal(providerCreateBody.order_meta.return_url, 'https://test-tunnel.trycloudflare.com/order.html?id=TUNNEL-PROBE&p=3210');
    assert.equal(providerCreateBody.order_meta.notify_url, 'https://test-tunnel.trycloudflare.com/api/webhooks/cashfree');
    ok('live tunnel URL propagates to Cashfree return and webhook URLs');
    const products = (await request('/api/products')).json;
    assert(products.length >= 6); ok('catalogue products are retrieved');

    assert.equal((await post('/api/orders', { name: 'A', phone: '123', address: 'x', items: [] })).status, 400); ok('rejects bad customer input');
    assert.equal((await post('/api/orders', { name: 'Riya', phone: '9876543210', address: '123 Market Road, Jaipur', items: [] })).status, 400); ok('rejects empty cart');
    const idempotency = 'test-order-key-0001';
    const validInput = { name: 'Riya', phone: '+91 98765 43210', address: '12 MG Road, Noida 201301', items: [{ id: products[0].id, qty: 2, price: 1 }] };
    assert.equal((await post('/api/orders', validInput)).status, 400); ok('requires idempotency key');
    assert.equal((await post('/api/orders', { ...validInput, items: [{ id: 999999, qty: 1 }] }, { 'Idempotency-Key': 'bad-product-01' })).status, 400); ok('rejects nonexistent product');
    assert.equal((await post('/api/orders', { ...validInput, items: [{ id: products[0].id, qty: 11 }] }, { 'Idempotency-Key': 'bad-quantity-01' })).status, 400); ok('rejects invalid quantity');
    assert.equal((await post('/api/orders', { ...validInput, items: [{ id: products[0].id, qty: 1.5 }] }, { 'Idempotency-Key': 'fraction-qty-01' })).status, 400); ok('rejects fractional quantity');
    db.prepare('UPDATE products SET in_stock = 0 WHERE id = ?').run(products[0].id);
    assert.equal((await post('/api/orders', { ...validInput, items: [{ id: products[0].id, qty: 1 }] }, { 'Idempotency-Key': 'sold-out-order-01' })).status, 400); ok('prevents ordering unavailable product');
    db.prepare('UPDATE products SET in_stock = 1 WHERE id = ?').run(products[0].id);

    const orderResponse = await post('/api/orders', validInput, { 'Idempotency-Key': idempotency });
    assert.equal(orderResponse.status, 201);
    const order = orderResponse.json;
    assert.equal(order.total, products[0].price * 2); assert.match(order.id, /^SR-[0-9A-F]{24}$/);
    assert.equal(order.checkout.paymentSessionId, `session_${order.id}`); assert.equal(capturedOrder.total, order.total);
    assert(order.whatsappText.includes(order.id) && order.whatsappText.includes('× 2') && order.whatsappText.includes('Track this order'));
    assert(order.whatsappText.includes('Payment state: PENDING') && order.whatsappText.includes('https://test-tunnel.trycloudflare.com/order.html?id='));
    ok('creates unique order, ignores browser price, creates server-side Cashfree session and WhatsApp handoff');
    const duplicate = await post('/api/orders', validInput, { 'Idempotency-Key': idempotency });
    assert.equal(duplicate.json.id, order.id); assert.equal(db.prepare('SELECT COUNT(*) c FROM orders').get().c, 1); ok('repeated order submission returns same saved order');
    assert.equal((await post('/api/orders', { ...validInput, name: 'Someone Else' }, { 'Idempotency-Key': idempotency })).status, 409); ok('rejects idempotency key reused for different order');
    db.prepare('UPDATE products SET in_stock = 0 WHERE id = ?').run(products[0].id);
    assert.equal((await post('/api/orders', validInput, { 'Idempotency-Key': idempotency })).json.id, order.id);
    db.prepare('UPDATE products SET in_stock = 1 WHERE id = ?').run(products[0].id);
    ok('idempotent retry returns the original order even if catalogue stock later changes');
    assert.equal((await request(`/api/orders/${order.id}?p=0000`)).status, 404); ok('tracking requires phone suffix');
    const publicOrder = (await request(`/api/orders/${order.id}?p=3210`)).json;
    assert.equal(publicOrder.total, order.total); assert.equal(publicOrder.customer_name, undefined); assert.equal(publicOrder.address, undefined); ok('tracking returns order state without exposing customer contact/address');

    assert.equal((await request('/api/admin/orders')).status, 401); ok('admin API requires authentication');
    assert.equal((await request('/admin')).status, 200); ok('admin login screen is reachable without exposing privileged data');
    assert.equal((await post('/api/admin/login', { password: 'wrong-password' })).status, 401); ok('rejects wrong admin password');
    const login = await post('/api/admin/login', { password: 'pilot-admin-secret-123' });
    assert.equal(login.status, 200); cookie = login.headers.get('set-cookie').split(';')[0]; ok('scrypt-protected login issues session cookie');
    assert.equal((await adminGet('/api/admin/orders')).json.length, 1); ok('authenticated admin can view order');
    assert.equal((await post('/api/admin/orders', {}, { Cookie: cookie, Origin: origin })).status, 403); ok('admin state-changing requests require same-origin AJAX marker');
    assert.equal((await post(`/api/admin/orders/${order.id}/ship`, { tracking: 'Courier 123' }, { Cookie: cookie, Origin: 'https://evil.example', 'X-Requested-With': 'XMLHttpRequest' })).status, 403); ok('admin state-changing routes reject cross-origin requests');
    assert.equal((await adminPost(`/api/admin/orders/${order.id}/ship`, { tracking: 'Courier 123' })).status, 400); ok('cannot ship before verified payment');
    assert.equal((await adminPost(`/api/admin/orders/${order.id}/cancel`, {})).status, 409); ok('cannot cancel an order while Cashfree still has an active checkout session');

    const tracking = await post(`/api/orders/${order.id}/verify-payment`, { p: '3210' });
    assert.equal(tracking.json.paymentStatus, 'pending'); ok('server-side payment verification leaves unconfirmed attempt pending');
    const hookBody = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: order.id }, payment: { cf_payment_id: 'pay-1', payment_status: 'SUCCESS' } } });
    assert.equal((await request('/webhooks/cashfree', { method: 'POST', body: hookBody, headers: { 'x-webhook-signature': 'not-valid', 'x-webhook-timestamp': '123' } })).status, 401); ok('rejects invalid webhook signature');
    let signed = sign(hookBody);
    let webhookHeaders = { 'x-webhook-signature': signed.signature, 'x-webhook-timestamp': signed.timestamp };
    mode = 'PENDING';
    const pendingWebhook = await request('/webhooks/cashfree', { method: 'POST', body: hookBody, headers: webhookHeaders });
    assert.equal(pendingWebhook.status, 200, pendingWebhook.text);
    assert.equal(db.prepare('SELECT payment_status FROM orders WHERE id=?').get(order.id).payment_status, 'pending'); ok('does not trust a signed success payload without Cashfree API confirmation');
    mode = 'SUCCESS';
    const successWebhook = await request('/webhooks/cashfree', { method: 'POST', body: hookBody, headers: webhookHeaders });
    assert.equal(successWebhook.status, 200, successWebhook.text);
    assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(order.id).status, 'processing');
    assert.equal(db.prepare('SELECT payment_status FROM orders WHERE id=?').get(order.id).payment_status, 'paid'); ok('Cashfree API-confirmed exact-amount success transitions order to processing');
    await request('/webhooks/cashfree', { method: 'POST', body: hookBody, headers: webhookHeaders });
    assert.equal(db.prepare("SELECT COUNT(*) c FROM events WHERE order_id=? AND type='payment_verified'").get(order.id).c, 1); ok('duplicate webhook is idempotent by Cashfree payment ID');
    const duplicatePaymentBody = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: order.id }, payment: { cf_payment_id: 'pay-2', payment_status: 'SUCCESS' } } });
    signed = sign(duplicatePaymentBody); webhookHeaders = { 'x-webhook-signature': signed.signature, 'x-webhook-timestamp': signed.timestamp };
    await request('/webhooks/cashfree', { method: 'POST', body: duplicatePaymentBody, headers: webhookHeaders });
    assert.equal(db.prepare('SELECT payment_status FROM orders WHERE id=?').get(order.id).payment_status, 'paid');
    assert.equal(db.prepare("SELECT COUNT(*) c FROM events WHERE order_id=? AND type='additional_success_payment_review'").get(order.id).c, 1); ok('second successful charge is flagged for review without applying payment twice');

    assert.equal((await adminPost(`/api/admin/orders/${order.id}/ship`, { tracking: 'Courier 123' })).status, 200); ok('paid order can be marked shipped with tracking');
    assert.equal((await adminPost(`/api/admin/orders/${order.id}/deliver`, {})).status, 200); ok('seller explicitly records delivery and starts protection window');
    assert.equal((await post(`/api/orders/${order.id}/confirm-delivery`, { p: '0000' })).status, 404); ok('buyer confirmation requires order proof');
    assert.equal((await post(`/api/orders/${order.id}/confirm-delivery`, { p: '3210' })).status, 200); ok('buyer delivery confirmation is auditable');
    assert.equal((await post(`/api/orders/${order.id}/dispute`, { p: '3210', reason: 'The item is different from the listing.' })).status, 200); ok('buyer can raise an issue during protection window');
    assert.equal(db.prepare('SELECT protection_status FROM orders WHERE id=?').get(order.id).protection_status, 'dispute_open');
    assert.equal(db.prepare('SELECT settlement_status FROM orders WHERE id=?').get(order.id).settlement_status, 'dispute_hold');
    db.prepare("UPDATE orders SET delivered_at=datetime('now','-10 days') WHERE id=?").run(order.id);
    autoSettle(); assert.equal(db.prepare('SELECT protection_status FROM orders WHERE id=?').get(order.id).protection_status, 'dispute_open');
    assert.equal(db.prepare('SELECT settlement_status FROM orders WHERE id=?').get(order.id).settlement_status, 'dispute_hold');
    ok('open dispute freezes settlement eligibility and blocks auto-advance');
    assert.equal((await adminPost(`/api/admin/orders/${order.id}/close-dispute`, { note: 'Resolved by seller; no refund agreed.' })).status, 200); ok('admin can record a dispute resolution without claiming refund');
    autoSettle(); assert.equal(db.prepare('SELECT protection_status FROM orders WHERE id=?').get(order.id).protection_status, 'settlement_eligible');
    assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(order.id).status, 'settlement_eligible'); ok('expired protection window creates internal eligibility only, never settled status');
    assert.equal(db.prepare('SELECT settlement_status FROM orders WHERE id=?').get(order.id).settlement_status, 'eligible');
    assert.throws(() => db.prepare("UPDATE orders SET settlement_status='settled' WHERE id=?").run(order.id), /settled requires a provider settlement ID\/UTR or manual payout reference/);
    assert.equal((await adminPost(`/api/admin/orders/${order.id}/manual-settlement`, { reference: 'bank-utr-manual-001' })).status, 404);
    ok('no escrow/payout endpoint exists; settlement cannot be marked settled without a reference');
    assert.equal((await adminPost(`/api/admin/orders/${order.id}/refund`, { note: 'Test sandbox refund' })).json.status, 'pending'); ok('Cashfree refund request remains pending until provider confirms');
    assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(order.id).status, 'refund_pending');
    refundState = 'SUCCESS'; refundAmountOverride = order.total - 1;
    assert.equal((await adminPost(`/api/admin/orders/${order.id}/refund/reconcile`, {})).json.status, 'review_required');
    assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(order.id).status, 'refund_pending'); ok('refund provider success with wrong amount cannot mark order refunded');
    refundAmountOverride = null;
    assert.equal((await adminPost(`/api/admin/orders/${order.id}/refund/reconcile`, {})).json.status, 'success');
    assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(order.id).status, 'refunded'); ok('refund becomes complete only after provider status confirmation');
    refundState = 'PENDING';
    assert.equal((await adminPost(`/api/admin/orders/${order.id}/refund/reconcile`, {})).json.status, 'success');
    assert.equal(db.prepare('SELECT refund_status FROM orders WHERE id=?').get(order.id).refund_status, 'success');
    refundState = 'SUCCESS';
    ok('a stale nonterminal refund response cannot downgrade a provider-confirmed refund');
    const refundWebhookBody = JSON.stringify({
      type: 'REFUND_STATUS_WEBHOOK',
      data: { refund: { order_id: order.id, refund_id: db.prepare('SELECT refund_id FROM orders WHERE id=?').get(order.id).refund_id } },
    });
    signed = sign(refundWebhookBody);
    const refundWebhook = await request('/webhooks/cashfree', { method: 'POST', body: refundWebhookBody, headers: { 'x-webhook-signature': signed.signature, 'x-webhook-timestamp': signed.timestamp } });
    assert.equal(refundWebhook.status, 200); ok('official nested refund webhook order ID resolves to the local order');

    failCheckoutAfterProviderCreate = true;
    const uncertain = await post('/api/orders', { name: 'Anaya', phone: '9222222222', address: '5 Lake Road, Pune 411001', items: [{ id: products[2].id, qty: 1 }] }, { 'Idempotency-Key': 'uncertain-checkout-01' });
    assert.equal(uncertain.status, 201); assert.equal(uncertain.json.checkout, null);
    const uncertainProviderId = checkoutProviderOrderIds.at(-1);
    assert.equal(db.prepare('SELECT status FROM checkout_attempts WHERE order_id=?').get(uncertain.json.id).status, 'CREATING');
    const recoveredCheckout = await post(`/api/orders/${uncertain.json.id}/checkout`, { p: '2222' });
    assert.equal(recoveredCheckout.status, 200);
    assert.equal(checkoutProviderOrderIds.at(-1), uncertainProviderId);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM checkout_attempts WHERE order_id=?').get(uncertain.json.id).c, 1);
    ok('uncertain Cashfree create response retries the same provider order ID rather than risking a second checkout');

    const second = await post('/api/orders', { name: 'Meera', phone: '9111111111', address: '21 Garden Lane, Delhi 110001', items: [{ id: products[1].id, qty: 1 }] }, { 'Idempotency-Key': 'second-order-key-01' });
    assert.equal(second.status, 201);
    remoteOrderStatus.set(second.json.id, 'EXPIRED');
    const retry = await post(`/api/orders/${second.json.id}/checkout`, { p: '1111' });
    assert.equal(retry.status, 200); assert.equal(retry.json.checkout.paymentSessionId, `session_${second.json.id}-R2`);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM checkout_attempts WHERE order_id=?').get(second.json.id).c, 2); ok('expired checkout gets a new unique Cashfree attempt without duplicating the local order');
    const retryAgain = await post(`/api/orders/${second.json.id}/checkout`, { p: '1111' });
    assert.equal(retryAgain.json.checkout.paymentSessionId, retry.json.checkout.paymentSessionId);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM checkout_attempts WHERE order_id=?').get(second.json.id).c, 2); ok('active checkout retry reuses the same Cashfree session');
    mode = 'SUCCESS'; paymentAmountOverride = second.json.total - 1;
    const mismatchBody = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: `${second.json.id}-R2` }, payment: { cf_payment_id: 'pay-verify', payment_status: 'SUCCESS' } } });
    signed = sign(mismatchBody);
    const mismatchHook = await request('/webhooks/cashfree', { method: 'POST', body: mismatchBody, headers: { 'x-webhook-signature': signed.signature, 'x-webhook-timestamp': signed.timestamp } });
    assert.equal(mismatchHook.status, 200); assert.equal(db.prepare('SELECT payment_status FROM orders WHERE id=?').get(second.json.id).payment_status, 'pending');
    assert.equal(db.prepare('SELECT status FROM payments WHERE cf_payment_id=?').get('pay-verify').status, 'MISMATCH'); ok('Cashfree success with a wrong amount is recorded for review and cannot mark paid');
    paymentAmountOverride = null;
    paymentsByOrder.set(`${second.json.id}-R2`, [{ cf_payment_id: 'pay-verify', order_id: `${second.json.id}-R2`, payment_status: 'SUCCESS', payment_amount: second.json.total, payment_currency: 'INR' }]);
    const verifyPayment = await post(`/api/orders/${second.json.id}/verify-payment`, { p: '1111' });
    assert.equal(verifyPayment.json.paymentStatus, 'paid'); ok('tracking return verifies payment across Cashfree retry attempts server-side');

    const failedAttempt = await post('/api/orders', { name: 'Vikram', phone: '9222222222', address: '7 Palm Street, Hyderabad 500001', items: [{ id: products[2].id, qty: 1 }] }, { 'Idempotency-Key': 'failed-pay-order-01' });
    assert.equal(failedAttempt.status, 201);
    paymentsByOrder.set(failedAttempt.json.id, [{ cf_payment_id: 'pay-failed-1', order_id: failedAttempt.json.id, payment_status: 'FAILED', payment_amount: failedAttempt.json.total, payment_currency: 'INR' }]);
    const failedRefresh = await post(`/api/orders/${failedAttempt.json.id}/verify-payment`, { p: '2222' });
    assert.equal(failedRefresh.json.paymentStatus, 'failed');
    assert.equal(db.prepare("SELECT COUNT(*) c FROM events WHERE order_id=? AND type='payment_failed'").get(failedAttempt.json.id).c, 1);
    assert.equal(db.prepare("SELECT status FROM payments WHERE cf_payment_id='pay-failed-1'").get().status, 'FAILED');
    ok('payment status refresh records a provider-confirmed failed payment so the buyer can retry');
    paymentsByOrder.delete(failedAttempt.json.id);
    assert.equal((await post(`/api/orders/${second.json.id}/dispute`, { p: '1111', reason: 'Not delivered as expected' })).status, 400); ok('dispute cannot be opened before delivery');
    db.prepare("UPDATE orders SET status='buyer_confirmation_pending', payment_status='paid', shipment_status='delivered', protection_status='buyer_confirmation_pending', delivered_at=datetime('now','-10 days') WHERE id=?").run(second.json.id);
    assert.equal((await post(`/api/orders/${second.json.id}/dispute`, { p: '1111', reason: 'The seller marked delivered but no package arrived.' })).status, 400); ok('dispute is refused after configured window closes');
    autoSettle(); assert.equal(db.prepare('SELECT protection_status FROM orders WHERE id=?').get(second.json.id).protection_status, 'settlement_eligible'); ok('no-dispute inactivity policy becomes internal eligibility after window');
    assert.equal((await post(`/api/orders/${second.json.id}/confirm-delivery`, { p: '1111' })).status, 409); ok('buyer confirmation cannot be recorded after the disclosed window ends');
    refundState = 'FAILED';
    const failedRefund = await adminPost(`/api/admin/orders/${second.json.id}/refund`, { note: 'Provider decline test' });
    assert.equal(failedRefund.json.status, 'failed');
    const failedRefundId = db.prepare('SELECT refund_id FROM orders WHERE id=?').get(second.json.id).refund_id;
    refundState = 'PENDING';
    const retriedRefund = await adminPost(`/api/admin/orders/${second.json.id}/refund`, { note: 'Retry after provider failure' });
    assert.equal(retriedRefund.json.status, 'pending');
    assert.notEqual(db.prepare('SELECT refund_id FROM orders WHERE id=?').get(second.json.id).refund_id, failedRefundId);
    ok('a provider-confirmed failed refund can be safely retried with a new audited refund ID');
    const autoRefundBody = JSON.stringify({
      type: 'AUTO_REFUND_STATUS_WEBHOOK',
      data: { auto_refund: { order_id: `${second.json.id}-R2`, cf_refund_id: 'auto-ref-1', cf_payment_id: 'pay-verify', refund_amount: 10, refund_status: 'PENDING' } },
    });
    signed = sign(autoRefundBody);
    const autoRefundHeaders = { 'x-webhook-signature': signed.signature, 'x-webhook-timestamp': signed.timestamp };
    await request('/webhooks/cashfree', { method: 'POST', body: autoRefundBody, headers: autoRefundHeaders });
    await request('/webhooks/cashfree', { method: 'POST', body: autoRefundBody, headers: autoRefundHeaders });
    const autoRefundSuccessBody = JSON.stringify({
      type: 'AUTO_REFUND_STATUS_WEBHOOK',
      data: { auto_refund: { order_id: `${second.json.id}-R2`, cf_refund_id: 'auto-ref-1', cf_payment_id: 'pay-verify', refund_amount: 10, refund_status: 'SUCCESS' } },
    });
    signed = sign(autoRefundSuccessBody);
    const autoRefundSuccessHeaders = { 'x-webhook-signature': signed.signature, 'x-webhook-timestamp': signed.timestamp };
    await request('/webhooks/cashfree', { method: 'POST', body: autoRefundSuccessBody, headers: autoRefundSuccessHeaders });
    await request('/webhooks/cashfree', { method: 'POST', body: autoRefundSuccessBody, headers: autoRefundSuccessHeaders });
    assert.equal(db.prepare("SELECT COUNT(*) c FROM events WHERE order_id=? AND type='cashfree_auto_refund_notice'").get(second.json.id).c, 2);
    assert.equal(db.prepare('SELECT refund_status FROM orders WHERE id=?').get(second.json.id).refund_status, 'pending');
    ok('Cashfree automatic refund notices are audited idempotently without falsely completing the full-order refund');

    assert.equal((await request('/api/config')).json.protectionWindowHours, 48);
    assert.match((await request('/api/config')).json.protectionNotice, /48-hour delivery protection/);
    ok('public config reports the 48-hour seller-backed protection window and truthful non-escrow copy');

    const uncapturedOrderResponse = await post('/api/orders', { name: 'Aarav', phone: '9333333333', address: '9 River Road, Kochi 682001', items: [{ id: products[3].id, qty: 1 }] }, { 'Idempotency-Key': 'uncaptured-order-001' });
    assert.equal(uncapturedOrderResponse.status, 201);
    const uncapturedOrder = db.prepare('SELECT * FROM orders WHERE id=?').get(uncapturedOrderResponse.json.id);
    await applyPaymentStatus(uncapturedOrder, {
      order_id: uncapturedOrder.cf_order_id, payment_status: 'SUCCESS', payment_amount: uncapturedOrder.total,
      payment_currency: 'INR', is_captured: false,
    }, 'uncaptured-pay-01', uncapturedOrder.cf_order_id);
    assert.equal(db.prepare('SELECT payment_status FROM orders WHERE id=?').get(uncapturedOrder.id).payment_status, 'pending');
    assert.equal(db.prepare('SELECT status FROM payments WHERE cf_payment_id=?').get('uncaptured-pay-01').status, 'UNCAPTURED');
    ok('a Cashfree payment reported as not captured cannot mark the order paid');

    // Manual/offline refund path: a manually paid order with no Cashfree credentials.
    const cashfreeAppId = process.env.CASHFREE_APP_ID;
    delete process.env.CASHFREE_APP_ID;
    const manualOrderResponse = await post('/api/orders', { name: 'Kabir', phone: '9444444444', address: '12 Lake View Road, Pune 411001', items: [{ id: products[4].id, qty: 1 }] }, { 'Idempotency-Key': 'manual-order-001' });
    process.env.CASHFREE_APP_ID = cashfreeAppId;
    assert.equal(manualOrderResponse.status, 201);
    assert.equal(manualOrderResponse.json.checkout, null);
    const manualOrderId = manualOrderResponse.json.id;
    assert.equal((await adminPost(`/api/admin/orders/${manualOrderId}/manual-payment`, { reference: 'UPI-2026-TEST-001' })).status, 200);
    assert.equal(db.prepare('SELECT payment_status, shipment_status FROM orders WHERE id=?').get(manualOrderId).payment_status, 'paid');
    assert.equal((await adminPost(`/api/admin/orders/${manualOrderId}/ship`, { tracking: 'Courier M-1' })).status, 200);
    assert.equal((await adminPost(`/api/admin/orders/${manualOrderId}/deliver`, {})).status, 200);
    assert.equal(db.prepare('SELECT settlement_status FROM orders WHERE id=?').get(manualOrderId).settlement_status, 'protection_window');
    assert.equal((await adminPost(`/api/admin/orders/${manualOrderId}/refund/offline`, { reference: 'BANK-REFUND-001' })).json.status, 'manual_success');
    const manualRow = db.prepare('SELECT status, refund_status, refund_manual_reference FROM orders WHERE id=?').get(manualOrderId);
    assert.equal(manualRow.status, 'refunded');
    assert.equal(manualRow.refund_status, 'manual_success');
    assert.equal(manualRow.refund_manual_reference, 'BANK-REFUND-001');
    ok('manually paid orders use an explicitly labelled offline refund with a recorded reference');

    assert.equal((await post('/api/admin/products', { name: 'XSS <img>', price: 1200, image: 'javascript:alert(1)' }, { Cookie: cookie, Origin: origin, 'X-Requested-With': 'XMLHttpRequest' })).status, 400); ok('product editor rejects unsafe image URLs');
    const added = await adminPost('/api/admin/products', { name: 'Test saree', fabric: 'Cotton silk', price: 2500, image: '/img/placeholder-1.svg' });
    assert.equal(added.status, 201); ok('admin can add validated catalogue product');
    assert.equal((await adminPost(`/api/admin/products/${added.json.id}/stock`, { in_stock: false })).status, 200);
    assert.equal((await post('/api/orders', { ...validInput, items: [{ id: added.json.id, qty: 1 }] }, { 'Idempotency-Key': 'newly-sold-out-01' })).status, 400); ok('admin stock switch is enforced by order validation');
    assert.equal((await adminPost('/api/admin/logout', {})).status, 200);
    assert.equal((await adminGet('/api/admin/orders')).status, 401); ok('logout invalidates the admin session');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); ok('SQLite integrity check is clean');

    const legacyPath = path.join(os.tmpdir(), `saree-legacy-${process.pid}-${Date.now()}.db`);
    const legacy = new (require('better-sqlite3'))(legacyPath);
    legacy.exec(`CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,fabric TEXT,price INTEGER NOT NULL,image TEXT NOT NULL,in_stock INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE orders (id TEXT PRIMARY KEY,customer_name TEXT NOT NULL,phone TEXT NOT NULL,address TEXT NOT NULL,items TEXT NOT NULL,total INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'placed',payment_link TEXT,cf_link_id TEXT,tracking TEXT,delivered_at TEXT,created_at TEXT NOT NULL DEFAULT (datetime('now')),updated_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT,order_id TEXT NOT NULL,type TEXT NOT NULL,note TEXT,created_at TEXT NOT NULL DEFAULT (datetime('now')));
      INSERT INTO products (name,price,image) VALUES ('Legacy product',100,'/img/placeholder-1.svg');
      INSERT INTO orders (id,customer_name,phone,address,items,total,status,delivered_at) VALUES ('SR-LEGACY-SETTLED','Test Buyer','9876543210','Test address 123','[]',100,'settled',datetime('now','-10 days'));
      INSERT INTO orders (id,customer_name,phone,address,items,total,status) VALUES ('SR-LEGACY-REFUND','Test Buyer','9876543210','Test address 123','[]',100,'refunded');`);
    legacy.close();
    const migration = spawnSync(process.execPath, ['-e', "const {db}=require('./db'); console.log(JSON.stringify(db.prepare('SELECT id,status,protection_status,refund_status FROM orders ORDER BY id').all())); db.close();"], {
      cwd: __dirname, encoding: 'utf8', env: { ...process.env, DATABASE_PATH: legacyPath },
    });
    assert.equal(migration.status, 0, migration.stderr);
    const migrated = JSON.parse(migration.stdout.trim());
    assert.equal(migrated.find((row) => row.id === 'SR-LEGACY-SETTLED').status, 'settlement_eligible');
    assert.equal(migrated.find((row) => row.id === 'SR-LEGACY-SETTLED').protection_status, 'settlement_eligible');
    assert.equal(migrated.find((row) => row.id === 'SR-LEGACY-REFUND').status, 'refund_pending');
    assert.equal(migrated.find((row) => row.id === 'SR-LEGACY-REFUND').refund_status, 'unverified_legacy'); ok('additive migration preserves old rows and reclassifies unverified settlement/refund claims');
    fs.rmSync(legacyPath, { force: true });
    for (const suffix of ['-wal','-shm']) fs.rmSync(legacyPath + suffix, { force: true });
    console.log(`\nAll ${n} integration checks passed.`);
  } finally {
    server.close();
    db.close();
    fs.rmSync(testDir, { recursive: true, force: true });
  }
})().catch((error) => { console.error('\n✗ FAILED:', error.message); console.error(error.stack); process.exitCode = 1; });
