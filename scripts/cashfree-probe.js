// Verifies Cashfree Sandbox credentials without printing them.
// Uses a read-only Get Order call on a non-existent order ID: valid credentials
// return 404/400 from the provider, invalid credentials return 401.
const fs = require('fs');
const path = require('path');

const env = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
const val = (key) => (env.match(new RegExp(`^${key}=(.*)$`, 'm')) || [])[1] || '';
const appId = val('CASHFREE_APP_ID');
const secret = val('CASHFREE_SECRET_KEY');
const mode = val('CASHFREE_ENV') || 'SANDBOX';

console.log(`CASHFREE_ENV: ${mode}`);
console.log(`Credentials present: app_id=${Boolean(appId)}, secret=${Boolean(secret)}`);
if (!appId || !secret) { console.log('RESULT: NOT_CONFIGURED'); process.exitCode = 1; }

(async () => {
  try {
    const response = await fetch('https://sandbox.cashfree.com/pg/orders/CREDENTIAL-CHECK-DO-NOT-EXIST', {
      headers: { 'x-api-version': '2026-01-01', 'x-client-id': appId, 'x-client-secret': secret },
      signal: AbortSignal.timeout(20000),
    });
    const body = await response.json().catch(() => ({}));
    console.log(`HTTP status: ${response.status}`);
    console.log(`Provider message: ${String(body.message || body.error || '').slice(0, 160)}`);
    if (response.status === 401) console.log('RESULT: REJECTED_INVALID_CREDENTIALS');
    else if ([404, 400, 422].includes(response.status)) console.log('RESULT: ACCEPTED_VALID_SANDBOX_CREDENTIALS');
    else if (response.status === 200) console.log('RESULT: ACCEPTED_VALID_SANDBOX_CREDENTIALS (unexpected existing order)');
    else console.log(`RESULT: UNEXPECTED_PROVIDER_RESPONSE_${response.status}`);
  } catch (error) {
    console.log(`RESULT: NETWORK_ERROR (${error.message})`);
    process.exitCode = 1;
  }
})();
