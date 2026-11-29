# Saree Store pilot

A small, picture-first saree storefront with a persistent SQLite order record, a WhatsApp handoff, Cashfree hosted checkout, buyer-facing tracking, and an internal delivery/dispute workflow. This is an operational pilot—not a marketplace, legal escrow service, or automated fund-release system.

## Architecture

- **Node.js + Express** serves the static storefront and JSON API.
- **SQLite (`better-sqlite3`)** stores the catalogue, order snapshots, checkout attempts, Cashfree payment IDs, refunds and an event history. Startup migrations are additive and preserve the original MVP records.
- **Cashfree PG** creates server-side hosted-checkout orders. The browser receives only a `payment_session_id`; app ID/secret stay on the server. Payment state changes only after a signed webhook triggers a Cashfree API lookup, or the buyer-facing return page asks the server to perform that lookup.
- **WhatsApp** is a user-initiated click-to-chat handoff. The message is prepared and URL-encoded; the customer still presses Send in WhatsApp.
- **Admin** uses a scrypt password hash, short-lived HttpOnly/SameSite session cookie, same-origin checks for writes, and protected API routes.

## Requirements and installation

- Node.js 20 or newer (SQLite native module is installed by npm).
- A host with writable persistent storage for the SQLite database.

```powershell
npm ci
Copy-Item .env.example .env
```

Edit `.env` before running the application. The included six catalogue images are decorative sample illustrations, not product photography. Replace them with genuine product photos and accurate descriptions before taking live orders.

## Environment configuration

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP listen port; defaults to `3000`. |
| `PUBLIC_URL` | Public base URL used for Cashfree return/webhook URLs and order links. Use the actual HTTPS URL outside local development. |
| `DATABASE_PATH` | SQLite file path; defaults to `./data/store.sqlite`. `DB_PATH` remains accepted for older deployments. |
| `SESSION_SECRET` | Random local runtime secret created by `npm run host:pc` when `.env` is missing. |
| `CASHFREE_APP_ID` | Cashfree PG app/client ID. |
| `CASHFREE_SECRET_KEY` | Server-only Cashfree PG secret. Never expose it to the browser or commit it. |
| `CASHFREE_ENV` | `sandbox` by default; `production` is explicit and requires an HTTPS `PUBLIC_URL`. |
| `SELLER_WHATSAPP_NUMBER` | Seller WhatsApp number with country code, digits only (for example, `91…`). |
| `ADMIN_PASSWORD_HASH` | Scrypt hash made with `npm run admin:hash`. Never configure a default password. |
| `PROTECTION_WINDOW_HOURS` | Seller-backed delivery protection window in hours from recorded delivery; default `48`. |
| `STORE_NAME` | Store name shown in the storefront and WhatsApp text. |
| `NODE_ENV` | Set `production` behind HTTPS to enable Secure admin cookies. |

## Local startup

Generate the admin password hash in an interactive terminal; password input is not echoed:

```powershell
npm run admin:hash
```

Copy the resulting `ADMIN_PASSWORD_HASH=...` value into the local `.env` or hosting environment. Then start the app:

```powershell
npm start
```

Open `http://localhost:3000`. Admin is at `/admin`. Admin sessions are in-memory, expire after eight hours, and are invalidated on process restart. Run one app process per SQLite database; do not load-balance across independent processes expecting shared sessions.

## PC Hosting + Tunnel + Delivery Protection (Option 3)

Run the app on a personal Windows PC (Node.js 20+, npm dependencies installed):

```powershell
npm run host:pc
```

The helper creates `.env` from `.env.example` if needed, generates a random `SESSION_SECRET` and a one-time development admin password, and prints those credentials with a warning. Change the generated password/configuration before sharing a tunnel or taking real orders. The helper uses `PORT` (default `3000`) and `DATABASE_PATH` (default `./data/store.sqlite`). It creates a SQLite-aware startup backup in `./data/backups/store-<timestamp>.sqlite` and keeps the newest 10 backups.

If `cloudflared` is installed, the helper starts a temporary Cloudflare HTTPS tunnel, detects the assigned `trycloudflare.com` address, and updates runtime `PUBLIC_URL`. It prints the storefront, `/admin.html`, and `/api/webhooks/cashfree` URLs. Configure that webhook URL in Cashfree Sandbox. The random tunnel URL changes when restarted; the helper updates Cashfree return/notify URLs for new checkouts, but you must update the Cashfree dashboard webhook when the public URL changes. If `cloudflared` is missing, the local server remains running and the helper prints the platform install command (`winget install --id Cloudflare.cloudflared` on Windows or `brew install cloudflared` on macOS). A local-only URL cannot receive Cashfree webhooks.

SQLite runs in WAL mode. The online backup API is used after migrations on each normal server/helper startup; do not copy only the live `.sqlite` file while the server is writing. Keep a single process per database and test restoring a backup.

### Order state machine (Option 3)

