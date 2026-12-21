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
| Artifact names `details.json`, `open-badge.json`, `credential.json` | Deferred                                                                                        |
| Asset URL patterns under `/assets/`                                 | Deferred                                                                                        |
| External widget issue API                                           | Deferred; V2 returns **501** on `POST /api/public/issue` so it cannot silently mint credentials |

## Data compatibility (Phase 4)

The migration engine ([MIGRATION.md](./MIGRATION.md)) preserves, per credential, the original id, slug, `/badges/<slug>/` path, issue date, status, verification hash, issue-time recipient/template snapshots, and every other original field (`legacy_record`), and stores V1-identical portable artifacts. Verification is **record-level only**; no route above is served or certified yet. `plan` writes a private legacy URL manifest that Phase 12 must use for route-parity tests.

## Compatibility approach (future)

1. Keep pathnames stable on the public origin.
2. Serve verification pages from V2 using preserved slug/ID data after migration.
3. Provide authorized integration credentials for widgets (see EXTERNAL_INTEGRATIONS.md).
4. Optionally reverse-proxy selected V1 paths during dual-run — not implemented in Phase 1.

Phase 1 intentionally does **not** register nonfunctional compatibility routes that return 200 success.
