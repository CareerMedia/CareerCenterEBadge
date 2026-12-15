# Render configuration requirements (Phase 1.1)

Do **not** change Render settings as part of Phase 1.1. Apply only when authorized.

The owner already has:

- V1 **production** Render web service
- **Staging** Render web service connected to `staging`
- Separate Supabase staging and production projects

**Do not create a third Render service.** Convert the existing staging service to V2 when ready.

## Convert existing staging service → V2 (future authorized change)

| Setting           | Target value                 |
| ----------------- | ---------------------------- |
| Branch            | `staging`                    |
| Node version      | `22` (match `.node-version`) |
| Build command     | `npm ci && npm run build`    |
| Start command     | `npm run start:v2`           |
| Health check path | `/healthz`                   |

### Staging env (Phase 1.1 foundation)

```text
APP_ENV=staging
APP_BASE_URL=https://<existing-staging-host>
NODE_ENV=production
EMAIL_DELIVERY_ENABLED=false
ENABLE_DEV_ROUTES=false
```

### Must remove from staging when switching to V2

- `GITHUB_TOKEN` used for V1 data-branch sync (if present), `GITHUB_REPO`, `GITHUB_DATA_BRANCH`
- Production Supabase URL/keys
- Production Brevo delivery credentials
- `ADMIN_PASSWORD` / `PUBLIC_PASSWORD` are V1-only (not used by V2 Phase 1.1)

### Phase 2 additions (document only)

Identity is version-controlled in `shared/src/supabase-projects.ts`
(staging `jyvklvmenumhirelgszb`, production `zgyvplvtiqzaqvqckecu`).
Render needs credentials that match that map — not a remapped identity:

```text
# Optional confirmation (must match authoritative map if set)
SUPABASE_PROJECT_REF_STAGING=jyvklvmenumhirelgszb
SUPABASE_PROJECT_REF_PRODUCTION=zgyvplvtiqzaqvqckecu
SUPABASE_URL=https://jyvklvmenumhirelgszb.supabase.co
SUPABASE_PUBLISHABLE_KEY=…
SUPABASE_SECRET_KEY=…
DATABASE_URL=…
```

## V1 production service (unchanged)

| Setting       | Value                                                      |
| ------------- | ---------------------------------------------------------- |
| Start command | `npm start` (V1 `server.js`)                               |
| Build command | typically `npm install` / `npm ci` as currently configured |

## Notes

- `npm ci && npm run build` installs **devDependencies** needed to compile TypeScript and Vite, then produces `dist/`.
- `npm run start:v2` runs compiled JS only (no `tsx`/Vite at runtime).
- CI validates; it does not deploy.
