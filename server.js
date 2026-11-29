require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const path = require('path');
const { db, logEvent, createStartupBackup } = require('./db');
const cashfree = require('./cashfree');
const { verifyPassword } = require('./password');

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.set('X-Frame-Options', 'DENY');
  next();
});
const digits = (s) => String(s || '').replace(/\D/g, '');
const phone10 = (s) => {
  const d = digits(s);
  return d.length === 12 && d.startsWith('91') ? d.slice(2) : d;
};
const whatsapp = () => digits(db.prepare("SELECT value FROM app_settings WHERE key = 'seller_whatsapp_number'").get()?.value || process.env.SELLER_WHATSAPP_NUMBER || process.env.WHATSAPP_NUMBER || '');
const storeName = () => String(process.env.STORE_NAME || 'Saree Store').slice(0, 80);
const publicUrl = () => String(process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
const protectionHours = () => {
  const n = Number(process.env.PROTECTION_WINDOW_HOURS || 48);
  return Number.isInteger(n) && n >= 1 && n <= 720 ? n : 48;
};
const newOrderId = () => `SR-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
const getOrder = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
const money = (n) => Number(n).toLocaleString('en-IN');
const setOrder = (id, fields) => {
  const allowed = new Set(['status', 'payment_status', 'shipment_status', 'protection_status', 'settlement_status', 'settlement_reference', 'settlement_utr', 'settlement_manual_reference', 'manual_payment_reference', 'refund_manual_reference', 'payment_link', 'cf_link_id', 'cf_order_id', 'payment_session_id', 'tracking', 'delivered_at', 'buyer_confirmed_at', 'dispute_reason', 'refund_id', 'refund_reference', 'refund_status']);
  const entries = Object.entries(fields);
  if (!entries.length || entries.some(([key]) => !allowed.has(key))) throw new Error('Invalid order update.');
  db.prepare(`UPDATE orders SET ${entries.map(([key]) => `${key} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...entries.map(([, value]) => value), id);
};
const recordTransition = (id, fields, type, note, auditAction) => db.transaction(() => {
  setOrder(id, fields);
  logEvent(id, type, note);
  if (auditAction) db.prepare('INSERT INTO admin_audit (action, target_id) VALUES (?, ?)').run(auditAction, id);
})();
const recordConditionalTransition = (id, fields, type, note, where, params = [], auditAction) => db.transaction(() => {
  const allowed = new Set(['status', 'payment_status', 'shipment_status', 'protection_status', 'settlement_status', 'settlement_reference', 'settlement_utr', 'settlement_manual_reference', 'manual_payment_reference', 'refund_manual_reference', 'payment_link', 'cf_link_id', 'cf_order_id', 'payment_session_id', 'tracking', 'delivered_at', 'buyer_confirmed_at', 'dispute_reason', 'refund_id', 'refund_reference', 'refund_status']);
  const entries = Object.entries(fields);
  if (!entries.length || entries.some(([key]) => !allowed.has(key))) throw new Error('Invalid order update.');
  const result = db.prepare(`UPDATE orders SET ${entries.map(([key]) => `${key} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ? AND ${where}`)
    .run(...entries.map(([, value]) => value), id, ...params);
  if (!result.changes) return false;
  logEvent(id, type, note);
  if (auditAction) db.prepare('INSERT INTO admin_audit (action, target_id) VALUES (?, ?)').run(auditAction, id);
  return true;
})();
const normalizedDate = (value) => value ? new Date(`${String(value).replace(' ', 'T')}Z`) : null;
const windowEnds = (order) => {
  const delivered = normalizedDate(order.delivered_at);
  return delivered ? new Date(delivered.getTime() + protectionHours() * 3600000) : null;
};
const buyerMatches = (order, value) => Boolean(order && /^\d{4}$/.test(String(value || '')) && order.phone.slice(-4) === String(value));
function buyerOrder(req, res, proof) {
  if (!rateLimit(`buyer-proof:${req.params.id}`, 12, 15 * 60 * 1000)) {
    res.status(429).json({ error: 'Too many verification attempts for this order. Wait 15 minutes and try again.' });
    return null;
  }
  const order = getOrder(req.params.id);
  if (!buyerMatches(order, proof)) {
    res.status(404).json({ error: 'Order not found.' });
    return null;
  }
  return order;
}
const makeWaMessage = (order, items) => [
  `Hello ${storeName()}, I have placed an order and would like to confirm availability / coordinate payment.`,
  `Order ID: ${order.id}`,
  '',
  ...items.map((item) => `• ${item.name} × ${item.qty} — ₹${money(item.price * item.qty)}`),
  '',
  `Total: ₹${money(order.total)}`,
  `Payment state: ${String(order.payment_status || 'pending').toUpperCase()} (unpaid until verified by the seller/provider)`,
  `Customer reference: ${order.customer_name}`,
].join('\n');

// Small in-memory limits are intentionally simple; use a proxy/platform rate limit for internet-facing production.
const buckets = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const existing = buckets.get(key);
  if (!existing || existing.until <= now) { buckets.set(key, { count: 1, until: now + windowMs }); return true; }
  if (existing.count >= max) return false;
  existing.count += 1;
  return true;
}

// Cashfree requires the unmodified raw body for HMAC verification.
app.post(['/webhooks/cashfree', '/api/webhooks/cashfree'], express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  const raw = req.body.toString('utf8');
  if (!cashfree.verifyWebhook(raw, req.get('x-webhook-signature'), req.get('x-webhook-timestamp'))) return res.status(401).send('Invalid signature');
  let payload;
  try { payload = JSON.parse(raw); } catch { return res.status(400).send('Invalid JSON'); }
  const data = payload.data || {};
  // PG refund webhooks carry their order ID inside data.refund (not data.order).
  const providerOrderId = data.order?.order_id || data.refund?.order_id || data.auto_refund?.order_id || data.order_id || payload.order_id;
  // Order ID and event type only — never customer or payment credentials.
  console.log(`[cashfree-webhook] accepted: ${String(payload.type || payload.event || 'unknown').slice(0, 60)} for ${String(providerOrderId || 'unknown-order').slice(0, 60)}`);
  const attempt = providerOrderId && db.prepare('SELECT order_id FROM checkout_attempts WHERE cf_order_id = ?').get(String(providerOrderId));
  const order = attempt ? getOrder(attempt.order_id) : (providerOrderId && getOrder(providerOrderId));
  if (!order) return res.status(200).send('Ignored unknown order');
  try {
    const paymentId = data.payment?.cf_payment_id || data.cf_payment_id;
    const eventType = String(payload.type || payload.event || '').toUpperCase();
    if (eventType === 'AUTO_REFUND_STATUS_WEBHOOK' && data.auto_refund) {
      const refund = data.auto_refund;
      const providerReference = String(refund.cf_refund_id || refund.refund_id || crypto.createHash('sha256').update(raw).digest('hex')).slice(0, 120);
      const refundStatus = String(refund.refund_status || 'unknown').toUpperCase().slice(0, 30);
      const eventKey = `cashfree-auto-refund:${providerReference}:${refundStatus}`;
      db.transaction(() => {
        const inserted = db.prepare('INSERT OR IGNORE INTO provider_events (event_key, order_id, event_type) VALUES (?, ?, ?)')
          .run(eventKey, order.id, eventType);
        if (inserted.changes) {
          logEvent(order.id, 'cashfree_auto_refund_notice',
            `Cashfree reported an automatic refund (${providerReference}), status ${refundStatus}, amount ${Number(refund.refund_amount) || 0} INR. Review the provider dashboard; this notice does not change the order refund status.`);
        }
      })();
      return res.status(200).send('ok');
    }
    if (eventType.includes('REFUND') && order.refund_id) {
      const refund = await cashfree.fetchRefund(refundProviderOrderId(order), order.refund_id);
      await applyRefundStatus(order, refund);
      return res.status(200).send('ok');
    }
    if (!paymentId) {
      logEvent(order.id, 'payment_webhook_ignored', 'Signed webhook did not contain a payment ID.');
      return res.status(200).send('ignored');
    }
    const payment = await cashfree.fetchPayment(String(providerOrderId), String(paymentId));
    await applyPaymentStatus(order, payment, String(paymentId), String(providerOrderId));
    return res.status(200).send('ok');
  } catch (error) {
    logEvent(order.id, 'provider_verification_error', `Cashfree status could not be verified (${error.status || 'network'}).`);
    return res.status(500).send('Verification unavailable; retry webhook');
  }
});

