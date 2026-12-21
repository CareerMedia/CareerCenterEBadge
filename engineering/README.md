# Engineering documentation (V2)

This folder documents the V2 modular monolith. The legacy V1 application remains at the repository root (`server.js`, `lib/`, `admin/`, `docs/`, `data/`) and is **not** deleted.

| Document                                               | Purpose                                                     |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| [ARCHITECTURE.md](./ARCHITECTURE.md)                   | V2 structure and module boundaries                          |
| [LOCAL_DEVELOPMENT.md](./LOCAL_DEVELOPMENT.md)         | Local run, test, and build                                  |
| [ENVIRONMENT.md](./ENVIRONMENT.md)                     | Environment contract and isolation                          |
| [RENDER.md](./RENDER.md)                               | Render build/start commands (do not apply until authorized) |
| [LEGACY_COMPATIBILITY.md](./LEGACY_COMPATIBILITY.md)   | URL/API preservation plan                                   |
| [EXTERNAL_INTEGRATIONS.md](./EXTERNAL_INTEGRATIONS.md) | Future widget/integration auth requirements                 |
| [PHASE_BOUNDARIES.md](./PHASE_BOUNDARIES.md)           | What Phase 1 includes vs later phases                       |
| [SECRETS.md](./SECRETS.md)                             | Secret handling rules                                       |
| [DEPENDENCY_AUDIT.md](./DEPENDENCY_AUDIT.md)           | Phase 1.2 dependency security clearance                     |
| [DATABASE.md](./DATABASE.md)                           | Phase 2 Supabase schema, RLS, storage, migrations           |
| [AUTH.md](./AUTH.md)                                   | Phase 3 Auth sessions, staff lifecycle, email limits        |
| [MIGRATION.md](./MIGRATION.md)                         | Phase 4 legacy data migration engine, coverage matrix       |
| [CREDENTIAL_ENGINE.md](./CREDENTIAL_ENGINE.md)         | Phase 5 credential engine, API, owner-approved policies     |
| [UI_UX_HANDOFF.md](./UI_UX_HANDOFF.md)                 | Phase 6 design input: V1 workflows, capabilities, gaps      |

**Phase 5 status:** the core credential engine (issuance, lifecycle, corrections, expiration, verification, registry, conflict resolution) is implemented behind the authenticated staff API and certified on synthetic data against staging; the final review is complete and Phase 6 awaits owner approval of the certification report. No production data has been exported or migrated. There is no credential UI, public verification, or email yet.
