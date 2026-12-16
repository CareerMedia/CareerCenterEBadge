# Environment configuration contract (Phase 1.1)

`APP_ENV` is the deployment environment and is **not** inferred from `NODE_ENV`.

## Core variables

| Variable                     | Required Phase 1.1 | Notes                                                                                            |
| ---------------------------- | ------------------ | ------------------------------------------------------------------------------------------------ |
| `APP_ENV`                    | Yes                | `local` \| `test` \| `staging` \| `production`                                                   |
| `APP_BASE_URL`               | Yes                | Public origin, no trailing slash                                                                 |
| `PORT`                       | No (default 8787)  | Render provides `PORT`                                                                           |
| `NODE_ENV`                   | No                 | Must be `production` when `APP_ENV=production`                                                   |
| `EMAIL_DELIVERY_ENABLED`     | No                 | Default false. Rejected unless `APP_ENV=production` (unrestricted production Brevo REST)         |
| `EMAIL_STAGING_LIVE_TEST`    | No                 | Staging-only. Requires `EMAIL_TEST_INBOX_ALLOWLIST`. Never enables unrestricted staging delivery |
| `EMAIL_TEST_INBOX_ALLOWLIST` | No                 | Comma-separated exact emails for authorized staging live tests                                   |
| `BREVO_API_KEY`              | No                 | Server-only Brevo REST v3 API key (Auth email). Never expose to frontend                         |
| `BREVO_SENDER_EMAIL`         | No                 | Verified Brevo sender for Auth email                                                             |
| `BREVO_SENDER_NAME`          | No                 | Default `CSUN Career Center`                                                                     |
| `ENABLE_DEV_ROUTES`          | No                 | Defaults: local/test `true`, staging/production `false`. Rejected in production                  |

## Authoritative Supabase identity map (version-controlled)

Project references are **non-secret** opaque identifiers. They establish expected project identity; they are **not** authentication credentials.

The authoritative environment→project mapping lives in source control:

`shared/src/supabase-projects.ts`

| Environment | Project reference      | API URL                                    |
| ----------- | ---------------------- | ------------------------------------------ |
| Staging     | `jyvklvmenumhirelgszb` | `https://jyvklvmenumhirelgszb.supabase.co` |
| Production  | `zgyvplvtiqzaqvqckecu` | `https://zgyvplvtiqzaqvqckecu.supabase.co` |

Rules:

1. Runtime environment variables **cannot silently override** this map.
2. Optional confirmation vars `SUPABASE_PROJECT_REF_STAGING` / `SUPABASE_PROJECT_REF_PRODUCTION`, when set, **must exactly match** the authoritative values (mismatch → startup failure).
3. When any Supabase connection variable is present:
   - `SUPABASE_URL` must be `https://<ref>.supabase.co` and match the authoritative identity for the active `APP_ENV`.
   - `DATABASE_URL`, when set, must be a **verifiable** Supabase direct or pooler URL whose project ref matches the API URL and the active env identity.
   - Staging / local / test **reject** connections that resolve to the production project.
   - Production **rejects** connections that resolve to the staging project.
   - Project refs outside the authoritative map are rejected.
4. Phase 1.1 foundation starts **without** Supabase credentials or connectivity.
5. Automated tests use synthetic malformed configs and never open network connections to Supabase.

### Supported database URL shapes

- Direct: `postgresql://postgres:…@db.<ref>.supabase.co:5432/postgres`
- Pooler: `postgresql://postgres.<ref>:…@aws-*-<region>.pooler.supabase.com:5432/postgres` (session) or `:6543` (transaction)

Unverifiable hosts (for example `localhost`) are rejected when Supabase is configured.

### Database TLS

Supabase pooler/direct certificates chain to **Supabase Root 2021 CA** (not in Node’s default trust store). The app verifies TLS by default using the pinned CA (`certs/supabase-prod-ca-2021.crt` / embedded PEM). See `engineering/DATABASE.md` and `certs/README.md`.

- Default: `rejectUnauthorized: true` + pinned CA fingerprint check.
- `DATABASE_SSL_REJECT_UNAUTHORIZED=false` is **forbidden** for `APP_ENV=staging|production`.
- Local/test may set that flag only as an explicitly **uncertified** escape hatch; hosted integration tests delete it and require verified mode.
- Do not set `NODE_TLS_REJECT_UNAUTHORIZED=0`.

### Intentionally changing project identities

1. Confirm the new Reference IDs in each Supabase project → Settings → General.
2. Update `AUTHORITATIVE_SUPABASE_PROJECTS` in `shared/src/supabase-projects.ts`.
3. Update regression expectations that assert the concrete refs / API URLs.
4. Update this document’s mapping table.
5. Code review + merge; redeploy staging, then production.
6. Rotate any connection strings / keys that still point at retired projects.
7. Do **not** attempt to remapped identities solely via Render env vars — the application will reject mismatched confirmation values.

### Phase 2 credentials (staging authorized)

Identity mapping is already established in version control. For local/staging Phase 2 operations set:

- `SUPABASE_URL` matching the authoritative URL for that service’s `APP_ENV`
- `SUPABASE_PUBLISHABLE_KEY` / `SUPABASE_SECRET_KEY`
- `DATABASE_URL` (prefer Session Pooler) for the same project
- Optional `DATABASE_URL_MIGRATE` (direct DB URL) for guarded DDL

Optional: set confirmation `SUPABASE_PROJECT_REF_*` equal to the authoritative values for defense-in-depth.

Do not put `YOUR_*` placeholders into active env vars — comment them out until real staging secrets are available.

See `engineering/DATABASE.md` for adapters, migrations, and RLS.

### Limitation

Application-level isolation **cannot** protect against a compromised deployment configuration that points connection credentials at the wrong project while also rewriting application source, or against operators who intentionally merge a malicious identity-map change. Treat Render/GitHub write access and merge rights as a hard trust boundary. Prefer separate Render env groups and least-privilege access.

## Isolation safeguards

1. Non-production cannot enable recipient email delivery.
2. Authoritative identity-map + URL/DB cross-checks (no substring/`prod` naming heuristics).
3. Local/test cannot target the production project identity.
4. Staging/production refuse `GITHUB_REPO` / `GITHUB_DATA_BRANCH` (V1 sync). Generic CI `GITHUB_TOKEN` alone is not treated as sync config.
5. V2 does not import V1 sync/mail/mutation modules.
6. `/dev/*` disabled by default outside local/test; forbidden in production.

See `.env.example`. Never commit real `.env` files.
