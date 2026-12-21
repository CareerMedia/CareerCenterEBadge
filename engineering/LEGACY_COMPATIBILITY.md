# Legacy compatibility strategy

## Preserved in repository

All V1 sources remain available for migration analysis:

- `server.js`, `lib/**`, `admin/**`, `docs/**`, `data/**`, `build-site.js`, legacy scripts

## Public contracts to preserve in later phases

| Contract                                                            | Phase 1 status                                                                                  |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `GET /healthz`                                                      | Implemented on V2 (liveness)                                                                    |
| `GET /readyz`                                                       | New V2 readiness endpoint                                                                       |
| `/badges/:slug/`                                                    | Deferred (not stubbed with fake success)                                                        |
| `/lookup/`                                                          | Deferred                                                                                        |
| `/generator/`, `/generator/:id/`                                    | Deferred                                                                                        |
| `/widget/`, `/widget/:id/`                                          | Deferred                                                                                        |
| `/generate` → `/generator/`                                         | Deferred                                                                                        |
| Artifact names `details.json`, `open-badge.json`, `credential.json` | Generated and stored with V1 builders (Phase 5); not served (Phase 12)                          |
| Asset URL patterns under `/assets/`                                 | Deferred                                                                                        |
| External widget issue API                                           | Deferred; V2 returns **501** on `POST /api/public/issue` so it cannot silently mint credentials |

## Data compatibility (Phase 4)

The migration engine ([MIGRATION.md](./MIGRATION.md)) preserves, per credential, the original id, slug, `/badges/<slug>/` path, issue date, status, verification hash, issue-time recipient/template snapshots, and every other original field (`legacy_record`), and stores V1-identical portable artifacts. Verification is **record-level only**; no route above is served or certified yet. `plan` writes a private legacy URL manifest that Phase 12 must use for route-parity tests.

## Credential compatibility (Phase 5)

- **Identifiers and slugs.** V2 issues ids in the V1 format `${PREFIX}-YYYYMMDD-NNNN` (prefix from the migrated `credentialPrefix`) and slugs with V1 `buildBadgeSlug`. Migrated ids and slugs are never changed or reused; deleted and reserved ids are skipped.
- **Record shape.** V2-issued credentials store a V1-shaped issue record, so the ported V1 builders produce `details.json`, `open-badge.json`, and `credential.json` for them exactly as for migrated records. Expiring credentials add `validUntil`.
- **Verification hash.** V2 computes the V1 `buildVerificationHash` digest at issuance and after each correction. Original, current, and superseded digests all still verify. It is an integrity digest, not a digital signature.
- **Expiration.** V1 always wrote `neverExpires: true`. Legacy expiration values, if any exist in production, are typed by explicit rules and never assumed favorable (see MIGRATION.md §3).
- **Certificate layouts.** As in V1, a template uses its own layout when it has one and otherwise inherits the global (organization default) certificate layout, with the template's background taking precedence. Badge-only presentation (`verificationSections.certificate = false`) is preserved in every snapshot. Each V2 credential records which layout it was issued with (`issue_record._v2.certificateLayout`).
- **Verification of historical digests.** V1 had no corrections, so every V1 digest is current until a V2 correction. After a correction, older digests still resolve but report `superseded` (or the current negative outcome), never `valid`.
- **Behavior V1 never had.** Revocation, restoration, corrections, and expiration exist only in V2. V1 has no code path that revokes or edits, so a V2 change to a migrated record cannot be represented in V1; conflict resolution keeps the V2 value for those cases.

V1 pages are not restored inside V2. No route above is served yet.

## Compatibility approach (future)

1. Keep pathnames stable on the public origin.
2. Serve verification pages from V2 using preserved slug/ID data after migration.
3. Provide authorized integration credentials for widgets (see EXTERNAL_INTEGRATIONS.md).
4. Optionally reverse-proxy selected V1 paths during dual-run — not implemented in Phase 1.

Phase 1 intentionally does **not** register nonfunctional compatibility routes that return 200 success.
