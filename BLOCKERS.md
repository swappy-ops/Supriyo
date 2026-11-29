# Blockers and external verification

Updated 2026-11-29.

## Resolved this pass

- [RESOLVED] `.env` now exists with seller WhatsApp number (`917982523582`), rotated admin password hash, session secret and Cashfree Sandbox keys; all of `.env`, `data/`, `ADMIN_LOGIN.local.txt` and host logs are gitignored.
- [RESOLVED] Cloudflare quick tunnel is running; `PUBLIC_URL` matches the live tunnel and new Cashfree orders register the matching `notify_url`/`return_url`.
- [RESOLVED] Cashfree Sandbox credentials verified against the provider (accepted, not printed); real Sandbox checkout, success/failure/pending payments, inbound webhook delivery, duplicate webhook idempotency, status refresh and refund request/reconcile all exercised live.
- [RESOLVED] Seller-number configuration exists in the admin dashboard and was validated end to end.

## Remaining blockers

- [BLOCKER] **Quick-tunnel URL is ephemeral**: it changes whenever the host restarts, so webhook/return URLs of previously created orders go stale, and the Cashfree dashboard webhook (if configured manually) must be updated after each restart. Use a named Cloudflare tunnel or real hosting for a durable pilot.
- [BLOCKER] **Cashfree Dashboard-side settings** (webhook event selection, refund-event notifications, refund product entitlement for the account) need dashboard access; per-order `notify_url` delivery is proven, dashboard defaults are not. Sandbox refunds currently sit `ONHOLD` provider-side.
- [BLOCKER] Production (live-money) mode, persistent hosting, backups/restore test and HTTPS are not done; this PC is not a durable host for customer data.
- [MANUAL ACTION REQUIRED] Replace sample product artwork, confirm real catalogue stock/prices, and publish business/refund/delivery policy language before taking real orders.
- [MANUAL ACTION REQUIRED] Keep the admin password private: it lives only in the gitignored `ADMIN_LOGIN.local.txt`. Rotate it with `npm run admin:hash` if this machine or file is shared.

No blocking code issue remains for Sandbox operation. Real production payments, a durable public host, genuine product photography and published policies remain the blockers to taking real customer orders.
