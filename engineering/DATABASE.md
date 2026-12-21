# Database & storage foundation (Phase 2) — architecture and certification record

## Authoritative projects

| Environment | Project ref            | API URL                                    |
| ----------- | ---------------------- | ------------------------------------------ |
| Staging     | `jyvklvmenumhirelgszb` | `https://jyvklvmenumhirelgszb.supabase.co` |
| Production  | `zgyvplvtiqzaqvqckecu` | `https://zgyvplvtiqzaqvqckecu.supabase.co` |

Source of truth: `shared/src/supabase-projects.ts`. Runtime env cannot remapped these identities.

Phase 2 authorizes **staging only** for hosted apply and integration tests. Production schema apply is out of scope.

## Connection architecture

| Client                         | Purpose                                       | Secrets               |
| ------------------------------ | --------------------------------------------- | --------------------- |
| Service Supabase JS client     | Privileged server operations / storage        | `SUPABASE_SECRET_KEY` |
| Publishable Supabase JS client | Anon/authenticated PostgREST simulation       | publishable only      |
| `pg` Pool (max 3)              | Transactional SQL, readiness, migrations      | `DATABASE_URL`        |
| `DATABASE_URL_MIGRATE` (opt.)  | Direct DB URL for DDL if pooler is unsuitable | migrate-only          |

- Server-only modules: `apps/api/src/infra/supabase/`.
- No privileged client is imported by `apps/web`.
- Prefer Supabase **Session Pooler** (`postgres.<ref>@*.pooler.supabase.com`) for Render IPv4.
- Typed row shapes: `apps/api/src/infra/supabase/types.ts` (hand-maintained; no codegen in Phase 2).

### Database TLS (verified)

Hosted Postgres/pooler certificates chain to **Supabase Root 2021 CA**, which is not in Node’s default trust store. Without that CA, Node reports `self-signed certificate in certificate chain`. Live chain evidence against staging pooler `aws-2-us-east-1.pooler.supabase.com`:

1. Leaf `CN=*.pooler.supabase.com` (O=Supabase Inc)
2. Intermediate `CN=Supabase Intermediate 2021 CA`
3. Root `CN=Supabase Root 2021 CA` (self-signed), SHA-256  
   `80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA`

This matches the official download  
`https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt`  
(also mirrored at `certs/supabase-prod-ca-2021.crt` and embedded in `supabase-root-ca.ts`).

**Policy:**

| Mode                              | When                                      | Behavior                                                                        |
| --------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------- |
| `verified` (default)              | All environments                          | `rejectUnauthorized: true` + pinned Supabase CA                                 |
| `insecure_uncertified_local_only` | `APP_ENV=local\|test` only, explicit flag | `rejectUnauthorized: false` — **uncertified**, not used by hosted tests         |
| Forbidden                         | `APP_ENV=staging\|production`             | `DATABASE_SSL_REJECT_UNAUTHORIZED=false` rejected at config parse and pool init |

Do **not** set `NODE_TLS_REJECT_UNAUTHORIZED=0`. Optional ops aid: `NODE_EXTRA_CA_CERTS=certs/supabase-prod-ca-2021.crt` (process-start only). Optional CA path override: `DATABASE_SSL_CA_FILE` (must match pinned fingerprint).

## Migrations

Version-controlled SQL: `supabase/migrations/`.

