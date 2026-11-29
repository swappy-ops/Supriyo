# Decisions

- [VERIFIED] Preserve the existing Express + better-sqlite3 project and keep dependencies minimal.
- [VERIFIED] Use Cashfree PG hosted checkout via Create Order + payment session, not Payment Links. API version `2026-01-01` was checked against current official Cashfree docs.
- [VERIFIED] Keep server pricing authoritative; use a client idempotency key and immutable order-line snapshots.
- [VERIFIED] Track Cashfree checkout attempts separately so an active session is reused and an expired session receives a unique retry order ID.
- [VERIFIED] Separate payment, shipment and buyer-protection states. Delivery must be explicitly recorded by the seller; buyer confirmation is an auditable action.
- [VERIFIED] Buyer inactivity after the disclosed issue window only permits internal `settlement_eligible`; no simulated or automatic fund transfer exists.
- [VERIFIED] Refund state becomes `refunded` only after Cashfree reports `SUCCESS`; manual Dashboard work is not represented as completed without provider confirmation.
- [VERIFIED] An uncertain Create Order response reuses its same provider order ID; a failed/cancelled refund may be retried with a new request ID, while an uncertain refund must be reconciled first.
- [VERIFIED] Auto-refund webhook notices are logged once as provider events; they do not alter full-order refund state without a matching, verified refund record.
- [VERIFIED] Use scrypt password hash and process-local HttpOnly/SameSite admin sessions rather than introducing a session-store dependency. Restart requires admin login again.
- [ASSUMED] The store sells in India, so INR amounts, 10-digit Indian mobile numbers and a country-code-prefixed WhatsApp destination are appropriate.
- [ASSUMED] A boolean available/unavailable catalogue is enough for this pilot; counted inventory reservation is not available in the original schema.
- [BLOCKER] Actual Cashfree merchant feature entitlement, credentials and Sandbox webhook reachability cannot be verified offline.
- [ASSUMED] Boolean stock availability is adequate for a pilot; the catalogue has no per-variant inventory counts or reservation system.
