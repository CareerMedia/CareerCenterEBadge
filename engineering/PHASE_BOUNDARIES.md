# Phase boundaries

## Phase 1 (this delivery) — implemented

- TypeScript Fastify app factory + startup
- React/Vite/Tailwind/shadcn-foundation UI shell
- Validated env config + staging isolation guards
- Health/readiness
- Unified production build/serve
- Vitest + Playwright + ESLint + Prettier + CI workflow
- Engineering documentation
- Legacy V1 preserved

## Explicitly deferred

- Supabase schema, RLS, storage, real connections
- Staff Auth / invitations
- Credential CRUD, bulk issue, certificates
- Public lookup/verification UI
- Email delivery
- Migration from `badge-data`
- Final Staff/Admin/public designs
- Analytics, backups UI
- Integration authentication

## Known Phase 1 limitations

- V2 does not serve legacy credential pages.
- V2 does not connect to Supabase.
- `npm start` remains V1 for existing Render services; V2 uses `npm run start:v2` (documented in RENDER.md).