| Filename                                                                          | Purpose                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `20261215120000_phase2_extensions.sql`                                            | `pgcrypto`; `app_schema_meta` singleton (`phase=2`, `schema_version=phase2-20261215`)                                                                                                                                                                                                          |
| `20261215120100_phase2_core_schema.sql`                                           | Application tables, constraints, indexes, immutability triggers                                                                                                                                                                                                                                |
| `20261215120200_phase2_rls_grants.sql`                                            | `is_staff()`, FORCE RLS, grants, table policies                                                                                                                                                                                                                                                |
| `20261215120300_phase2_storage.sql`                                               | `public-assets` / `private-assets` buckets + storage.object policies                                                                                                                                                                                                                           |
| `20261215140000_phase3_staff_auth.sql` / `…140100_phase3_service_role_grants.sql` | Phase 3 staff auth (see [AUTH.md](./AUTH.md))                                                                                                                                                                                                                                                  |
| `20261221120000_phase4_legacy_migration.sql`                                      | Phase 4: relaxed credential id format, `credentials.legacy_record`, `legacy_record` immutability, `legacy_migration_runs` / `legacy_migration_records` (RLS forced, staff read, service-role write)                                                                                            |
| `20261221120100_phase4_migration_records_key_fix.sql`                             | Forward fix: `legacy_migration_records.source_key` check rewritten as `length between 1 and 256` + character class (PostgreSQL regex bounds cannot exceed 255)                                                                                                                                 |
| `20261221150000_phase5_credential_engine.sql`                                     | Phase 5: typed expiration, effective (corrected) representation, `row_version`, lifecycle bookkeeping on `credentials`; seven credential engine tables; validity and effective-state functions; lifecycle, revision, artifact, and reservation triggers; write revocation from `authenticated` |
| `20261221150100_phase5_revision_hash_index.sql`                                   | Phase 5: expression index on `credential_revisions.effective_state ->> 'verificationHash'` (superseded-digest verification lookups)                                                                                                                                                            |

Phases 4 and 5 do not change `app_schema_meta` (still `phase2-20261215`). Staging has all 10 migrations applied. See [MIGRATION.md](./MIGRATION.md) and [CREDENTIAL_ENGINE.md](./CREDENTIAL_ENGINE.md).

Guarded commands:

```bash
npm run db:migrate:staging:dry-run
npm run db:migrate:staging
```

Applied versions are recorded in `public.app_migration_history` (created by the migrator if needed). Guarantees: rejects production identity and `APP_ENV=production`; does not auto-run on ordinary startup; does not reset/truncate hosted databases.

## Application tables (12 + 2 Phase 4 migration tables + 7 Phase 5 credential engine tables) and purposes

| Table                                | Purpose                                                                             |
| ------------------------------------ | ----------------------------------------------------------------------------------- |
| `app_schema_meta`                    | Singleton readiness marker (`phase`, `schema_version`)                              |
| `app_migration_history`              | Applied migration versions/filenames                                                |
| `staff_profiles`                     | Active staff linked to `auth.users` (`id = auth.uid()`)                             |
| `recipients`                         | Award recipients; email is **not** a unique identity key                            |
| `assets`                             | Metadata for objects in storage buckets                                             |
| `certificate_layouts`                | Certificate visual layout JSON (coords/fonts/colors)                                |
| `badge_templates`                    | Template catalog (`draft` / `published` / `archived`)                               |
| `badge_template_versions`            | Immutable published snapshots referenced by credentials                             |
| `credentials`                        | Issued credentials (V1 id/slug/issuance semantics)                                  |
| `credential_artifacts`               | Portable JSON artifacts per credential                                              |
| `app_settings`                       | Non-secret JSON settings (secret keys forbidden by check)                           |
| `audit_logs`                         | Append-oriented operational audit events                                            |
| `legacy_migration_runs`              | Phase 4: one row per migration apply run (ids/hashes only)                          |
| `legacy_migration_records`           | Phase 4: per-record outcome ledger for each run                                     |
| `credential_identifier_reservations` | Phase 5: ids (and slugs) that must never be issued; immutable                       |
| `credential_identifier_counters`     | Phase 5: per `PREFIX-YYYYMMDD-` stem high-water mark (row-locked during allocation) |
| `credential_revisions`               | Phase 5: append-only correction history (previous and effective state)              |
| `credential_events`                  | Phase 5: append-only lifecycle events; transactional outbox for later phases        |
| `credential_issuance_requests`       | Phase 5: idempotency key → request hash → credential                                |
| `credential_artifact_revisions`      | Phase 5: immutable copies of artifacts superseded by corrections                    |
| `legacy_conflict_resolutions`        | Phase 5: append-only migration conflict decisions                                   |

