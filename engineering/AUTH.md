# Authentication & staff accounts (Phase 3)

## Architecture summary

Supabase Auth is the identity provider. The Fastify API owns **server-managed sessions**:

| Cookie                | HttpOnly | Purpose                                                 |
| --------------------- | -------- | ------------------------------------------------------- |
| `eb_access_token`     | yes      | Short-lived Supabase access JWT                         |
| `eb_refresh_token`    | yes      | Refresh token (never exposed to JS)                     |
| `eb_csrf`             | no       | Double-submit CSRF token for mutating requests          |
| `eb_recovery_pending` | yes      | UX marker only — not the security boundary for recovery |

Identity for authorization is established only via `auth.getUser(accessToken)` (network-verified). Decoded-but-unverified JWTs are never trusted alone.

Application authorization is separate: a valid Auth user must also have `staff_profiles.status = 'active'`. Invited and disabled profiles are denied.

**Password recovery lock (server-side):** recovery exchange sets Supabase Auth `app_metadata.password_recovery_required=true`. `resolveRequestAuth` / `/api/v1/auth/me` / staff APIs deny access while that flag is true, even if `eb_recovery_pending` is deleted or forged. `POST /api/v1/auth/reset-password` requires the flag. Successful password reset or password login clears it.

Recipients have no accounts.

### Tradeoffs

- **Chosen:** HttpOnly cookie bridge on a single-origin SPA + API. Reduces XSS token theft vs browser-readable SSR cookies.
- **Cost:** Browser cannot refresh tokens itself; the API refreshes on demand with an in-process mutex keyed by refresh-token prefix.
- **CSRF:** Required because cookie auth is automatically sent; mutating routes require matching `x-csrf-token` header.
- **Not chosen:** Redis sessions, custom password stores, paid IdP, Supabase Auth SMTP / Brevo SMTP.

### Deployment concurrency guarantee (refresh)

Render runs a **single Node process** for the V2 service in the current zero-cost architecture. The in-process refresh mutex and email dedupe map serialize concurrent work **within that process**.

Guarantees:

- Same-process concurrent `/api/v1/auth/me` refresh attempts share one refresh promise.
- Supabase may invalidate a refresh token after rotation; losing races correctly yield `401` rather than accepting a stale token.

Not guaranteed (and not required for current single-instance Render):

- Cross-process / multi-instance refresh mutex or email dedupe (would need Redis or sticky sessions). Do **not** scale to multiple instances without revisiting coordination.

## Application logging

Fastify request logs record the **route path only**. Query strings are stripped so invitation/recovery `token_hash`, authorization `code`, and similar parameters cannot appear in application logs. Error serializers redact token-shaped text. Audit metadata drops secret-shaped keys and auth URL material.

Render (or other host) **access logs** are infrastructure-controlled and may still record raw request URLs. Application code cannot rewrite those provider logs. Prefer host settings that omit query strings if available; treat any retained access logs as sensitive.

## Phase 6 accessibility follow-up

Invitation dialog **focus trap / restore** is a mandatory Phase 6 accessibility requirement. Phase 3 dialogs expose `role="dialog"`, `aria-modal`, and labelled titles; full modal focus management is deferred with the visual redesign.

## Public registration

- No signup UI or application signup endpoint.
- No authenticated INSERT on `staff_profiles` (service role only).
- Privilege fields (`status`, `is_active`, `invited_by`) cannot be changed except as `service_role` (trigger).
- **Owner action (staging dashboard):** Authentication → Providers → Email → disable “Allow new users to sign up”.

Operational certification expects Auth error `signup_disabled` / “Signups not allowed for this instance” with **no Auth user created**.

Confirm Site URL / redirect allow-list includes:

- `{APP_BASE_URL}/auth/accept-invite`
- `{APP_BASE_URL}/auth/reset-password`
- `{APP_BASE_URL}/login`

Local default `APP_BASE_URL` is typically `http://localhost:8787` or `http://127.0.0.1:8787`.

## Redirect URLs (implementation)

| Workflow              | Server redirect target                                               |
| --------------------- | -------------------------------------------------------------------- |
| Invitation            | `${APP_BASE_URL}/auth/accept-invite`                                 |
| Password recovery     | `${APP_BASE_URL}/auth/reset-password`                                |
| Post-login `returnTo` | same-origin path only via `safeReturnPath` (open redirects rejected) |

Auth emails prefer first-party links with Supabase `token_hash` query params. Invalid/expired exchange codes return HTTP 400 from `POST /api/v1/auth/exchange`.

### Logout / session revocation

`POST /api/v1/auth/logout` clears cookies and calls Supabase Auth **service-role** `admin.signOut(accessToken, 'global')`, which invalidates the refresh session so reused cookies fail subsequent `getUser` / refresh.

## Authentication email (Brevo REST — exclusive)

**Owner decision:** Brevo transactional **REST API** is the exclusive delivery mechanism. Do **not** configure Brevo SMTP or Supabase custom SMTP for V2 Auth email.