`payment_status`, `shipment_status`, `protection_status` and `settlement_status` are separate SQLite fields and never change each other implicitly.

- Flow: `payment_pending` → `paid` → `processing` → `shipped` → `delivered` → `buyer_confirmation_pending`. The 48-hour timer starts when delivery is explicitly recorded by the seller.
- Buyer opens a dispute inside the window → `protection_status=dispute_open` and `settlement_status=dispute_hold`, which freezes the order so `autoSettle()` cannot advance it to `settlement_eligible`.
- No dispute after the window → `protection_status=settlement_eligible` and `settlement_status=eligible`. This is an internal seller-policy status only: it does not hold, pause or release money. Cashfree settles to the merchant on its normal schedule.
- `settlement_status` can never become `settled` without a stored settlement ID/UTR or an explicit manual reference (enforced by a SQLite trigger).

When Cashfree credentials are not configured, buyers can still reserve and coordinate UPI/bank payment through the WhatsApp handoff. Those orders stay unpaid until an admin verifies a real receipt and records its reference. Do not enter an unverified or promised transfer reference.

## Cashfree Sandbox

1. Create/enable a Cashfree PG Sandbox application and put its **Sandbox** App ID and Secret Key in `.env`.
2. Keep `CASHFREE_ENV=sandbox`. The server calls `POST /pg/orders` (API version `2026-01-01`) and the client opens Cashfree’s hosted checkout with the returned session ID.
3. Set `PUBLIC_URL` to the address Cashfree can reach. `localhost` is not reachable from Cashfree; use a secured public development tunnel or deploy a pilot environment.
4. In the Cashfree Sandbox dashboard, configure a webhook URL of `https://YOUR_HOST/api/webhooks/cashfree` for payment events. Enable refund event notifications if available for the account. Keep the Cashfree webhook secret consistent with the configured API secret during signing-key rotation. The legacy `/webhooks/cashfree` path remains accepted.
5. The webhook handler verifies `x-webhook-signature` using `x-webhook-timestamp + raw request body` and HMAC-SHA256, then fetches the payment/refund status from Cashfree. It checks order ID, amount and currency before changing local payment/refund state. Refund webhooks use Cashfree’s nested `data.refund.order_id` field. Provider-reported automatic refund notices are audited idempotently for seller review; they do not complete the app’s full-order refund state.
6. Use a Sandbox buyer/test payment method from Cashfree’s dashboard documentation. Confirm both the redirect-side server verification and a Cashfree webhook delivery in the provider dashboard before considering the external integration verified.

