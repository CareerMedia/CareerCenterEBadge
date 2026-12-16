# Render configuration requirements

Do **not** change Render settings unless the owner authorizes deployment.

The owner already has:

- V1 **production** Render web service
- **Staging** Render web service connected to `staging`
- Separate Supabase staging and production projects

**Do not create a third Render service.** Convert the existing staging service from V1 to V2.

## Convert existing staging service → V2

| Setting           | Target value                       |
| ----------------- | ---------------------------------- |
| Branch            | `staging`                          |
| Node version      | `22` (`.node-version` / `engines`) |
| Build command     | `npm ci && npm run build`          |
| Start command     | `npm run start:v2`                 |
| Health check path | `/healthz`                         |

### Required staging environment variables

```text
APP_ENV=staging
APP_BASE_URL=https://<existing-staging-host>
NODE_ENV=production
PORT=                          # provided by Render
EMAIL_DELIVERY_ENABLED=false
EMAIL_STAGING_LIVE_TEST=false
ENABLE_DEV_ROUTES=false
SUPABASE_URL=https://jyvklvmenumhirelgszb.supabase.co
SUPABASE_PUBLISHABLE_KEY=      # staging publishable key
SUPABASE_SECRET_KEY=           # staging secret key (server only)
DATABASE_URL=                  # staging Session Pooler URL
```

Optional confirmation (must match the authoritative map if set):

```text
SUPABASE_PROJECT_REF_STAGING=jyvklvmenumhirelgszb
SUPABASE_PROJECT_REF_PRODUCTION=zgyvplvtiqzaqvqckecu
```

### Auth email (Brevo REST) — staging defaults

Keep delivery disabled unless running an authorized allowlisted inbox test:

```text
BREVO_API_KEY=                 # server only; required only for live/production send
BREVO_SENDER_EMAIL=
BREVO_SENDER_NAME=CSUN Career Center
EMAIL_TEST_INBOX_ALLOWLIST=    # exact addresses only, when live test is armed
```

Do **not** configure Brevo SMTP or Supabase Auth custom SMTP for V2.

### Supabase Auth redirect URLs (staging project)

Site URL: `https://<existing-staging-host>`

Allow-list:

- `https://<existing-staging-host>/auth/accept-invite`
- `https://<existing-staging-host>/auth/reset-password`
- `https://<existing-staging-host>/login`

Keep **Allow new users to sign up** disabled.

### Must remove from staging when switching to V2

- V1 GitHub data-branch sync: `GITHUB_TOKEN` (if used for that), `GITHUB_REPO`, `GITHUB_DATA_BRANCH`
- Production Supabase URL/keys
- Production recipient-delivery flags
- V1 `ADMIN_PASSWORD` / `PUBLIC_PASSWORD` (unused by V2)

### Deployment smoke-test checklist (after an authorized deploy)

1. `GET /healthz` → live, `scope=phase3-auth`
2. `GET /readyz` → `ready=true`, `platformReady=false`
3. `/login` loads; public signup UI is absent
4. Unauthenticated `/api/v1/auth/me` and `/api/v1/staff` → 401
5. First staff can sign in; Staff and Admin portals load
6. Disabled staff cannot access private APIs
7. Forgot-password returns the non-enumerating message; with live test **off**, no email is sent
8. Confirm `EMAIL_STAGING_LIVE_TEST=false` and `EMAIL_DELIVERY_ENABLED=false`

### Rollback (staging only)

1. Restore the previous V1 start command (`npm start`) and V1 env vars.
2. Redeploy the last known-good V1 staging revision if needed.
3. Do **not** change the production V1 service as part of staging rollback.

## V1 production service (unchanged)

| Setting       | Value                                         |
| ------------- | --------------------------------------------- |
| Start command | `npm start` (V1 `server.js`)                  |
| Build command | currently configured `npm install` / `npm ci` |

## Notes

- `npm ci && npm run build` installs **devDependencies** needed to compile TypeScript and Vite, then produces `dist/`.
- `npm run start:v2` runs compiled JS only (no `tsx`/Vite at runtime).
- CI validates; it does not deploy.
- Application logs omit auth query strings; Render access logs may still record raw URLs.
