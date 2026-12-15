# Future external integration requirements

External widgets are actively used in V1 via public generator/widget pages and `POST /api/public/issue`.

## Requirements for V2 (not implemented in Phase 1)

1. **Integration registration** — named integrations with metadata and owners.
2. **Server-to-server authentication** — signed requests or short-lived tokens; not long-lived secrets in browser bundles.
3. **Key rotation and revocation** — multiple active keys, instant revoke.
4. **Template-level issuance restrictions** — integrations may only issue allowed template IDs.
5. **Embedded widget authorization** — widgets obtain constrained session/nonce from a backend they control, then call V2.
6. **Origin / embedding controls** — allowlisted parent origins for embed; defense in depth, not sole auth.
7. **Rate limiting** — per integration and per IP.
8. **Replay protection** — nonce/timestamp windows for signed requests.
9. **Idempotency keys** — prevent duplicate credentials on retries.
10. **Activity logs + audit attribution** — every issued credential records integration identity.
11. **Legacy compatibility** — migration path for existing embeds without breaking recipient UX.

## Explicit non-assumptions

CORS, Origin headers, CAPTCHA, or rate limits alone do **not** authorize official credential issuance.