app.use(express.json({ limit: '100kb', strict: true }));

app.get('/api/config', (_req, res) => res.json({
  storeName: storeName(), whatsapp: whatsapp(), protectionWindowHours: protectionHours(),
  cashfreeReady: cashfree.configured(), cashfreeMode: cashfree.checkoutMode(),
  publicUrl: publicUrl(),
  protectionNotice: `Cashfree collects payment and settles to the merchant under the merchant account’s normal terms. The seller provides a ${protectionHours()}-hour delivery protection policy; this is not escrow and does not pause Cashfree settlement.`,
}));

app.get('/api/products', (_req, res) => {
  res.json(db.prepare('SELECT id, name, fabric, price, image, in_stock FROM products ORDER BY id DESC').all());
});

function safeImage(value) {
  const image = String(value || '').trim();
  return (/^\/img\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(image) && !image.includes('..')) || /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]+(?:\?[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*)?$/.test(image);
}

function orderInput(body) {
  const name = String(body.name || '').trim();
  const phone = phone10(body.phone);
  const address = String(body.address || '').trim();
  if (name.length < 2 || name.length > 100 || !/^[\p{L}\p{M} .'-]+$/u.test(name)) throw Object.assign(new Error('Enter a valid name (2–100 characters).'), { status: 400 });
  if (!/^\d{10}$/.test(phone) || !/^[6-9]/.test(phone)) throw Object.assign(new Error('Enter a valid 10-digit Indian mobile number.'), { status: 400 });
  if (address.length < 8 || address.length > 500) throw Object.assign(new Error('Enter a delivery address (8–500 characters).'), { status: 400 });
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 30) throw Object.assign(new Error('Your cart is empty or contains too many lines.'), { status: 400 });
  const quantities = new Map();
  for (const line of body.items) {
    const id = Number(line?.id), qty = Number(line?.qty);
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(qty) || qty < 1 || qty > 10) throw Object.assign(new Error('Each quantity must be a whole number from 1 to 10.'), { status: 400 });
    quantities.set(id, (quantities.get(id) || 0) + qty);
    if (quantities.get(id) > 10) throw Object.assign(new Error('Maximum quantity per product is 10.'), { status: 400 });
  }
  const items = [];
  for (const [id, qty] of quantities) {
    const product = db.prepare('SELECT id, name, price, in_stock FROM products WHERE id = ?').get(id);
    if (!product) throw Object.assign(new Error('One of the selected sarees is unavailable.'), { status: 400 });
    items.push({ id: product.id, name: product.name, price: product.price, qty });
  }
  return { name, phone, address, items, total: items.reduce((sum, item) => sum + item.price * item.qty, 0) };
}

function checkoutUrl(order) {
  if (!order.payment_session_id) return null;
  return { paymentSessionId: order.payment_session_id, mode: cashfree.checkoutMode() };
}

