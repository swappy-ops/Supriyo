# Savepoints

- [SAVEPOINT] **S1 — Audit complete:** original routes, storage, Cashfree integration, browser flows, tests, env/docs and image assets inspected. Findings captured in `AUDIT.md`.
- [SAVEPOINT] **S2 — Core safety:** SQLite additive schema/migrations; payment, shipment and buyer-protection states; idempotent orders; scrypt admin auth; raw webhook signature/API verification; settlement claims removed.
- [SAVEPOINT] **S3 — Customer/admin flow:** responsive storefront/cart, WhatsApp click-to-send, hosted Cashfree checkout and retries, tracking, buyer confirmation/dispute, admin shipping/refund workflow.
- [SAVEPOINT] **S4 — Verification:** 61 local HTTP integration checks pass with Cashfree mocked; migration preservation and npm lockfile updated.
- [SAVEPOINT] **S5 — Documentation:** audit, implementation status, run/deploy, limitations, blockers and manual actions documented.
- [SAVEPOINT] **S6 — Final hardening:** uncertain checkout retries reuse the same provider order ID; nested/automatic refund webhooks are handled; stock and state transitions are conditionally persisted; stale refund downgrades are prevented. Final local mocked suite passes 61 checks.

Remaining savepoint is external: run a real Cashfree Sandbox transaction and webhook/refund using merchant credentials and public HTTPS, then update `IMPLEMENTATION_STATUS.md` and this file with actual evidence.

- [BLOCKER] **Launch check:** no deployment/hosting account, public URL, seller WhatsApp number, Cashfree credentials, or `.env` exists on the current PC. WhatsApp Web is at QR login in the shared tab; no contact was messaged. Do not use a temporary development tunnel for actual customer PII.
