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

## Phase 2 — certified

- Server-only Supabase + `pg` adapters
- Version-controlled SQL migrations (schema, RLS, storage)
- Core relational model for credentials/templates/assets/settings/audit
- Storage buckets `public-assets` / `private-assets`
- Readiness checks for database + storage when configured
- Guarded staging migration runner
- Explicit hosted staging integration test entrypoint
- Verified TLS with pinned Supabase CA

## Phase 3 — this delivery

- Supabase Auth staff login/logout with HttpOnly server sessions + CSRF
- Invitation-only staff accounts (Admin Portal Staff Accounts page)
- Password recovery / invite acceptance flows
- Guarded staging staff bootstrap script
- Hosted Auth identity-class + RLS tests (anon, no-profile, invited, disabled, active)
- Brevo REST authentication email (generateLink + app delivery; no Supabase Auth SMTP)
- Auth documentation (`engineering/AUTH.md`)

## Explicitly deferred (Phase 4+)

- Credential CRUD, bulk issue, certificates rendering
- Public lookup/verification UI and approved public DB surfaces
- Credential award email delivery
- Migration from GitHub `badge-data`
- Final Staff/Admin/public designs
- Analytics, backups UI
- Integration authentication
- Production Supabase migration cutover

## Known Phase 3 limitations

- V2 does not serve legacy credential pages.
- Platform readiness remains false until credential business APIs exist.
- Session refresh mutex and email send deduplication are **single-process** only.
- Hosting-provider access logs may still record raw URLs (outside application control).
- Invitation dialog focus-trap is a mandatory Phase 6 accessibility item.
- Public signup must also be disabled in the Supabase Auth dashboard (owner action).
- `npm start` remains V1; V2 uses `npm run start:v2`.