async function ensureCheckout(orderId) {
  let order = getOrder(orderId);
  if (!order) throw Object.assign(new Error('Order not found.'), { status: 404 });
  if (order.payment_status === 'paid' || order.status === 'refunded') throw Object.assign(new Error('This order is no longer awaiting payment.'), { status: 409 });
  if (order.payment_status === 'authorized') throw Object.assign(new Error('This order has a Cashfree authorisation awaiting capture or void. Contact the seller.'), { status: 409 });
  if (order.status === 'cancelled') throw Object.assign(new Error('This order was cancelled and cannot be paid.'), { status: 409 });
  if (!cashfree.configured()) throw Object.assign(new Error('Cashfree Sandbox keys are not configured. The order is saved; ask the seller to configure checkout.'), { status: 503 });
  if (order.payment_session_id && order.cf_order_id) {
    const remote = await cashfree.getOrder(order.cf_order_id);
    const remoteStatus = String(remote.order_status || '').toUpperCase();
    if (remoteStatus === 'ACTIVE') {
      if (order.payment_status === 'failed' || order.payment_status === 'expired') {
        setOrder(order.id, { payment_status: 'pending' });
        logEvent(order.id, 'payment_retry_started', 'Buyer reopened an active Cashfree checkout session.');
        order = getOrder(order.id);
      }
      return checkoutUrl(order);
    }
    if (remoteStatus === 'PAID') {
      const attempts = await cashfree.fetchPayments(order.cf_order_id);
      for (const payment of Array.isArray(attempts) ? attempts : []) {
        if (payment.cf_payment_id && String(payment.payment_status).toUpperCase() === 'SUCCESS') await applyPaymentStatus(order, payment, payment.cf_payment_id, order.cf_order_id);
      }
      if (getOrder(orderId).payment_status === 'paid') throw Object.assign(new Error('Payment is already confirmed for this order.'), { status: 409 });
      throw Object.assign(new Error('Cashfree reports this payment order as paid but did not return a verifiable payment. Contact the seller.'), { status: 409 });
    }
    if (!['EXPIRED', 'CANCELLED', 'TERMINATED'].includes(remoteStatus)) throw Object.assign(new Error('Cashfree checkout status could not be safely retried. Refresh the order status or contact the seller.'), { status: 503 });
    db.prepare('UPDATE checkout_attempts SET status = ? WHERE cf_order_id = ?').run(remoteStatus, order.cf_order_id);
    if (order.payment_status !== 'paid') setOrder(order.id, { payment_status: 'expired' });
    order = getOrder(orderId);
  } else if (order.payment_session_id) return checkoutUrl(order);
  const creating = db.prepare("SELECT cf_order_id FROM checkout_attempts WHERE order_id = ? AND status = 'CREATING' ORDER BY created_at DESC LIMIT 1").get(orderId);
  if (creating) {
    const recovered = await cashfree.createPaymentSession(order, creating.cf_order_id);
    db.transaction(() => {
      db.prepare("UPDATE checkout_attempts SET payment_session_id = ?, status = 'ACTIVE' WHERE cf_order_id = ? AND status = 'CREATING'")
        .run(recovered.paymentSessionId, creating.cf_order_id);
      const latest = getOrder(orderId);
      if (latest.status !== 'cancelled' && latest.payment_status !== 'paid') setOrder(orderId, { cf_order_id: creating.cf_order_id, payment_session_id: recovered.paymentSessionId, payment_status: 'pending' });
    })();
    return checkoutUrl(getOrder(orderId));
  }
  const attemptNo = db.prepare('SELECT COUNT(*) c FROM checkout_attempts WHERE order_id = ?').get(orderId).c + 1;
  if (attemptNo > 5) throw Object.assign(new Error('This order has reached the checkout retry limit. Contact the seller.'), { status: 429 });
  const providerOrderId = attemptNo === 1 ? order.id : `${order.id}-R${attemptNo}`;
  let reserved;
  try {
    reserved = db.transaction(() => {
      const latest = getOrder(orderId);
      if (latest.payment_status === 'paid' || latest.status === 'cancelled') return false;
      db.prepare("INSERT INTO checkout_attempts (cf_order_id, order_id, payment_session_id, status) VALUES (?, ?, NULL, 'CREATING')")
        .run(providerOrderId, orderId);
      return true;
    })();
  } catch (error) {
    if (String(error.code || '').includes('CONSTRAINT')) throw Object.assign(new Error('A checkout session is already being created. Wait briefly and retry.'), { status: 409 });
    throw error;
  }
  if (!reserved) throw Object.assign(new Error('This order is no longer awaiting payment.'), { status: 409 });
  let session;
  try { session = await cashfree.createPaymentSession(order, providerOrderId); }
  catch (error) {
    // The provider may have created the order before a timeout/reset. Keep this
    // attempt reserved so a retry repeats the same provider order ID and can
    // recover the existing session from Cashfree's conflict response.
    logEvent(orderId, 'checkout_session_uncertain', 'Cashfree session creation did not return a confirmed response; retry will reuse the same provider order ID.');
    throw error;
  }
  const saved = db.transaction(() => {
    const latest = getOrder(orderId);
    if (latest.payment_status === 'paid' || latest.status === 'cancelled') {
      db.prepare("UPDATE checkout_attempts SET status = 'ORPHANED' WHERE cf_order_id = ?").run(providerOrderId);
      logEvent(orderId, 'checkout_session_orphaned', 'Checkout session was created after the order stopped accepting payment; seller review required.');
      return false;
    }
    db.prepare("UPDATE checkout_attempts SET payment_session_id = ?, status = 'ACTIVE' WHERE cf_order_id = ?")
      .run(session.paymentSessionId, session.cfOrderId || providerOrderId);
    setOrder(orderId, { cf_order_id: session.cfOrderId || providerOrderId, payment_session_id: session.paymentSessionId, payment_status: 'pending' });
    logEvent(orderId, 'checkout_session_created', 'Cashfree hosted checkout session created.');
    return true;
  })();
  if (!saved) throw Object.assign(new Error('This order has already changed state. Contact the seller before making another payment.'), { status: 409 });
  return checkoutUrl(getOrder(orderId));
}

