# Secret management

## Rules

- Never commit real `.env` files (gitignored; `.env.example` is the only template).
- Never put `SUPABASE_SECRET_KEY` or `DATABASE_URL` in frontend code or Vite `import.meta.env` without an explicit `VITE_` public prefix policy — Phase 1 exposes **no** Supabase keys to the browser.
- Logs redact secret-like fields (see `redactSecrets` and Pino redact paths).
- API errors do not include stack traces outside local/test logger serializers.
- Test fixtures use synthetic values only for credentials and malformed configs; authoritative project refs are non-secret identity markers maintained in `shared/src/supabase-projects.ts`.
- Future settings tables must not store provider API keys (use host env).

## Local private material

Use ignored paths such as `private/` for any temporary exports. Never commit migration dumps containing student PII.

Legacy migration (Phase 4): source snapshots belong under `migration-snapshots/` and reports under `.migration-work/` (both git-ignored). Files named `*.private.json` contain recipient-identifying data and must not be shared. Secrets found in V1 data (Brevo/SMTP keys, passwords, tokens) are redacted before archiving and never copied into tables or reports. See [MIGRATION.md](./MIGRATION.md).
