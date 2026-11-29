# Implementation status

Updated 2026-11-29. “Verified” means verified by local inspection or tests, not by a real Cashfree merchant transaction.

## VERIFIED

- Existing Express + SQLite application retained; additive migrations preserve legacy orders and add a deduplicated provider-event ledger.
- Storefront/catalogue endpoints, server-priced orders, stock checks, WhatsApp handoff, idempotency and tracking privacy are covered by local integration tests.
- Cashfree hosted checkout contract and current API version (`2026-01-01`) were checked against official Cashfree documentation. The browser receives only the payment session ID.
- Webhook HMAC construction matches Cashfree documentation: `x-webhook-timestamp + raw body`, HMAC-SHA256 with Cashfree secret, Base64 compare using constant-time equality.
- Payment state is accepted only after Cashfree API lookup confirms provider order ID, successful payment, exact amount and INR currency. Duplicate IDs and second successful charges are handled without applying paid state twice.
- Uncertain checkout creation retries reuse the original provider order ID; expired sessions use a new unique attempt ID. Both paths are tested with mocks.
- Official nested refund webhook IDs resolve correctly. Refund success is provider-confirmed, cannot be downgraded by a stale response, failed/cancelled requests can be retried with a new ID, and Cashfree auto-refund notices are deduplicated and audited without marking the whole order refunded.
- Admin authentication, scrypt hashes, protected routes, session cookie behavior, same-origin write checks, logout, shipment transitions and audit events are covered by tests.
- Buyer delivery confirmation and disputes are explicit; conditional database updates guard state transitions and the dispute deadline. Disputes block internal eligibility.
- `settlement_eligible` remains an internal-only workflow state. No escrow, custody, release, or fake settlement is implemented.
- SQLite integrity and a legacy schema migration are tested.
- `npm ci` installed dependencies and `npm audit` reported 0 vulnerabilities. `node --check` passed for all JavaScript application/test modules.
- `npm test`: **61 integration checks passed** using isolated SQLite and mocked Cashfree calls.

## IMPLEMENTED BUT UNVERIFIED

- Cashfree PG Sandbox Create Order, hosted checkout SDK, Get Order/Payments, webhook API lookup, and Create/Get Refund calls are implemented against official documentation, but no live provider request was run.
- Cashfree account webhook configuration, selected webhook version/event subscriptions, callback reachability, live Sandbox payment field behavior and refund entitlement are unverified.
- Actual hosted checkout in mobile/desktop browsers, WhatsApp application handoff, courier usage and product photography are not verified in this pass.
- Admin sessions are process-local and are invalidated on restart. Use one application process per SQLite database.
- The initial catalogue artwork is clearly marked sample art and must be replaced with genuine seller photos before accepting real orders.

## BLOCKER

- Real Sandbox checkout/webhook/refund testing requires the seller’s Cashfree Sandbox App ID and Secret plus a publicly reachable HTTPS `PUBLIC_URL`. Neither was available in this task.
- Cashfree PG refund support must be confirmed for the seller’s merchant account. No provider-approved conditional settlement mechanism is configured.
- The PC has no public hosting account/domain or configured seller WhatsApp number. WhatsApp Web is open at QR login; the owner must scan it before we can send Deepak anything. No message was sent.

## MANUAL ACTION REQUIRED

1. Generate and set `ADMIN_PASSWORD_HASH` with `npm run admin:hash`; set store identity, seller WhatsApp number, and the actual public URL.
2. Add Cashfree Sandbox credentials and configure the Cashfree dashboard webhook to the public HTTPS `/webhooks/cashfree` endpoint with the required payment/refund events and compatible webhook version.
3. Run one real Sandbox checkout, payment verification, webhook, expired-session retry and refund/reconciliation test. Record provider evidence before production.
4. Replace sample art with authentic product photos; verify descriptions, prices and availability; publish seller delivery/returns/inactivity terms.
5. Deploy on Node hosting with persistent writable SQLite storage, backups, restore test and HTTPS. Do not use ephemeral storage.
6. Obtain any merchant/legal review required for buyer-protection language and refund policy.

## NOT IMPLEMENTED

- No legal escrow, fund custody, conditional release, Cashfree settlement, automated payout, counted stock ledger, image upload, multi-process shared sessions, or production deployment.
