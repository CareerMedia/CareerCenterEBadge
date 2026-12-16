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

**Phase 3 status:** staff authentication and account management on the certified Phase 1–2 foundation. Credential issuance and public verification remain deferred.
