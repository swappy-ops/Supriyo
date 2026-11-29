# Test results

Latest run: 2026-11-29 (live pilot verification pass)

## Automated suite

- [VERIFIED] `npm test` — **68 integration checks passed** (was 67; added a check that a provider-confirmed failed payment is recorded by the buyer status refresh).
- [VERIFIED] `node --check` on `server.js`, `db.js`, `cashfree.js`, `password.js`, `test.js`, `scripts/*.js` — passed.
- [VERIFIED] `npm audit --omit=dev` — 0 vulnerabilities. No dependencies were added in this pass.
- [VERIFIED] Suite covers startup/routes, catalogue and input validation, stock and idempotency, price integrity, checkout creation/recovery/retries, server-side payment verification, invalid/stale webhook signatures, duplicate payments, exact amount/currency checks, failed-payment refresh, refund and auto-refund webhook shapes, refund reconciliation/retry/no-downgrade, tracking privacy, shipment/delivery, buyer confirmation, disputes, internal eligibility, admin authentication/CSRF/logout, product validation, SQLite integrity and legacy migrations. Tests use a temporary SQLite DB and mocked Cashfree calls.

## Live checks against the running tunnel

- [VERIFIED] `node scripts/live-checks.js` — **27/27**: public config/products/storefront/admin-shell responses contain no Cashfree credentials; unauthenticated admin API = 401; admin write without Origin = 403; order lookup without/with wrong proof = 404; unsigned, bad-signature and stale-timestamp webhooks = 401; correctly signed webhook = 200; wrong password = 401; rotated password login = 200; logout invalidates the session (401 afterwards).
- [VERIFIED] `node scripts/protection-flow.js` — **20/20**: order history (no idempotency keys/hashes exposed), ship, deliver, exactly 48-hour window, buyer confirmation, dispute opens and holds settlement, dispute blocks confirmation (409), dispute close, no simulated settlement/release, refund request accepted, event trail complete, no escrow/release events.
- [VERIFIED] `node scripts/provider-checks.js` — **8/8**: fresh order registers the live tunnel `notify_url`/`return_url` at Cashfree; paid order still `PAID`; duplicate signed webhook accepted twice and applied once; payment status refresh still `paid`; refund reconcile returns a provider-backed status.
- [VERIFIED] `node scripts/cashfree-probe.js` — Sandbox credentials accepted (read-only Get Order on a non-existent ID returns 404 `Order Reference Id does not exist`, not 401). Credentials were never printed.
- [VERIFIED] `node scripts/admin-settings-check.js` — SQLite `integrity_check` ok, 0 FK violations; seller-number save = 200, short number = 400, settings expose no secrets; logout works.
- [VERIFIED] Host process + Cloudflare quick tunnel running; `PUBLIC_URL` in `.env` equals the live tunnel URL.

## Playwright storefront tests (live tunnel)

- [VERIFIED] Storefront loads (title, hero, 6 products), zero console errors.
- [VERIFIED] All 6 product images load (`naturalWidth > 0`); lightbox placeholder is inert until opened.
- [VERIFIED] Cart: add, quantity +/−, line removal, totals correct (₹3,799 → ₹7,598 → ₹11,397 → ₹0/empty).
- [VERIFIED] Invalid input rejected: short phone → `Enter a valid 10-digit Indian mobile number.`; empty cart → `Add at least one saree first.`.
- [VERIFIED] Order creation → HTTP 201, server-priced total, `whatsapp=917982523582`, `whatsappUrl=https://wa.me/917982523582?text=…` with encoded order ID, items, total and tracking link (message decoded and checked; **no message was sent**).
- [VERIFIED] Checkout redirect: Pay → Cashfree Sandbox hosted checkout (₹3,799 shown), payment simulator completed.
- [VERIFIED] Order tracking page loads with phone-suffix proof, shows payment/shipment/protection state.
- [VERIFIED] Mobile layout at 390×844: no horizontal scrolling, drawer opens/closes, quantity controls and form fields reachable.

## Real Cashfree Sandbox transactions (no fabricated data)

- [VERIFIED] Success payment #1 — `SR-F2CD…`: paid only after Cashfree API confirmed payment, order ID, exact amount and INR; then shipped, delivered, confirmed, disputed, closed and refunded (provider refund `RF-SR-F2CD…-99B7392D`, status `ONHOLD` in Sandbox; reconcile reports `onhold` truthfully).
- [VERIFIED] Failed payment — `SR-6D99…`: provider reports `FAILED`; tracking page shows `Payment: failed` with checkout retry available (this pass fixed the status refresh to record terminal failures).
- [VERIFIED] Pending payment — `SR-B9D4…`: stays `Awaiting payment / pending` with retry available.
- [VERIFIED] Success payment #2 — `SR-523E…`: paid; Cashfree delivered `PAYMENT_SUCCESS_WEBHOOK` to the tunnel **twice**; both accepted, applied once (`payment_verified` count = 1).
- [VERIFIED] One `provider_verification_error (404)` event occurred when a webhook arrived before the provider could serve the payment; the retry succeeded — the designed recovery path.

## Not verified externally

- [BLOCKER] Production (live-money) Cashfree mode, real customer money, courier operations and WhatsApp message delivery were not tested.
- [BLOCKER] Cashfree Dashboard-side webhook event selection/refund-event subscriptions are provider settings that need dashboard access; per-order `notify_url` delivery is proven, dashboard defaults are not.
- [MANUAL ACTION REQUIRED] Sample artwork must be replaced with genuine photos before taking real orders.

No escrow, fund custody, settlement release or simulated money movement was performed.