app.post('/api/orders', async (req, res, next) => {
  try {
    if (!rateLimit(`order:${req.ip}`, 20, 10 * 60 * 1000)) return res.status(429).json({ error: 'Too many order attempts. Please try again later.' });
    const key = String(req.get('Idempotency-Key') || '');
    if (key.length < 8 || key.length > 100 || !/^[A-Za-z0-9._:-]+$/.test(key)) return res.status(400).json({ error: 'A valid Idempotency-Key is required. Please retry checkout.' });
    const input = orderInput(req.body || {});
    const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const requestHash = hash({
      name: input.name, phone: input.phone, address: input.address,
      items: input.items.map(({ id, qty }) => ({ id, qty })),
    });
    // Accept existing idempotency records written by the earlier MVP format.
    const legacyRequestHash = hash(input);
    let order = db.prepare('SELECT * FROM orders WHERE idempotency_key = ?').get(key);
    if (order) {
      if (order.request_hash !== requestHash && order.request_hash !== legacyRequestHash) return res.status(409).json({ error: 'This request key was already used for a different order.' });
    } else {
      const id = newOrderId();
      const insert = db.transaction(() => {
        // Re-read stock and catalogue values in the same SQLite transaction as
        // the order insert so a concurrent stock change cannot sell an item
        // that was already marked unavailable.
        const items = input.items.map(({ id: productId, qty }) => {
          const product = db.prepare('SELECT id, name, price, in_stock FROM products WHERE id = ?').get(productId);
          if (!product || product.in_stock !== 1) throw Object.assign(new Error('One of the selected sarees is unavailable.'), { status: 400 });
          return { id: product.id, name: product.name, price: product.price, qty };
        });
        const total = items.reduce((sum, item) => sum + item.price * item.qty, 0);
        const result = db.prepare(`INSERT INTO orders (id, customer_name, phone, address, items, total, idempotency_key, request_hash)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.name, input.phone, input.address, JSON.stringify(items), total, key, requestHash);
        if (!result.changes) throw new Error('Order could not be saved.');
        logEvent(id, 'order_created', 'Order created with server-calculated catalogue prices.');
      });
      try { insert(); } catch (error) {
        if (!String(error.code || '').includes('CONSTRAINT')) throw error;
      }
      order = db.prepare('SELECT * FROM orders WHERE idempotency_key = ?').get(key);
      if (!order) throw new Error('Order could not be saved.');
      if (order.request_hash !== requestHash && order.request_hash !== legacyRequestHash) return res.status(409).json({ error: 'This request key was already used for a different order.' });
    }
    let checkout = checkoutUrl(order), checkoutError = null;
    if (!checkout && cashfree.configured()) {
      try { checkout = await ensureCheckout(order.id); }
      catch (error) { checkoutError = 'Order saved, but secure checkout could not be started. Use the retry button on your tracking page or contact the seller.'; }
    }
    const trackUrl = `${publicUrl()}/order.html?id=${encodeURIComponent(order.id)}`;
    const whatsappText = `${makeWaMessage(order, JSON.parse(order.items))}\n\nTrack this order: ${trackUrl}`;
    res.status(201).json({
      id: order.id, total: order.total, items: JSON.parse(order.items), whatsapp: whatsapp(),
      whatsappText,
      whatsappUrl: whatsapp() ? `https://wa.me/${whatsapp()}?text=${encodeURIComponent(whatsappText)}` : null,
      trackingUrl: `${trackUrl}&p=${order.phone.slice(-4)}`,
      checkout, checkoutError, status: order.status, paymentStatus: order.payment_status,
    });
  } catch (error) { next(error); }
});

function publicView(order) {
  const ends = windowEnds(order);
  return {
    id: order.id, status: order.status, paymentStatus: order.payment_status,
    shipmentStatus: order.shipment_status, protectionStatus: order.protection_status,
    settlementStatus: order.settlement_status,
    protectionNotice: `Cashfree collects payment and settles to the merchant under the merchant account’s normal terms. The seller provides a ${protectionHours()}-hour delivery protection policy; this is not escrow and does not pause Cashfree settlement.`,
    items: JSON.parse(order.items), total: order.total,
    hasCheckout: Boolean(order.payment_session_id && order.payment_status !== 'paid'),
    tracking: order.tracking, disputeWindowEnds: ends?.toISOString() || null,
    protectionWindowHours: protectionHours(), buyerConfirmed: Boolean(order.buyer_confirmed_at),
    refundStatus: order.refund_status, storeWhatsapp: whatsapp(),
  };
}

app.get('/api/orders/:id', (req, res) => {
  const order = buyerOrder(req, res, req.query.p);
  if (!order) return;
  res.json(publicView(order));
});

app.post('/api/orders/:id/checkout', async (req, res, next) => {
  try {
    const order = buyerOrder(req, res, (req.body || {}).p);
    if (!order) return;
    const checkout = await ensureCheckout(order.id);
    res.json({ checkout });
  } catch (error) { next(error); }
});

async function applyPaymentStatus(order, payment, paymentId, providerOrderId = order.id) {
  const status = String(payment.payment_status || '').toUpperCase();
  const amount = Number(payment.payment_amount ?? payment.order_amount);
  const currency = String(payment.payment_currency || payment.order_currency || 'INR');
  const actualOrderId = String(payment.order_id || providerOrderId);
  const amountMatches = actualOrderId === providerOrderId && amount === order.total && currency === 'INR';
  const uncaptured = status === 'SUCCESS' && payment.is_captured === false;
  const recordedStatus = status === 'SUCCESS' && !amountMatches ? 'MISMATCH' : (uncaptured ? 'UNCAPTURED' : (status || 'UNKNOWN'));
  db.transaction(() => {
    const prior = db.prepare('SELECT status FROM payments WHERE cf_payment_id = ?').get(String(paymentId));
    if (prior && (prior.status === recordedStatus || prior.status === 'SUCCESS' || !status)) return;
    if (prior) {
      db.prepare('UPDATE payments SET provider_order_id = ?, status = ?, amount = ?, currency = ? WHERE cf_payment_id = ?')
        .run(providerOrderId, recordedStatus, Number.isFinite(amount) ? amount : null, currency, String(paymentId));
    } else {
      db.prepare('INSERT INTO payments (order_id, cf_payment_id, provider_order_id, status, amount, currency) VALUES (?, ?, ?, ?, ?, ?)')
        .run(order.id, String(paymentId), providerOrderId, recordedStatus, Number.isFinite(amount) ? amount : null, currency);
    }
    logEvent(order.id, `payment_${status.toLowerCase() || 'unknown'}`, `Cashfree payment reference ${String(paymentId).slice(0, 40)}.`);
    const current = getOrder(order.id);
    if (status !== 'SUCCESS') {
      db.prepare('UPDATE checkout_attempts SET status = ? WHERE cf_order_id = ?').run(status || 'UNKNOWN', providerOrderId);
      if (['FAILED', 'USER_DROPPED', 'CANCELLED', 'VOID'].includes(status) && current.payment_status !== 'paid') setOrder(order.id, { payment_status: 'failed' });
      return;
    }
    if (!amountMatches) {
      logEvent(order.id, 'payment_mismatch', 'Cashfree success did not match the expected order, amount, or currency; held for review.');
      return;
    }
    if (uncaptured) {
      logEvent(order.id, 'payment_not_captured', 'Cashfree returned an uncaptured payment; it was not marked paid. Verify the payment status in Cashfree.');
      return;
    }
    if (current.payment_status === 'paid') {
      db.prepare('UPDATE checkout_attempts SET status = ? WHERE cf_order_id = ?').run('PAID', providerOrderId);
      logEvent(order.id, 'additional_success_payment_review', 'A second successful payment was detected; investigate for a duplicate charge.');
      return;
    }
    db.prepare('UPDATE checkout_attempts SET status = ? WHERE cf_order_id = ?').run('PAID', providerOrderId);
    setOrder(order.id, { payment_status: 'paid', status: 'processing', shipment_status: 'processing' });
    logEvent(order.id, 'payment_verified', 'Cashfree API confirmed successful payment and exact amount.');
  })();
}

app.post('/api/orders/:id/verify-payment', async (req, res, next) => {
  try {
    const order = buyerOrder(req, res, (req.body || {}).p);
    if (!order) return;
    if (order.payment_status !== 'paid') {
      if (!order.cf_order_id) return res.json({ status: order.status, paymentStatus: order.payment_status });
      const attempts = db.prepare('SELECT cf_order_id FROM checkout_attempts WHERE order_id = ? ORDER BY created_at').all(order.id);
      const providerOrders = attempts.length ? attempts.map((attempt) => attempt.cf_order_id) : [order.cf_order_id].filter(Boolean);
      for (const providerOrderId of providerOrders) {
        const payments = await cashfree.fetchPayments(providerOrderId);
        for (const payment of Array.isArray(payments) ? payments : []) {
          // Record provider-confirmed successes and terminal failures so a status
          // refresh reflects a failed attempt; non-terminal states are ignored.
          const providerStatus = String(payment.payment_status || '').toUpperCase();
          const terminalFailure = ['FAILED', 'USER_DROPPED', 'CANCELLED', 'VOID'].includes(providerStatus);
          if (payment.cf_payment_id && (providerStatus === 'SUCCESS' || terminalFailure)) await applyPaymentStatus(order, payment, payment.cf_payment_id, providerOrderId);
        }
      }
    }
    const updated = getOrder(order.id);
    res.json({ status: updated.status, paymentStatus: updated.payment_status, shipmentStatus: updated.shipment_status });
  } catch (error) { next(error); }
});

app.post('/api/orders/:id/confirm-delivery', (req, res) => {
  const order = buyerOrder(req, res, (req.body || {}).p);
  if (!order) return;
  if (!['buyer_confirmation_pending', 'settlement_eligible'].includes(order.protection_status)) return res.status(409).json({ error: 'This order is not awaiting buyer delivery confirmation.' });
  const ends = windowEnds(order);
  if (!ends || ends.getTime() <= Date.now()) return res.status(409).json({ error: 'The buyer confirmation and issue window has ended.' });
  if (!order.buyer_confirmed_at) {
    const saved = recordConditionalTransition(order.id, { buyer_confirmed_at: new Date().toISOString() }, 'buyer_confirmed_delivery', 'Buyer explicitly confirmed receipt. The protection window remains open.',
      "shipment_status = 'delivered' AND protection_status IN ('buyer_confirmation_pending','settlement_eligible') AND buyer_confirmed_at IS NULL");
    if (!saved && !getOrder(order.id).buyer_confirmed_at) return res.status(409).json({ error: 'Order state changed. Refresh and try again.' });
  }
  res.json({ ok: true, status: getOrder(order.id).status });
});

app.post('/api/orders/:id/dispute', (req, res) => {
  const order = buyerOrder(req, res, (req.body || {}).p);
  if (!order) return;
  const ends = windowEnds(order);
  const reason = String((req.body || {}).reason || '').trim().slice(0, 1000);
  if (order.shipment_status !== 'delivered' || !ends || ends.getTime() < Date.now() || !['buyer_confirmation_pending', 'settlement_eligible'].includes(order.protection_status)) {
    return res.status(400).json({ error: 'The protection window is not open for this order.' });
  }
  if (reason.length < 5) return res.status(400).json({ error: 'Please describe the issue (at least 5 characters).' });
  const opened = recordConditionalTransition(order.id, { status: 'dispute_open', protection_status: 'dispute_open', settlement_status: 'dispute_hold', dispute_reason: reason }, 'dispute_opened', reason,
    "shipment_status = 'delivered' AND protection_status IN ('buyer_confirmation_pending','settlement_eligible') AND delivered_at = ? AND julianday(?) > julianday('now')",
    [order.delivered_at, ends.toISOString()]);
  if (!opened) return res.status(409).json({ error: 'The issue window ended or this order changed. Refresh the tracking page.' });
  res.json({ ok: true });
});

// ---------- Admin authentication: scrypt password hash + short-lived HttpOnly session ----------
const sessions = new Map();
const SESSION_MS = 8 * 60 * 60 * 1000;
const cookieName = 'saree_admin';
function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((pair) => pair.trim().split(/=(.*)/s).slice(0, 2)).filter(([key, value]) => key && value));
}
function adminSession(req) {
  const token = parseCookies(req.get('cookie'))[cookieName];
  const entry = token && sessions.get(token);
  if (!entry || entry.expires <= Date.now()) { if (token) sessions.delete(token); return null; }
  entry.expires = Date.now() + SESSION_MS;
  return token;
}
const adminAuth = (req, res, next) => adminSession(req) ? next() : res.status(401).json({ error: 'Please sign in to the admin dashboard.' });
app.post('/api/admin/login', async (req, res) => {
  if (!rateLimit(`admin-login:${req.ip}`, 8, 15 * 60 * 1000)) return res.status(429).json({ error: 'Too many sign-in attempts. Try again later.' });
  const hash = process.env.ADMIN_PASSWORD_HASH || '';
  if (!hash || !await verifyPassword(String((req.body || {}).password || ''), hash)) return res.status(401).json({ error: 'Incorrect password or admin password hash is not configured.' });
  for (const [session, entry] of sessions) if (entry.expires <= Date.now()) sessions.delete(session);
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { expires: Date.now() + SESSION_MS });
  res.set('Cache-Control', 'no-store');
  res.cookie(cookieName, token, { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', path: '/', maxAge: SESSION_MS });
  res.json({ ok: true });
});
app.post('/api/admin/logout', adminAuth, (req, res) => {
  const token = adminSession(req);
  if (token) sessions.delete(token);
  res.clearCookie(cookieName, { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', path: '/' });
  res.json({ ok: true });
});
app.get('/api/admin/session', adminAuth, (_req, res) => res.json({ ok: true }));
app.use('/api/admin', (req, res, next) => {
  if (!adminSession(req)) return res.status(401).json({ error: 'Please sign in to the admin dashboard.' });
  res.set('Cache-Control', 'no-store');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const origin = req.get('origin');
    let originHost = '';
    try { originHost = new URL(origin).host; } catch {}
    if (!origin || originHost !== req.get('host') || (process.env.NODE_ENV === 'production' && new URL(origin).protocol !== 'https:') || req.get('x-requested-with') !== 'XMLHttpRequest') return res.status(403).json({ error: 'Request origin could not be verified.' });
  }
  next();
});

const adminAudit = (action, targetId) => db.prepare('INSERT INTO admin_audit (action, target_id) VALUES (?, ?)').run(action, targetId || null);
app.get('/api/admin/settings', (_req, res) => res.json({
  whatsapp: whatsapp(), protectionWindowHours: protectionHours(), cashfreeReady: cashfree.configured(),
}));
app.post('/api/admin/settings/whatsapp', (req, res) => {
  const number = digits((req.body || {}).whatsapp);
  if (number.length < 10 || number.length > 15) return res.status(400).json({ error: 'Enter a WhatsApp number with country code (10–15 digits).' });
  db.prepare("INSERT INTO app_settings (key,value) VALUES ('seller_whatsapp_number',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')").run(number);
  adminAudit('set_seller_whatsapp', null);
  res.json({ ok: true, whatsapp: number });
});
app.get('/api/admin/orders', (_req, res) => {
  const orders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 200').all();
  res.json(orders.map((order) => ({
    ...order, items: JSON.parse(order.items), disputeWindowEnds: windowEnds(order)?.toISOString() || null,
    events: undefined, request_hash: undefined, idempotency_key: undefined,
  })));
});
app.get('/api/admin/orders/:id/events', (req, res) => {
  res.json(db.prepare('SELECT type, note, created_at FROM events WHERE order_id = ? ORDER BY id').all(req.params.id));
});
app.post('/api/admin/orders/:id/checkout', async (req, res, next) => {
  try {
    const order = getOrder(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found.' });
    const checkout = cashfree.configured() ? await ensureCheckout(order.id) : null;
    adminAudit('create_checkout', order.id);
    const trackUrl = `${publicUrl()}/order.html?id=${encodeURIComponent(order.id)}`;
    const manualNote = checkout ? '' : '\nPayment state: PENDING / UNPAID. Reserve & coordinate on WhatsApp; the seller must verify any UPI/bank payment before marking this order paid.';
    res.json({ checkout, whatsappText: `${makeWaMessage(order, JSON.parse(order.items))}${manualNote}\n\nTrack this order: ${trackUrl}\nPayment is collected by Cashfree when checkout is enabled. Store protection records do not hold funds in escrow.` });
  } catch (error) { next(error); }
});
app.post('/api/admin/orders/:id/ship', (req, res) => {
  const order = getOrder(req.params.id);
  const tracking = String((req.body || {}).tracking || '').trim().slice(0, 200);
  if (!order || order.payment_status !== 'paid' || order.shipment_status !== 'processing' || tracking.length < 3) return res.status(400).json({ error: 'A paid order and valid courier/tracking reference are required.' });
  if (!recordConditionalTransition(order.id, { status: 'shipped', shipment_status: 'shipped', tracking }, 'shipment_shipped', tracking,
    "payment_status = 'paid' AND shipment_status = 'processing'", [], 'mark_shipped')) return res.status(409).json({ error: 'Order state changed. Refresh and review it.' });
  res.json({ ok: true });
});
app.post('/api/admin/orders/:id/deliver', (req, res) => {
  const order = getOrder(req.params.id);
  if (!order || order.shipment_status !== 'shipped') return res.status(400).json({ error: 'Order must be shipped first.' });
  if (!recordConditionalTransition(order.id, { status: 'buyer_confirmation_pending', shipment_status: 'delivered', protection_status: 'buyer_confirmation_pending', settlement_status: 'protection_window', delivered_at: new Date().toISOString().replace('T', ' ').slice(0, 19) }, 'delivery_marked', `Seller explicitly recorded delivery; ${protectionHours()}-hour buyer protection window started.`,
    "payment_status = 'paid' AND shipment_status = 'shipped'", [], 'mark_delivered')) return res.status(409).json({ error: 'Order state changed. Refresh and review it.' });
  res.json({ ok: true });
});
app.post('/api/admin/orders/:id/close-dispute', (req, res) => {
  const order = getOrder(req.params.id);
  if (!order || order.protection_status !== 'dispute_open') return res.status(400).json({ error: 'No open dispute exists.' });
  const note = String((req.body || {}).note || '').trim().slice(0, 1000);
  if (note.length < 3) return res.status(400).json({ error: 'Add a short resolution note.' });
  if (!recordConditionalTransition(order.id, { status: 'buyer_confirmation_pending', protection_status: 'buyer_confirmation_pending', settlement_status: 'protection_window' }, 'dispute_closed_no_refund', note,
    "protection_status = 'dispute_open'", [], 'close_dispute')) return res.status(409).json({ error: 'Dispute state changed. Refresh and review it.' });
  res.json({ ok: true });
});

app.post('/api/admin/orders/:id/manual-payment', (req, res) => {
  const order = getOrder(req.params.id);
  const reference = String((req.body || {}).reference || '').trim().slice(0, 120);
  if (!order || !['pending', 'failed', 'expired'].includes(order.payment_status) || reference.length < 3) {
    return res.status(400).json({ error: 'An unpaid order and a bank/UPI reference of at least 3 characters are required.' });
  }
  const activeCheckout = db.prepare("SELECT 1 FROM checkout_attempts WHERE order_id = ? AND status IN ('CREATING','ACTIVE') LIMIT 1").get(order.id);
  if (activeCheckout) return res.status(409).json({ error: 'An active Cashfree checkout could still accept payment. Reconcile or expire it before recording a manual payment.' });
  const changed = recordConditionalTransition(order.id, {
    status: 'processing', payment_status: 'paid', shipment_status: 'processing', manual_payment_reference: reference,
  }, 'manual_payment_verified', `Admin verified UPI/bank payment reference ${reference}.`, "payment_status IN ('pending','failed','expired') AND manual_payment_reference IS NULL", [], 'verify_manual_payment');
  if (!changed) return res.status(409).json({ error: 'Order state changed. Refresh and review it.' });
  res.json({ ok: true, paymentStatus: 'paid' });
});

function refundProviderOrderId(order) {
  return db.prepare("SELECT provider_order_id FROM payments WHERE order_id = ? AND status = 'SUCCESS' AND provider_order_id IS NOT NULL ORDER BY id LIMIT 1").get(order.id)?.provider_order_id || order.cf_order_id || order.id;
}

async function applyRefundStatus(order, refund) {
  const status = String(refund.refund_status || '').toUpperCase();
  const identityMatches = String(refund.order_id || '') === refundProviderOrderId(order) &&
    String(refund.refund_id || '') === String(order.refund_id) &&
    Number(refund.refund_amount) === order.total && String(refund.refund_currency || '') === 'INR';
  const nextStatus = identityMatches ? (status.toLowerCase() || 'pending') : 'review_required';
  const reference = String(refund.cf_refund_id || refund.refund_arn || order.refund_reference || '');
  if (order.refund_status === 'success' || order.status === 'refunded') return;
  if (order.refund_status === nextStatus && order.refund_reference === reference && (status !== 'SUCCESS' || !identityMatches)) return;
  recordTransition(order.id, {
    refund_status: nextStatus,
    refund_reference: reference,
    status: status === 'SUCCESS' && identityMatches ? 'refunded' : 'refund_pending',
    protection_status: status === 'SUCCESS' && identityMatches ? 'refunded' : 'refund_pending',
  }, identityMatches ? `refund_${status.toLowerCase() || 'pending'}` : 'refund_response_mismatch',
  identityMatches ? `Cashfree refund ${String(refund.refund_id || order.refund_id).slice(0, 60)}; provider status ${status || 'unknown'}.` : 'Cashfree refund response did not match the requested order, refund ID, amount, or currency; kept pending for review.');
}

app.post('/api/admin/orders/:id/refund', async (req, res, next) => {
  try {
    const order = getOrder(req.params.id);
    if (!order || order.payment_status !== 'paid' || (!['processing', 'shipped', 'delivered'].includes(order.shipment_status) && !['dispute_open', 'buyer_confirmation_pending', 'settlement_eligible'].includes(order.protection_status))) return res.status(400).json({ error: 'This order is not eligible for a refund request.' });
    if (order.refund_id && !['failed', 'cancelled'].includes(order.refund_status)) return res.status(409).json({ error: 'A refund request already exists. Reconcile its status instead.' });
    const providerOrderId = refundProviderOrderId(order);
    if (!cashfree.configured() || !db.prepare("SELECT 1 FROM payments WHERE order_id = ? AND status = 'SUCCESS'").get(order.id)) return res.status(503).json({ error: 'No confirmed Cashfree payment reference is available. If a manual refund is issued in Cashfree Dashboard, this workflow will not mark it complete without provider confirmation.' });
    const refundId = `RF-${order.id}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const reserved = db.transaction(() => {
      const result = db.prepare("UPDATE orders SET status = 'refund_pending', protection_status = 'refund_pending', refund_id = ?, refund_reference = NULL, refund_status = 'pending', updated_at = datetime('now') WHERE id = ? AND payment_status = 'paid' AND (refund_id IS NULL OR refund_status IN ('failed','cancelled'))").run(refundId, order.id);
      if (!result.changes) return false;
      logEvent(order.id, 'refund_requested', `Full refund ${refundId} requested through Cashfree; not yet confirmed.${order.refund_id ? ` Previous provider request ${order.refund_id} ended ${order.refund_status}.` : ''}`);
      adminAudit('request_refund', order.id);
      return true;
    })();
    if (!reserved) return res.status(409).json({ error: 'A refund was already requested for this order. Check its provider status.' });
    try {
      const response = await cashfree.createRefund(providerOrderId, refundId, order.total, String((req.body || {}).note || '').slice(0, 200));
      await applyRefundStatus(getOrder(order.id), response);
      return res.json({ status: getOrder(order.id).refund_status, reference: getOrder(order.id).refund_reference });
    } catch (error) {
      logEvent(order.id, 'refund_api_pending_review', 'Refund API response was unavailable; reconcile before retrying to avoid a duplicate refund.');
      return res.status(502).json({ error: 'Refund request status is uncertain. Reconcile it in Cashfree before taking another action.' });
    }
  } catch (error) { next(error); }
});
app.post('/api/admin/orders/:id/refund/offline', (req, res) => {
  const order = getOrder(req.params.id);
  const reference = String((req.body || {}).reference || '').trim().slice(0, 120);
  if (!order || order.payment_status !== 'paid' || (!['processing', 'shipped', 'delivered'].includes(order.shipment_status) && !['dispute_open', 'buyer_confirmation_pending', 'settlement_eligible'].includes(order.protection_status))) {
    return res.status(400).json({ error: 'This order is not eligible for an offline refund record.' });
  }
  if (!order.manual_payment_reference && cashfree.configured()) return res.status(409).json({ error: 'Use the Cashfree refund API for a Cashfree-paid order when credentials are configured.' });
  if (reference.length < 3) return res.status(400).json({ error: 'Enter an actual bank/UPI refund reference (at least 3 characters).' });
  const changed = recordConditionalTransition(order.id, {
    status: 'refunded', protection_status: 'refunded', refund_status: 'manual_success',
    refund_manual_reference: reference,
  }, 'manual_refund_recorded', `Admin recorded an offline refund using reference ${reference}; this was not confirmed by Cashfree.`,
  "payment_status = 'paid' AND (refund_id IS NULL OR refund_status IN ('failed','cancelled'))", [], 'record_manual_refund');
  if (!changed) return res.status(409).json({ error: 'Refund state changed. Refresh and review it.' });
  res.json({ status: 'manual_success', reference });
});
app.post('/api/admin/orders/:id/refund/reconcile', async (req, res, next) => {
  try {
    const order = getOrder(req.params.id);
    if (!order?.refund_id || !db.prepare("SELECT 1 FROM payments WHERE order_id = ? AND status = 'SUCCESS'").get(order.id)) return res.status(400).json({ error: 'No Cashfree refund reference exists for this order.' });
    const refund = await cashfree.fetchRefund(refundProviderOrderId(order), order.refund_id);
    await applyRefundStatus(order, refund);
    adminAudit('reconcile_refund', order.id);
    res.json({ status: getOrder(order.id).refund_status, reference: getOrder(order.id).refund_reference });
  } catch (error) { next(error); }
});

app.post('/api/admin/orders/:id/cancel', async (req, res, next) => {
  try {
    const order = getOrder(req.params.id);
    if (!order || order.payment_status === 'paid' || !['payment_pending', 'payment_link_sent', 'placed'].includes(order.status)) return res.status(400).json({ error: 'Only unpaid orders can be cancelled.' });
    const attempt = db.prepare("SELECT cf_order_id, status FROM checkout_attempts WHERE order_id = ? AND status IN ('CREATING','ACTIVE') ORDER BY created_at DESC LIMIT 1").get(order.id);
    if (attempt?.status === 'CREATING') return res.status(409).json({ error: 'Cashfree checkout creation is in progress. Wait for its status before cancelling.' });
    if (attempt?.status === 'ACTIVE') {
      const remote = await cashfree.getOrder(attempt.cf_order_id);
      const remoteStatus = String(remote.order_status || '').toUpperCase();
      if (remoteStatus === 'PAID') return res.status(409).json({ error: 'Cashfree reports payment activity. Verify payment status before cancelling.' });
      if (!['EXPIRED','CANCELLED','TERMINATED'].includes(remoteStatus)) return res.status(409).json({ error: 'An active Cashfree checkout could still accept payment; wait for it to expire before cancelling.' });
      db.prepare('UPDATE checkout_attempts SET status = ? WHERE cf_order_id = ?').run(remoteStatus, attempt.cf_order_id);
    }
    const cancelled = db.transaction(() => {
      const result = db.prepare("UPDATE orders SET status = 'cancelled', payment_status = 'cancelled', updated_at = datetime('now') WHERE id = ? AND payment_status <> 'paid' AND status IN ('payment_pending','payment_link_sent','placed')").run(order.id);
      if (!result.changes) return false;
      logEvent(order.id, 'order_cancelled', 'Unpaid order cancelled by seller after checkout was confirmed inactive.');
      adminAudit('cancel_order', order.id);
      return true;
    })();
    if (!cancelled) return res.status(409).json({ error: 'Order state changed before cancellation; refresh and review it.' });
    res.json({ ok: true });
  } catch (error) { next(error); }
});

app.post('/api/admin/products', (req, res) => {
  const name = String(req.body?.name || '').trim(), fabric = String(req.body?.fabric || '').trim(), price = Number(req.body?.price), image = String(req.body?.image || '').trim();
  if (name.length < 2 || name.length > 120 || fabric.length > 120 || !Number.isSafeInteger(price) || price < 1 || price > 10000000 || !safeImage(image)) return res.status(400).json({ error: 'Enter a valid name, whole-rupee price, fabric and safe image URL/path.' });
  const result = db.prepare('INSERT INTO products (name, fabric, price, image) VALUES (?,?,?,?)').run(name, fabric, price, image);
  adminAudit('add_product', String(result.lastInsertRowid));
  res.status(201).json({ id: result.lastInsertRowid });
});
app.post('/api/admin/products/:id/stock', (req, res) => {
  const inStock = (req.body || {}).in_stock;
  if (![true, false, 0, 1].includes(inStock)) return res.status(400).json({ error: 'in_stock must be true or false.' });
  const result = db.prepare('UPDATE products SET in_stock = ? WHERE id = ?').run(inStock ? 1 : 0, Number(req.params.id));
  if (!result.changes) return res.status(404).json({ error: 'Product not found.' });
  adminAudit('update_product_stock', req.params.id);
  res.json({ ok: true });
});

// This only changes the internal protection ledger. It never triggers or claims a Cashfree settlement.
function autoSettle(now = Date.now()) {
  const orders = db.prepare("SELECT * FROM orders WHERE protection_status = 'buyer_confirmation_pending'").all();
  for (const order of orders) {
    const ends = windowEnds(order);
    if (ends && ends.getTime() < now) {
      db.transaction(() => {
        const current = getOrder(order.id);
        if (current.protection_status !== 'buyer_confirmation_pending') return;
        setOrder(order.id, {
          status: 'settlement_eligible', protection_status: 'settlement_eligible',
          settlement_status: current.settlement_status === 'dispute_hold' ? 'dispute_hold' : 'eligible',
        });
        logEvent(order.id, 'settlement_eligible', `Internal eligibility only; ${current.buyer_confirmed_at ? 'buyer had confirmed delivery' : 'buyer did not confirm before the disclosed window ended'}. No funds were released.`);
      })();
    }
  }
}

app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html', etag: true, maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0 }));
app.get('/admin', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use((error, _req, res, _next) => {
  if (res.headersSent) return;
  const status = error.status || (error.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) console.error('Request failed:', error.message);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong. Please try again.' : error.message });
});

function startServer(port = Number(process.env.PORT || 3000)) {
  if (!process.env.ADMIN_PASSWORD_HASH) console.warn('⚠️ Configure ADMIN_PASSWORD_HASH before using /admin.');
  if (process.env.CASHFREE_ENV === 'production' && process.env.NODE_ENV !== 'production') throw new Error('Cashfree production mode requires NODE_ENV=production so security cookies are Secure.');
  if (process.env.CASHFREE_ENV === 'production' && !process.env.PUBLIC_URL?.startsWith('https://')) throw new Error('Production requires an HTTPS PUBLIC_URL.');
  if (process.env.NODE_ENV === 'production' && !process.env.ADMIN_PASSWORD_HASH) throw new Error('Production requires ADMIN_PASSWORD_HASH before startup.');
  setInterval(autoSettle, 60 * 60 * 1000).unref();
  const server = app.listen(port, () => console.log(`Store running on http://localhost:${port}`));
  return server;
}

function setPublicUrl(url) {
  const value = String(url || '').replace(/\/$/, '');
  if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(value)) throw new Error('Expected a live HTTPS trycloudflare.com tunnel URL.');
  process.env.PUBLIC_URL = value;
  return value;
}

if (require.main === module) {
  createStartupBackup()
    .then(() => startServer())
    .catch((error) => { console.error('Startup backup/server failed:', error.message); process.exitCode = 1; });
}

module.exports = { app, cashfree, autoSettle, applyPaymentStatus, windowEnds, startServer, setPublicUrl };
