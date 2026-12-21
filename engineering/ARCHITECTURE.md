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
shared/src/        Shared Zod config, errors, future contracts
engineering/       Engineering docs (this folder)
supabase/          Reserved for Phase 2+ SQL migrations (none in Phase 1)
e2e/               Playwright tests
.github/workflows  CI (validate only; no deploy)
server.js + lib/   Legacy V1 (preserved)
```

## Module boundaries (planned, not stubbed)

| Domain                   | Future home                         | Phase                                   |
| ------------------------ | ----------------------------------- | --------------------------------------- |
| Config / isolation       | `shared` + `apps/api/src/config`    | 1 (done)                                |
| Health / readiness       | `apps/api/src/routes/health.ts`     | 1 (done)                                |
| Auth / staff             | `apps/api/src/modules/auth`         | 2+                                      |
| Credentials              | `apps/api/src/modules/credentials`  | 3+                                      |
| Templates / certificates | `apps/api/src/modules/templates`    | 3+                                      |
| Bulk jobs                | `apps/api/src/modules/jobs`         | 3+                                      |
| Email outbox             | `apps/api/src/modules/email`        | 3+                                      |
| Integrations             | `apps/api/src/modules/integrations` | later                                   |
| Analytics / audit        | `apps/api/src/modules/analytics`    | later                                   |
| Migration                | `apps/api/src/modules/migration`    | Phase 4 (implemented; see MIGRATION.md) |

Empty domain folders are intentionally **not** created in Phase 1.

## Backend principles

- `buildApp(config)` is testable without listening.
- `index.ts` owns process lifecycle and graceful shutdown.
- Validation via Zod for environment (request schemas arrive with feature modules).
- Structured logging (Pino via Fastify) with secret redaction.
- No unauthenticated credential mutation endpoints.

## Frontend principles

- React Router SPA with error boundary and 404.
- Design tokens include CSUN accent `#d22030`.
- shadcn/ui-compatible `components/ui` foundation (Button starter).
- Phase 1 screens are explicitly labeled development-only.
