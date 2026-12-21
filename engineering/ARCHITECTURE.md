# V2 architecture

## Deployable shape

Single Node.js 22 process per environment (Render free web service):

1. Vite builds the React SPA into `apps/web/dist` (copied to `dist/web` at build time).
2. `esbuild` bundles the Fastify API + shared config into `dist/v2-server.cjs` (CJS), preserving V1 CommonJS `server.js` at the repo root.
3. `npm run start:v2` serves API + static SPA from one origin.

Legacy V1 remains startable via `npm run legacy:start` and must not be invoked by the V2 process.

## Repository layout

```text
apps/api/          Fastify backend (app factory + process entry)
apps/web/          React + Vite + Tailwind frontend
shared/src/        Shared Zod config, errors, API contracts (credentials.ts)
engineering/       Engineering docs (this folder)
supabase/          Forward-only SQL migrations (Phase 2+)
e2e/               Playwright tests
.github/workflows  CI (validate only; no deploy)
server.js + lib/   Legacy V1 (preserved)
```

## Module boundaries (planned, not stubbed)

| Domain                   | Future home                                                                         | Phase                                           |
| ------------------------ | ----------------------------------------------------------------------------------- | ----------------------------------------------- |
| Config / isolation       | `shared` + `apps/api/src/config`                                                    | 1 (done)                                        |
| Health / readiness       | `apps/api/src/routes/health.ts`                                                     | 1 (done)                                        |
| Auth / staff             | `apps/api/src/modules/auth`, `staff`                                                | Phase 3 (implemented; see AUTH.md)              |
| Credentials              | `apps/api/src/modules/credentials`                                                  | Phase 5 (implemented; see CREDENTIAL_ENGINE.md) |
| Templates / certificates | `apps/api/src/modules/credentials/templates.ts` (resolution and publish primitives) | Phase 5 primitives; editor Phase 9              |
| Bulk jobs                | `apps/api/src/modules/jobs`                                                         | Phase 10 (calls `issueCredential`)              |
| Email outbox             | `credential_events` (outbox table); sender in `apps/api/src/modules/email`          | Phase 5 outbox; delivery Phase 13               |
| Integrations             | `apps/api/src/modules/integrations`                                                 | later                                           |
| Analytics / audit        | `apps/api/src/modules/analytics`                                                    | later                                           |
| Migration                | `apps/api/src/modules/migration`                                                    | Phase 4 (implemented; see MIGRATION.md)         |

Empty domain folders are intentionally **not** created in Phase 1.

## Backend principles

- `buildApp(config)` is testable without listening.
- `index.ts` owns process lifecycle and graceful shutdown.
- Validation via Zod for environment and for every request (`.strict()` schemas in `shared/src`).
- Structured logging (Pino via Fastify) with secret redaction.
- No unauthenticated credential mutation endpoints. Credential routes require an active staff session; mutations also require CSRF.
- One transaction per business operation; the database enforces lifecycle, immutability, and history invariants with triggers, so application bugs fail closed.
- No Redis, worker service, or queue: durable domain events are rows in `credential_events` (transactional outbox), and expiration is computed at read time.

## Frontend principles

- React Router SPA with error boundary and 404.
- Design tokens include CSUN accent `#d22030`.
- shadcn/ui-compatible `components/ui` foundation (Button starter).
- Phase 1 screens are explicitly labeled development-only.
