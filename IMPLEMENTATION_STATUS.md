# Implementation status

Updated 2026-11-29. “Verified” means verified by local tests **or** by live checks against the running tunnel and real Cashfree Sandbox calls, as marked.

## VERIFIED

- Existing Express + SQLite application retained; additive migrations preserve legacy orders and add a deduplicated provider-event ledger.
- Storefront/catalogue endpoints, server-priced orders, stock checks, WhatsApp handoff, idempotency and tracking privacy are covered by local integration tests (`npm test`, 68 checks).
- **Live storefront**: loads through the Cloudflare tunnel, products and images render, cart/quantity/totals correct, invalid inputs rejected, orders created, tracking works, mobile (390×844) layout usable — tested with Playwright.
- **Seller configuration**: `SELLER_WHATSAPP_NUMBER=917982523582` in `.env`; admin dashboard “Seller WhatsApp setup” saves through `/api/admin/settings/whatsapp` (validated: 10–15 digits). Storefront contact link, order payload and encoded `wa.me` URL all use the number. No message was sent.
- **Security**: admin password rotated this pass (previous value could not be confirmed as undisclosed); old sessions invalidated by restart and re-checked; `.env`, `data/`, `ADMIN_LOGIN.local.txt` and host logs are gitignored; admin API requires a session and rejects cross-origin writes; order data requires the phone-suffix proof; unsigned/bad/stale-timestamp webhooks are rejected (401) and correctly signed ones accepted (200); login is rate-limited; no Cashfree app ID/secret appears in any HTML/JSON response.
- **Cashfree webhook hardening added**: signed timestamps older than 10 minutes are rejected (replay protection), and accepted webhooks are logged with event type + provider order ID only.
- **Status refresh fix added**: a provider-confirmed terminal failure (`FAILED`/`USER_DROPPED`/`CANCELLED`/`VOID`) is now recorded by `/verify-payment`, so a failed attempt shows `Payment: failed` instead of silently staying pending. Covered by a new integration check.
- **Cashfree Sandbox, real calls**: credentials accepted by the provider; hosted checkout redirect works; two successful payments verified server-side (exact amount/INR/order ID) before marking paid; one failed and one pending payment behaved correctly; inbound `PAYMENT_SUCCESS_WEBHOOK` delivery through the tunnel confirmed and proven duplicate-idempotent; refund created (`ONHOLD` in Sandbox) and reconciled truthfully.
- **Buyer protection**: ship → deliver → 48-hour window → buyer confirmation → dispute (holds eligibility, blocks further completion) → close → refund, all exercised live. `settlement_eligible` remains internal-only; no escrow, custody, release or simulated money movement exists; customer-facing copy says seller-backed 48-hour protection, explicitly not escrow.
- Webhook HMAC construction matches Cashfree documentation: `x-webhook-timestamp + raw body`, HMAC-SHA256, Base64 compare using constant-time equality.
- Payment state is accepted only after Cashfree API lookup confirms provider order ID, successful payment, exact amount and INR currency. Duplicate IDs and second successful charges are handled without applying paid state twice.
- Official nested refund webhook IDs resolve correctly; refunds cannot be downgraded by stale responses; failed/cancelled requests can be retried with a new ID; auto-refund notices are deduplicated and audited without marking the order refunded.
- Admin authentication, scrypt hashes, protected routes, session cookie behavior, same-origin write checks, logout, shipment transitions and audit events are covered by tests and re-verified live.
- SQLite integrity (`ok`), 0 foreign-key violations, startup backups written to `data/backups/`, and the database persists across restarts.
- `npm ci`/`npm audit`: 0 vulnerabilities; `node --check` passes for all application/test modules; no new dependencies introduced.

## IMPLEMENTED BUT UNVERIFIED

- Production (`CASHFREE_ENV=production`) mode, real customer funds, courier operation and WhatsApp application handoff.
- Cashfree Dashboard-side webhook event selection and refund-event subscriptions: per-order `notify_url` delivery is proven live, dashboard defaults are not.
- Sandbox refunds remain `ONHOLD` provider-side; whether/when the merchant account releases them is a Cashfree setting.
- Admin sessions are process-local and are invalidated on restart (a restart also changes the quick-tunnel URL). Use one application process per SQLite database.
- The initial catalogue artwork is clearly marked sample art and must be replaced with genuine seller photos before accepting real orders.

## BLOCKER

- Quick-tunnel URLs change on every restart, so orders created before a restart keep a stale `notify_url`. Create demo orders on the current running instance (or use a named tunnel/host with a fixed URL for anything longer-lived).
- Production launch still requires a persistent HTTPS host, production Cashfree credentials and a deliberate readiness decision.

## MANUAL ACTION REQUIRED

1. Admin login: open the gitignored `ADMIN_LOGIN.local.txt` in the repo root (or set your own with `npm run admin:hash` + restart).
2. Replace sample artwork with authentic photos; verify descriptions, prices and availability; publish seller delivery/returns/inactivity terms.
3. When moving beyond the pilot, deploy on Node hosting with persistent writable SQLite storage, backups, restore test and HTTPS.

## NOT IMPLEMENTED

- No legal escrow, fund custody, conditional release, Cashfree settlement, automated payout, counted stock ledger, image upload, multi-process shared sessions, or production deployment.
