# Blockers and external verification

- [BLOCKER] No Cashfree Sandbox App ID/Secret was provided or used. Local test provider responses are mocks only.
- [BLOCKER] Cashfree cannot call `localhost`; webhook verification requires a publicly reachable HTTPS deployment/tunnel.
- [BLOCKER] Merchant must confirm PG refund API availability/approval in the Cashfree account.
- [BLOCKER] No approved provider settlement/conditional release mechanism is configured. `settlement_eligible` is internal-only; this product is not escrow.
- [BLOCKER] The current PC has no `.env`, public host/deployment account, Cloudflare Tunnel/ngrok executable, Cashfree credentials, or configured seller WhatsApp number. A temporary Quick Tunnel is a development preview only, not a durable production host for customer details.
- [MANUAL ACTION REQUIRED] WhatsApp Web opened to its QR login page in the shared browser tab; the owner must scan it before any message can be sent. No message has been sent.
- [MANUAL ACTION REQUIRED] Store owner must generate/set admin password hash, set seller WhatsApp number/store profile, replace sample product artwork, confirm actual catalogue stock/prices, and supply public business/policy language.
- [MANUAL ACTION REQUIRED] Production host must have persistent disk for SQLite, a backup plan, restore test and HTTPS.

No blocking code issue remains for local mocked operation. Real Cashfree behavior and a persistent public host are blockers to actual customer checkout. Seller photos, policies and WhatsApp access must be confirmed before taking real orders.