### Entity relationships (summary)

```
auth.users 1—0..1 staff_profiles
recipients 1—* credentials
badge_templates 1—* badge_template_versions
badge_templates 0..1—0..1 badge_template_versions (current_published_version_id)
certificate_layouts 1—* badge_template_versions
assets 1—* certificate_layouts (optional background)
badge_template_versions 1—* credentials
credentials 1—* credential_artifacts
credentials 1—* credential_revisions / credential_events / credential_artifact_revisions (cascade)
credentials 1—0..1 credential_issuance_requests
staff_profiles 1—* credentials (issued_by_staff_id), revisions, events, issuance requests, conflict resolutions (restrict)
staff_profiles 1—* audit_logs (optional actor)
```

### Notable constraints and indexes

- Credential id: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` since Phase 4 (Phase 2 used `^[A-Z][A-Z0-9]*-[0-9]{8}-[0-9]{4}$`, which rejected ids V1 can legitimately hold); unique slug; soft-delete → `identifier_reserved` (IDs never reused).
- `credentials.legacy_record` (Phase 4): original V1 fields without a dedicated column; JSON object; immutable once set; never public.
- `credentials.never_expires` default `true`; `issuance_source` in (`admin`,`public`,`bulk`,`migration`) or null.
- Phase 5 expiration: `expiration_kind` in (`none`,`date`,`timestamp`,`unresolved`) with a per-kind column shape check; `never_expires = (expiration_kind = 'none')`; date expirations not before the effective issue date; `expires_at` for date expirations derived by trigger (start of the next day in `expiration_timezone`). Pre-Phase-5 rows were backfilled as `none`, or `unresolved` when `never_expires` was false.
- Phase 5 attribution: V2-issued rows (no `legacy_record`) require `issue_record` and `issued_by_staff_id`.
- Phase 5 indexes: id pattern, effective issue date, issued-at, template + issue date, `expires_at`, effective email and name, original and current digests, deleted-at, revision digest expression index.
- Functions: `credential_effective_state(credentials)` (canonical correctable state) and `credential_effective_validity(...)` (computed validity, mirrored in TypeScript).
- Recipients: index on `email_normalized` only — **no unique email constraint**.
- Unique `(bucket, object_path)` on assets; unique `(template_id, version_number)`; unique `(credential_id, artifact_kind)`.
- `app_settings` rejects secret-like keys via check constraint.

## Historical immutability

| Control                                             | Behavior                                                                                                                                                                                                 |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `badge_template_versions` trigger                   | Published rows cannot be updated or deleted; referenced drafts cannot be deleted                                                                                                                         |
| `certificate_layouts` trigger                       | Layouts referenced by **published** template versions cannot be mutated/deleted                                                                                                                          |
| `credentials` trigger                               | `id`, `slug`, `issue_date`, snapshots, `template_version_id` immutable; `legacy_record` immutable once non-null (Phase 4)                                                                                |
| `credentials_guard_update` (Phase 5)                | Provenance, attribution, original digest, and `issue_record` immutable; lifecycle transition matrix; effective fields change only with `current_revision + 1`; `row_version` incremented on every update |
| `credentials_revision_recorded` (Phase 5, deferred) | A committed correction must have its matching `credential_revisions` row                                                                                                                                 |
| History tables (Phase 5)                            | `credential_revisions`, `credential_events`, `credential_artifact_revisions` reject updates, and deletes while the credential exists                                                                     |
| `credential_artifacts` (Phase 5)                    | Replacement only for a newer revision after the old content is copied to `credential_artifact_revisions`                                                                                                 |
| `legacy_conflict_resolutions` (Phase 5)             | Append-only; only synthetic rows can be deleted                                                                                                                                                          |
| `credential_identifier_reservations` (Phase 5)      | Immutable; cannot reserve an id or slug already in use; V2 inserts of reserved ids or slugs are rejected                                                                                                 |

Credentials store both `template_version_id` and issue-time `template_snapshot` / `recipient_snapshot` so historical awards remain reconstructable if catalog rows later change (within immutability rules).

## RLS policies and privilege boundaries

- RLS + `FORCE ROW LEVEL SECURITY` on all 12 application tables, both Phase 4 migration tables (`legacy_migration_*`: staff `SELECT` only; writes by service role), and all 7 Phase 5 tables.
- Phase 5: `INSERT/UPDATE/DELETE` on `credentials`, `credential_artifacts`, and `recipients` revoked from `authenticated` (writes go through the server credential engine only). Staff may `SELECT` reservations, revisions, events, artifact revisions, and conflict resolutions. Counters and idempotency records have no `authenticated` grant. `anon` has no grant on any Phase 5 table.
- `public.is_staff()` (security definer): active `staff_profiles` row for `auth.uid()`.
- `authenticated` alone is insufficient; `anon` has no private table grants.

| Policy                                | Table                                                                                                                              | Command | Predicate     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------- | ------------- |
| `app_schema_meta_staff_select`        | app_schema_meta                                                                                                                    | SELECT  | `is_staff()`  |
| `app_migration_history_staff_select`  | app_migration_history                                                                                                              | SELECT  | `is_staff()`  |
| `staff_profiles_self_or_staff_select` | staff_profiles                                                                                                                     | SELECT  | self or staff |
| `staff_profiles_staff_update`         | staff_profiles                                                                                                                     | UPDATE  | `is_staff()`  |
| `*_staff_all`                         | recipients, assets, certificate_layouts, badge_templates, badge_template_versions, credentials, credential_artifacts, app_settings | ALL     | `is_staff()`  |
| `audit_logs_staff_select`             | audit_logs                                                                                                                         | SELECT  | `is_staff()`  |
| `audit_logs_staff_insert`             | audit_logs                                                                                                                         | INSERT  | `is_staff()`  |

Service role / server `pg` bypasses RLS for privileged server paths (never exposed to the browser).

## Storage buckets and policies

| Bucket           | Public | Size limit | MIME                  |
| ---------------- | ------ | ---------- | --------------------- |
| `public-assets`  | yes    | 5 MiB      | png/jpeg/webp/svg     |
| `private-assets` | no     | 10 MiB     | images + json/csv/txt |

Policies on `storage.objects`:

- `public_assets_anon_read` — anon + authenticated read of public bucket
- `public_assets_staff_*` — staff write/update/delete
- `private_assets_staff_*` — staff read/write/update/delete only

Server upload helpers enforce path safety and MIME/size before service-role upload.

## Credential artifact preservation

`credential_artifacts` stores `details_json`, `open_badge_json`, and `credential_json`. Public artifact content must omit recipient email (V1 `toPublicBadge` behavior). Formal Open Badges / VC compliance is **not** claimed in Phase 2.

## V1 → V2 field mapping

Summary below; the authoritative, implemented mapping and coverage matrix are in [MIGRATION.md](./MIGRATION.md).

| V1 source                                                          | V2 destination                                                                                |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `badges.json` id / slug / issueDateISO / verificationHash / status | `credentials`                                                                                 |
| `awardeeName` / `awardeeEmail`                                     | `recipients` + immutable `credentials.recipient_snapshot`                                     |
| `certificateTemplateApplied` / template issuer+criteria fields     | `credentials.template_snapshot` + published `badge_template_versions` / `certificate_layouts` |
| `badge-catalog.json`                                               | `badge_templates` (+ draft/published versions)                                                |
| `certificate-template.json`                                        | `certificate_layouts.config`                                                                  |
| `details.json` / `open-badge.json` / `credential.json`             | `credential_artifacts`                                                                        |
| `deleted-badges.json` IDs                                          | `credentials` soft-delete → `identifier_reserved`                                             |
| `source` (`admin` / public generator / bulk)                       | `credentials.issuance_source`                                                                 |
| `neverExpires` / expiration values                                 | Typed expiration columns (Phase 5) + `never_expires`                                          |
| Award email / Brevo secrets                                        | **not** in `app_settings` — host env only                                                     |

## Readiness behavior

`/healthz` remains liveness-only. `/readyz` reports foundation readiness:

- Database: `pg` connectivity + `app_schema_meta` phase/version match (`phase2-20261215`)
- Storage: service-role bucket probe for both buckets
- `platformReady` stays **false** in Phase 2 (credential platform not claimed)

Responses must not echo connection strings or secret keys.

## Hosted test coverage and identity classes

| Suite                      | Command                            | Opens network?                                                             |
| -------------------------- | ---------------------------------- | -------------------------------------------------------------------------- |
| Offline Vitest             | `npm test`                         | No (synthetic configs only)                                                |
| Hosted staging             | `npm run test:staging-integration` | Yes — staging only, verified TLS                                           |
| Hosted synthetic migration | `npm run test:migration-staging`   | Yes — staging only, synthetic `ZZ…` data, cleaned up                       |
| Hosted credential engine   | `npm run test:credentials-staging` | Yes — staging only, synthetic `ZZP5…` data and temporary staff, cleaned up |

### Security assertions by identity class

| Assertion                                               | Identity used                      | Privileged DB?    |
| ------------------------------------------------------- | ---------------------------------- | ----------------- |
| Anonymous cannot read `recipients`                      | Publishable (anon) Supabase client | No                |
| Anonymous cannot write `private-assets`                 | Publishable (anon) storage client  | No                |
| Service-role can upload/delete synthetic private object | Service role                       | Yes (server-only) |
| Migration idempotency / schema readiness                | Server `pg` pool                   | Yes (server-only) |
| Verified TLS handshake + `select 1`                     | Server `pg` with pinned CA         | Yes (server-only) |

**Not yet tested with a real unauthorized authenticated (non-staff) JWT:** Phase 2 has no staff Auth user provisioning flow. Table policies require `is_staff()`; coverage for “authenticated but not staff” remains a Phase 3+ gap. Anonymous (anon key) denial is certified.

Synthetic objects use prefix `phase2-cert/`; tests clean up after themselves.

## Free-tier resource considerations

- `pg` pool max **3**; readiness uses ephemeral max **1**. The session pooler allows 15 clients in total, which bounds test and tool concurrency.
- Prefer session pooler on free tier (IPv4).
- Avoid long-lived migrate connections; migrator uses ephemeral pool max 1.
- Storage MIME/size limits reduce abuse surface on free projects.

## Access patterns (intended)

| Pattern                     | Mechanism                                       |
| --------------------------- | ----------------------------------------------- |
| Staff-authenticated ops     | User JWT + RLS `is_staff()`                     |
| Public verification (later) | Explicit approved columns only; never email     |
| Privileged server ops       | Service role / `pg` as server-only              |
| Background jobs (later)     | Service role, still server-only                 |
| Migration utilities         | Guarded migrate script + staging identity check |

## Local tooling

- Docker required for local Supabase CLI stacks; when unavailable, use gated hosted staging tests.
- Default `npm test` never opens hosted staging using ambient `.env`.

## Remaining limitations

- No credential issuance UI (Phase 6+); the Phase 5 engine is API-only.
- No production migration apply authorization (Phase 4 engine refuses `authorized_snapshot` writes).
- No authenticated non-staff JWT integration test yet.
- Open Badges / VC compliance not claimed.
- PDF generation deferred; layouts stored as config only.
- Free-tier connection and storage quotas remain operational constraints.