Official references: [Cashfree hosted redirect checkout](https://www.cashfree.com/docs/payments/online/web/redirect), [Create Order](https://www.cashfree.com/docs/api-reference/payments/latest/orders/create-order), [Get payments for an order](https://www.cashfree.com/docs/api-reference/payments/latest/payments/get-payments-for-an-order), [Webhook signatures](https://www.cashfree.com/docs/api-reference/webhooks/payloads-and-signatures), and [Create/Get refund](https://www.cashfree.com/docs/api-reference/payments/latest/refunds/create-refund).

### Checkout and retry behavior

The local order is created once with an `Idempotency-Key`. Cashfree checkout attempts are also recorded. A still-active Cashfree session is reused; a provider-reported expired/cancelled session gets a new, unique Cashfree order ID, up to five attempts. If session creation has an uncertain network result, the attempt remains reserved and the retry reuses the same Cashfree order ID rather than risking a second provider order. Payment status is separate from shipment and protection states. A browser redirect by itself never marks an order paid.

## WhatsApp configuration and handoff

Set `SELLER_WHATSAPP_NUMBER` in international digits-only format. The buyer sees the order ID, item names, quantities, total and tracking URL in a prefilled message. The app does not claim that a message was sent; the buyer has to open WhatsApp and press Send. Keep order detail/address sharing to the minimum needed for fulfillment.

## Admin operations

- Sign in at `/admin` using the password corresponding to `ADMIN_PASSWORD_HASH`.
- Review orders and their distinct payment, shipment and buyer-protection states.
- Create/copy a buyer checkout/tracking message, add a courier reference, explicitly record delivery, review disputes, request Cashfree refunds, and re-check provider refund status.
- Use Products & stock to add catalogue items or mark products unavailable. Product photos are currently replaced by putting genuine files in `public/img/` and referencing `/img/filename`; there is no browser upload feature.
- The event history records order, payment, delivery, buyer confirmation, dispute, refund and protection-eligibility events.

## Buyer protection, settlement and limitations

Cashfree payment collection is **not automatically escrow**. This application does not custody funds or provide legal escrow. Standard PG settlement to the merchant is governed by the merchant account and Cashfree’s policies. The app only records the seller’s 48-hour delivery protection workflow.

When the seller records delivery, the configured issue window starts. The buyer can explicitly confirm receipt (audited) and can raise a dispute during the window. If the buyer is inactive and no dispute is open when the window ends, the order becomes **`settlement_eligible` internally**. That status is only an operational reminder; in internal mode it does not stop Cashfree's normal merchant settlement, trigger a fund transfer, or mean a seller payout has completed. An open dispute blocks this eligibility transition. `settlement_status` cannot become `settled` without a Cashfree settlement ID/UTR or an explicit admin-entered manual payout reference.

Legacy rows previously marked `settled` by the old timer are migrated to internal eligibility and receive a history note. Legacy rows marked `refunded` without a stored provider reference become `refund_pending`/`unverified_legacy` until the seller checks Cashfree history. This avoids claiming that an unverified transfer/refund happened.

## Refund workflow

For a confirmed Cashfree payment, an authorized admin can request a **full** PG refund through Cashfree’s documented refund endpoint. The app records the provider refund ID/status and only reports `refunded` when Cashfree reports `SUCCESS`; pending/uncertain results remain pending and can be reconciled. A provider-confirmed `FAILED` or `CANCELLED` refund may be retried as a new audited request. If the API response is uncertain, do not retry blindly—reconcile it in Cashfree first to avoid a duplicate refund. The API call and refund feature still require the merchant account to support the configured Cashfree PG refund product. If that product is unavailable, the seller may use the Cashfree Dashboard manually, but this app deliberately does not mark a manual refund complete without provider confirmation/reference.

## Testing

```powershell
npm test
```

The suite uses a temporary SQLite DB and mocked Cashfree HTTP calls. It covers server startup, catalogue and order validation, idempotency, server pricing, uncertain/expired/active payment-session retry logic, signature verification, provider-side payment verification, payment/refund webhook handling, shipment/delivery, buyer confirmation, disputes, internal settlement eligibility, refund reconciliation/retry, admin authorization and SQLite integrity. A passing mock suite is not proof that the merchant’s live Sandbox keys/webhook URL have been configured correctly.

### Live verification scripts

With the store running (`npm run host:pc`), these check the real instance and the real Sandbox. They print PASS/FAIL lines only and never print passwords, hashes or API keys:

```powershell
node scripts/live-checks.js         # auth, webhook signature, rate/origin checks, secret leakage
node scripts/cashfree-probe.js      # validates Sandbox credentials without exposing them
node scripts/provider-checks.js     # notify/return URLs, duplicate webhook, refund reconcile
node scripts/protection-flow.js     # ship → deliver → confirm → dispute → close → refund
node scripts/admin-settings-check.js # SQLite integrity + admin settings endpoints
node scripts/event-counts.js <orderId>  # event trail counts for one order
```

Admin credentials for the local dashboard are written to the gitignored `ADMIN_LOGIN.local.txt` when the admin password is rotated (`node scripts/configure-pilot.js` also sets the seller WhatsApp number).

## Deployment and persistence

Use a Node host with a **persistent writable disk** (a small VPS or a managed Node service with an attached persistent volume). Set `DATABASE_PATH` to that mounted disk, set `PUBLIC_URL` to the public HTTPS URL, set `NODE_ENV=production`, and keep `CASHFREE_ENV=sandbox` until the Sandbox end-to-end check is complete. Ephemeral/serverless filesystems can lose the SQLite database and are not suitable unless a persistent disk is explicitly mounted. Back up the SQLite database and its WAL state using a SQLite-aware backup method (for example, SQLite’s online backup API or a clean shutdown plus a consistent backup); test restores. Restrict file access to the application account.

Production Cashfree mode requires explicitly setting `CASHFREE_ENV=production`, production credentials, and HTTPS `PUBLIC_URL`. Never copy Sandbox credentials into production. This repository has not been deployed or externally security-certified.

## Production-readiness checklist

- [ ] Replace sample illustrations with actual saree photos; verify catalogue claims/prices/availability. *(still outstanding — sample art is labelled in the UI)*
- [x] Set seller WhatsApp number and store identity; run a real buyer handoff test. *(number set and the encoded `wa.me` URL verified; no message was sent)*
- [x] Set a strong admin password hash and HTTPS-only host; test login/logout and backups. *(password rotated; login/logout/session invalidation re-tested; HTTPS provided by the tunnel; backups created at startup)*
- [x] Configure Cashfree Sandbox keys and public webhook URL; test hosted checkout, webhook, payment verification, expired-session retry and refund reconciliation in the merchant dashboard. *(done live: checkout, success/failure/pending payments, inbound + duplicate webhook, status refresh, refund request/reconcile)*
- [ ] Confirm Cashfree PG refund support and account configuration; confirm merchant settlement operations independently.
- [ ] Set persistent SQLite storage, backup schedule and restore test. Keep a single process per DB.
- [ ] Publish the seller’s clear delivery, returns, issue-window and inactivity policy. Obtain any legal/compliance review required for the business.
- [ ] Only after a deliberate readiness decision, change to production Cashfree credentials and `CASHFREE_ENV=production`.