| Responsibility                       | System                                    |
| ------------------------------------ | ----------------------------------------- |
| Identity + secure link generation    | Supabase Auth `admin.generateLink`        |
| Invitation / recovery email delivery | Application → Brevo `POST /v3/smtp/email` |
| Credential award emails              | Phase 13 (not implemented here)           |

Application workflows **never** call `inviteUserByEmail` or `resetPasswordForEmail` (those would send Supabase-generated mail and bypass app delivery controls).

Auth action URLs are **never** returned in API responses, written to audit metadata, or left unredacted in logs.

### Delivery controls

| Environment  | Behavior                                                               |
| ------------ | ---------------------------------------------------------------------- |
| `test`       | In-memory test transport (automated tests)                             |
| `local`      | External delivery **disabled** (link generated, email skipped)         |
| `staging`    | External delivery **disabled** unless tightly scoped live test (below) |
| `production` | Brevo REST only when `EMAIL_DELIVERY_ENABLED=true`                     |

**Staging live test (authorized inbox only):**

1. `APP_ENV=staging`
2. `EMAIL_STAGING_LIVE_TEST=true`
3. Non-empty `EMAIL_TEST_INBOX_ALLOWLIST` (comma-separated exact emails)
4. `BREVO_API_KEY` + `BREVO_SENDER_EMAIL` configured

Recipients outside the allowlist never receive mail. There is **no** generic staging flag that enables unrestricted delivery.

### Owner environment variables

| Variable                     | Required when                            | Notes                                                            |
| ---------------------------- | ---------------------------------------- | ---------------------------------------------------------------- |
| `BREVO_API_KEY`              | Production delivery or staging live test | Server-only REST v3 API key. Never expose to frontend or commit. |
| `BREVO_SENDER_EMAIL`         | Same                                     | Verified Brevo sender address                                    |
| `BREVO_SENDER_NAME`          | Optional (default `CSUN Career Center`)  | From display name                                                |
| `EMAIL_DELIVERY_ENABLED`     | Production sends                         | Rejected unless `APP_ENV=production`                             |
| `EMAIL_STAGING_LIVE_TEST`    | Authorized staging inbox test only       | Rejected unless `APP_ENV=staging`                                |
| `EMAIL_TEST_INBOX_ALLOWLIST` | Required if staging live test is true    | Exact emails only                                                |

Do **not** send real emails until the owner explicitly authorizes a controlled inbox test.

### Controlled inbox certification (completed)

Authorized staging inbox certification used Brevo REST with `APP_ENV=staging` and `EMAIL_STAGING_LIVE_TEST=true` for allowlisted test inboxes only. Invitation and recovery messages arrived, first-party `token_hash` links completed, and staff access stayed gated until each workflow finished.

After certification, restore:

```text
EMAIL_STAGING_LIVE_TEST=false
EMAIL_DELIVERY_ENABLED=false
```

Keep staging delivery disabled unless the owner later authorizes another allowlisted inbox test. Production unrestricted delivery still requires `APP_ENV=production` and `EMAIL_DELIVERY_ENABLED=true`.

## Bootstrap (first staff)

Exact safe procedure for the **owner** (do not paste the password into chat or commit it):

1. Confirm `APP_ENV` is `local` or `staging` and `SUPABASE_URL` is the staging project (`jyvklvmenumhirelgszb`).
2. Ensure Phase 3 migrations are applied (`npm run db:migrate:staging`).
3. In a local shell (values stay in your environment only):

```bash
BOOTSTRAP_STAFF_CONFIRM=CREATE_STAGING_STAFF \
BOOTSTRAP_STAFF_EMAIL='your.csun.email@example.edu' \
BOOTSTRAP_STAFF_DISPLAY_NAME='Your Name' \
BOOTSTRAP_STAFF_PASSWORD='use-a-long-unique-password' \
npm run auth:bootstrap-staff
```

4. Confirm JSON output shows `ok: true`, your email, `status: "active"`, and `target: "jyvklvmenumhirelgszb"`.
5. Sign in at `/login`.

Safeguards:

- Refuses production identity / `APP_ENV=production`.
- Requires explicit `BOOTSTRAP_STAFF_CONFIRM=CREATE_STAGING_STAFF`.
- Idempotent upsert for the same email (updates password/profile; does not create duplicates).
- Writes `staff.bootstrap` audit row.
- Sends **no** email.

## Routes

| Area      | Paths                                                   |
| --------- | ------------------------------------------------------- |
| Auth API  | `/api/v1/auth/*`                                        |
| Staff API | `/api/v1/staff*`                                        |
| UI        | `/login`, `/auth/*`, `/staff`, `/admin`, `/admin/staff` |

## Screenshots

Phase 3 operational UI captures (synthetic accounts; no secrets) in `engineering/screenshots/`:

- `phase3-login.png`
- `phase3-forgot-password.png`
- `phase3-reset-password.png`
- `phase3-accept-invite.png`
- `phase3-staff-portal.png`
- `phase3-admin-portal.png`
- `phase3-staff-accounts.png`
- `phase3-invitation-dialog.png`

Capture helper (local/staging only): `node scripts/v2/capture-phase3-screenshots.mjs` with `APP_BASE_URL` pointing at a running V2 server.

UI is accepted as a functional foundation; full visual design is Phase 6.
