# Test results

Latest run: 2026-11-29

- [VERIFIED] `npm ci` — installed 105 packages; audit found 0 vulnerabilities. Existing `prebuild-install` dependency emitted a deprecation notice.
- [VERIFIED] `node --check server.js`, `db.js`, `cashfree.js`, `password.js`, and `test.js` — passed.
- [VERIFIED] `npm test` — **61 integration checks passed**.
- [VERIFIED] `npm audit` — 0 vulnerabilities.
- [VERIFIED] Tests run with temporary SQLite storage and mocked Cashfree requests; they exercise startup/routes, catalogue and input validation, stock and idempotency, price integrity, checkout creation/recovery/retries, server-side payment verification, invalid webhook signatures, duplicate payments, exact amount/currency checks, refund and auto-refund webhook shapes, refund reconciliation/retry/no-downgrade, tracking privacy, shipment/delivery, buyer confirmation, disputes, internal eligibility, admin authentication/CSRF/logout, product validation, SQLite integrity and legacy migrations.

## Not verified externally

- [IMPLEMENTED BUT UNVERIFIED] Cashfree Sandbox checkout/API calls, webhook delivery/version setup, merchant refund entitlement and actual refund state.
- [IMPLEMENTED BUT UNVERIFIED] Real browser checkout, WhatsApp app handoff, mobile-device rendering and courier operation.
- [BLOCKER] Live provider checks require Sandbox credentials and a public HTTPS callback URL. Tests use mocks and do not establish real provider compatibility.

No deployment, real payment, escrow, fund custody or settlement action was performed.
