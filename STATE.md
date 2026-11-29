# Work state

Updated 2026-11-29 (live pilot verification pass).

- [VERIFIED] Store runs via `npm run host:pc`: Node v24.14.0, Express + SQLite, startup backup created, `PRAGMA integrity_check` = ok, 0 foreign-key violations. Live DB: 5 orders, 6 products.
- [VERIFIED] Public tunnel is live: `https://perspectives-science-connectors-railroad.trycloudflare.com`. `.env PUBLIC_URL` matches the running tunnel; Cashfree `notify_url`/`return_url` for new orders match it too.
- [VERIFIED] `SELLER_WHATSAPP_NUMBER=917982523582` set in `.env`; storefront contact link, order response and encoded `wa.me/917982523582?text=…` handoff all use it. Admin dashboard has a "Seller WhatsApp setup" field; save endpoint validated (200, short numbers 400). No WhatsApp message was sent.
- [VERIFIED] Admin password rotated this pass; previous hash could not be confirmed as undisclosed, so it was replaced. Login/logout/session invalidation re-tested live. New credentials are in the gitignored `ADMIN_LOGIN.local.txt` (not in this repo's history or any report).
- [VERIFIED] Security: `.env`, `data/`, admin credentials and host logs are gitignored; admin API returns 401 unauthenticated and 403 for cross-origin writes; order lookup needs the phone-suffix proof; unsigned/bad-signature/stale-timestamp webhooks return 401; correctly signed webhooks return 200; login throttled; no Cashfree credentials appear in any client response.
- [VERIFIED] `npm test`: **68 integration checks passed** (added a failed-payment refresh check). `node --check` passes on all app/test modules; `npm audit` reports 0 vulnerabilities.
- [VERIFIED] Live scripted checks: `scripts/live-checks.js` 27/27, `scripts/protection-flow.js` 20/20, `scripts/provider-checks.js` 8/8.
- [VERIFIED] Real Cashfree Sandbox: credentials accepted by the provider; hosted checkout redirects; two successful payments (order marked paid only after API confirmation), one failed payment (order shows `payment_status=failed`, retry available), one pending payment (stays awaiting payment).
- [VERIFIED] Inbound webhook delivery from Cashfree reached `/api/webhooks/cashfree` through the tunnel, was accepted twice and applied once (duplicate-idempotent). Webhook replay protection (10-minute timestamp window) added to `cashfree.js`.
- [VERIFIED] Buyer protection walk-through: ship → deliver → 48-hour window → buyer confirmation → dispute (holds eligibility, blocks further completion) → dispute close → refund requested. Provider refund currently `ONHOLD` in Sandbox; reconcile reports it truthfully. No escrow/release/simulated-money events exist anywhere.
- [ASSUMED] Quick-tunnel URLs change on every restart: orders created before a restart keep the old `notify_url`. Create demo orders after the final restart (the current running instance).
- [MANUAL ACTION REQUIRED] Replace sample artwork with genuine photos; publish delivery/returns policy; decide whether to keep the current admin password or set your own (`npm run admin:hash`).
- [CHEAPEST_NEXT_ACTION] Open `ADMIN_LOGIN.local.txt`, sign in at `/admin.html`, and run the first guided Sandbox purchase from the storefront URL below.
