# Phase boundaries

## Phase 1 / 1.1 / 1.2 — certified

- TypeScript Fastify app factory + startup
- React/Vite/Tailwind/shadcn-foundation UI shell
- Validated env config + authoritative Supabase identity map
- Health/readiness (foundation)
- Unified production build/serve
- Vitest + Playwright + ESLint + Prettier + CI workflow
- Dependency security clearance (0 npm audit findings at certification)
- Legacy V1 preserved (`npm start`)

## Phase 2 — this delivery

- Server-only Supabase + `pg` adapters
- Version-controlled SQL migrations (schema, RLS, storage)
- Core relational model for credentials/templates/assets/settings/audit
- Storage buckets `public-assets` / `private-assets`
- Readiness checks for database + storage when configured
- Guarded staging migration runner
- Explicit hosted staging integration test entrypoint

## Explicitly deferred (Phase 3+)

- Staff Auth / invitations / login UI / password recovery
- Credential CRUD, bulk issue, certificates rendering
- Public lookup/verification UI and approved public DB surfaces
- Email delivery
- Migration from GitHub `badge-data`
- Final Staff/Admin/public designs
- Analytics, backups UI
- Integration authentication
- Production Supabase migration cutover

## Known Phase 2 limitations

- V2 does not serve legacy credential pages.
- Platform readiness remains false until business APIs exist.
- Hosted staging migration/integration requires real staging credentials (not placeholders).
- Local Supabase CLI stack requires Docker (unavailable in some developer environments).
- `npm start` remains V1; V2 uses `npm run start:v2`.
