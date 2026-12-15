# Supabase (Phase 2)

Version-controlled SQL migrations and storage configuration for E-Badges V2.

## Layout

- `migrations/` — ordered Phase 2 SQL (extensions, schema, RLS, storage)
- No dashboard-only schema changes. All durable DDL belongs here.

## Applying to staging

1. Confirm `.env` points at staging (`jyvklvmenumhirelgszb`) with real credentials (not `YOUR_*` placeholders).
2. Prefer Session Pooler for `DATABASE_URL`; set `DATABASE_URL_MIGRATE` to the direct DB URL if DDL via pooler fails.
3. Dry-run: `npm run db:migrate:staging:dry-run`
4. Apply: `npm run db:migrate:staging`

Production migration execution is prohibited by the guarded runner until a separately authorized cutover.

## Explicitly out of scope here

Credential issuance, staff login UI, public verification APIs, and legacy `badge-data` import.
