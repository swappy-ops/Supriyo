const crypto = require('crypto');

const API_VERSION = '2026-01-01';
const base = () => process.env.CASHFREE_ENV === 'production'
  ? 'https://api.cashfree.com/pg'
  : 'https://sandbox.cashfree.com/pg';
const headers = () => ({
  'Content-Type': 'application/json',
  'x-api-version': API_VERSION,
  'x-client-id': process.env.CASHFREE_APP_ID || process.env.CASHFREE_CLIENT_ID || '',
  'x-client-secret': process.env.CASHFREE_SECRET_KEY || process.env.CASHFREE_CLIENT_SECRET || '',
});
const configured = () => Boolean(headers()['x-client-id'] && headers()['x-client-secret']);
async function request(url, options = {}) {
  const response = await fetch(url, { ...options, signal: options.signal || AbortSignal.timeout(15000), headers: { ...headers(), ...(options.headers || {}) } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.message || payload.error || `Cashfree request failed (${response.status})`);
    error.status = response.status;
    error.providerCode = payload.code;
    throw error;
  }
  return payload;
}

async function createPaymentSession(order, merchantOrderId = order.id) {
  const publicUrl = String(process.env.PUBLIC_URL || '').replace(/\/$/, '');
  if (!publicUrl) throw new Error('PUBLIC_URL must be configured before creating a Cashfree checkout session.');
  const payload = {
    order_id: merchantOrderId,
    order_amount: order.total,
    order_currency: 'INR',
    order_note: `Saree Store order ${order.id}`,
    customer_details: {
      customer_id: `buyer_${crypto.createHash('sha256').update(order.phone).digest('hex').slice(0, 20)}`,
      customer_name: order.customer_name,
      customer_phone: order.phone,
    },
    order_meta: {
      return_url: `${publicUrl}/order.html?id=${encodeURIComponent(order.id)}&p=${order.phone.slice(-4)}`,
      notify_url: `${publicUrl}/api/webhooks/cashfree`,
    },
  };
  try {
    const data = await request(`${base()}/orders`, { method: 'POST', body: JSON.stringify(payload) });
    if (!data.payment_session_id || data.order_id !== merchantOrderId) throw new Error('Cashfree returned an incomplete checkout session.');
    return { paymentSessionId: data.payment_session_id, cfOrderId: String(data.order_id), providerReference: String(data.cf_order_id || '') };
  } catch (error) {
    // Recover safely if Cashfree created the order but the original response was lost.
    if (error.status === 409) {
      const existing = await getOrder(merchantOrderId);
      if (existing.payment_session_id) return { paymentSessionId: existing.payment_session_id, cfOrderId: String(existing.order_id || merchantOrderId), providerReference: String(existing.cf_order_id || '') };
    }
    throw error;
  }
}

function checkoutMode() {
  return process.env.CASHFREE_ENV === 'production' ? 'production' : 'sandbox';
}

async function getOrder(orderId) {
  return request(`${base()}/orders/${encodeURIComponent(orderId)}`);
}

async function fetchPayment(orderId, paymentId) {
  return request(`${base()}/orders/${encodeURIComponent(orderId)}/payments/${encodeURIComponent(paymentId)}`);
}

async function fetchPayments(orderId) {
  return request(`${base()}/orders/${encodeURIComponent(orderId)}/payments`);
}

async function createRefund(orderId, refundId, amount, note) {
  const hash = crypto.createHash('sha256').update(refundId).digest('hex');
  const idempotencyKey = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  return request(`${base()}/orders/${encodeURIComponent(orderId)}/refunds`, {
    method: 'POST',
    headers: { 'x-idempotency-key': idempotencyKey },
    body: JSON.stringify({ refund_amount: amount, refund_id: refundId, refund_note: note || 'Customer refund', refund_speed: 'STANDARD' }),
  });
}

async function fetchRefund(orderId, refundId) {
  return request(`${base()}/orders/${encodeURIComponent(orderId)}/refunds/${encodeURIComponent(refundId)}`);
}

function verifyWebhook(rawBody, signature, timestamp) {
  const secret = process.env.CASHFREE_SECRET_KEY || process.env.CASHFREE_CLIENT_SECRET;
  if (!secret || typeof rawBody !== 'string' || !signature || !timestamp || !/^\d{1,20}$/.test(String(timestamp))) return false;
  // Reject replays of previously captured webhooks: the signed timestamp must be
  // within 10 minutes of now (Cashfree sends epoch seconds; tolerate epoch ms).
  const stamp = Number(String(timestamp));
  const stampMs = stamp < 1e12 ? stamp * 1000 : stamp;
  if (!Number.isFinite(stampMs) || Math.abs(Date.now() - stampMs) > 10 * 60 * 1000) return false;
  const expected = crypto.createHmac('sha256', secret).update(String(timestamp) + rawBody).digest();
  let received;
  try { received = Buffer.from(String(signature), 'base64'); } catch { return false; }
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

module.exports = {
  configured, checkoutMode, createPaymentSession, getOrder, fetchPayment, fetchPayments,
  createRefund, fetchRefund, verifyWebhook,
};
