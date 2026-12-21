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

## Phase 3 — certified

- Supabase Auth staff login/logout with HttpOnly server sessions + CSRF
- Invitation-only staff accounts (Admin Portal Staff Accounts page)
- Password recovery / invite acceptance flows
- Guarded staging staff bootstrap script
- Hosted Auth identity-class + RLS tests (anon, no-profile, invited, disabled, active)
- Brevo REST authentication email (generateLink + app delivery; no Supabase Auth SMTP)
- Auth documentation (`engineering/AUTH.md`)

## Phase 4 — certified

- Legacy V1 → V2 migration engine (`apps/api/src/modules/migration/`): inventory, validate, plan, dry-run, apply, resume, verify
- Immutable hashed source snapshots; deterministic plans; idempotent and resumable imports with a per-record ledger
- Preservation of original ids, slugs, dates, statuses, verification hashes, recipient and template snapshots (`legacy_record`)
- Private, versioned preservation archives for deferred V1 data (email, logs, analytics, bulk jobs, backups); secrets redacted
- Guarded CLI (`npm run migrate:legacy`), staging-only, verified TLS; production-snapshot writes disabled
- PII-free certification reports, coverage matrix, legacy URL manifest for Phase 12
- Synthetic fixtures; offline + hosted synthetic certification
- Documentation: [MIGRATION.md](./MIGRATION.md)

Not done in Phase 4 (requires separate authorization or later phases): production snapshot export, real-data migration, cutover, live URL compatibility.

## Phase 5 — credential engine (final review complete; committed locally, awaiting owner certification)

- Core credential engine (`apps/api/src/modules/credentials/`): one authoritative issuance path, versioned authenticated staff API (`/api/v1/*`), Zod contracts in `shared/src/credentials.ts`
- Database-backed, concurrency-safe V1-format identifier allocation that never reuses deleted or reserved ids
- Idempotent issuance; recipients without accounts and without silent merges; issuance only from published template versions; certificate layout from the version or inherited from the organization default (V1 global template), with badge-only presentation preserved
- **First-class expiration** (typed columns, template policies, timezone and DST handling, computed validity in SQL and TypeScript, legacy expiration typing)
- Lifecycle matrix (revoke, delete, restore) and versioned corrections with optimistic concurrency, revision history, and preserved superseded artifacts
- Verification by id, slug, or digest with internal and public-safe representations (public form not served); historical digests are never reported as currently valid
- Registry with filters, six sorts, keyset pagination, and capped totals (all six sorts and query plans tested at 2,000+ synthetic rows)
- Audit trail and `credential_events` outbox (no consumers, no email)
- **Controlled migration conflict resolution** (`conflicts` / `resolve-conflicts`, synthetic-only): explicit confirmed decisions only, unresolved conflicts reported, cutover gate
- Eight owner-approved product policies (see CREDENTIAL_ENGINE.md) and the Phase 6 design handoff: [UI_UX_HANDOFF.md](./UI_UX_HANDOFF.md)
- Hosted synthetic certification and measurements; documentation: [CREDENTIAL_ENGINE.md](./CREDENTIAL_ENGINE.md)

Not done in Phase 5: any UI, public verification or artifact routes, award email, bulk issuance, template editor, certificate rendering, production data.

## Explicitly deferred (Phase 6+)

- Full UI/UX redesign, designed collaboratively with the owner from [UI_UX_HANDOFF.md](./UI_UX_HANDOFF.md) (Phase 6; not started)
- Template editor and expiration-policy authoring (Phase 9)
- Bulk issuance, including historical bulk job import (Phase 10)
- Public lookup/verification pages, legacy URL compatibility, and the mandatory portable-artifact privacy review (Phase 12)
- Award email delivery and import of preserved email templates, settings, and delivery history (Phase 13)
- Analytics, audit, error log, and backup history import or retirement decisions (Phase 14)
- Certificate rendering, external generator and widget integration authentication
- Production data export, final snapshot reconciliation, locally retained backup/restore procedure, and cutover (Phase 16, owner-authorized; release-blocking)

Each later phase must import its preserved legacy data before it is complete (see MIGRATION.md §14).

## Known Phase 3 limitations

- V2 does not serve legacy credential pages.
- Platform readiness (`platformReady`) remains false: the credential API exists but no staff or public interface uses it yet.
- Session refresh mutex and email send deduplication are **single-process** only.
- Hosting-provider access logs may still record raw URLs (outside application control).
- Invitation dialog focus-trap is a mandatory Phase 6 accessibility item.
- Public signup must also be disabled in the Supabase Auth dashboard (owner action).
- `npm start` remains V1; V2 uses `npm run start:v2`.
