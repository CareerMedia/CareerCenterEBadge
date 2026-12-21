# UI/UX design handoff (input to Phase 6)

This document gives the owner and the Phase 6 design work a complete, factual picture of what E-Badges does today (V1), what the V2 backend supports now, and what later phases will add. It contains **no visual design** and does not prescribe screens. Where information is missing, it says so instead of inventing a workflow.

Labels used throughout:

- **[Available now]**: implemented and tested in V2 (Phases 3–5).
- **[Future: Phase N]**: assigned to a later phase; the backend does not support it yet.
- **[Decision needed]**: the owner must decide before or during design.
- **[Missing information]**: not recorded anywhere in the repository; the owner must supply it.

Sources: V1 code (`server.js`, `lib/admin-renderer.js`, `lib/store.js`, `lib/site-generator.js`, `docs/`), [AUTH.md](./AUTH.md), [CREDENTIAL_ENGINE.md](./CREDENTIAL_ENGINE.md), [MIGRATION.md](./MIGRATION.md), and the Phase 3 web app (`apps/web`).

## 1. Ground rules for the design

- **Authorization model (preserve).** All active staff share one authorization model. The Staff Portal and the Admin Portal are two areas of one application with one session; there are no role tiers and none should be introduced. Invited, disabled, and profile-less accounts are denied everywhere. Recipients never have accounts.
- **One issuance path.** Every way of issuing (single, bulk, integrations) goes through the same backend engine. The UI never computes ids, slugs, status, issuer fields, or template content.
- **Server-resolved templates.** Staff choose a template; the server supplies its content.
- **Every mutation needs CSRF** (handled by the API client) and returns the standard error body (section 12).
- **No public credential routes exist yet.** Public verification, recipient lookup, and certificate pages are Phase 12.

## 2. Owner-approved product policies (design must reflect them)

Approved by the owner on 2026-12-21. Details are in [CREDENTIAL_ENGINE.md](./CREDENTIAL_ENGINE.md#owner-approved-product-policies).

| #   | Policy                                                                     | What the design must do                                                                                             |
| --- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| P1  | Organization timezone is America/Los_Angeles, with DST                     | Show dates and times in Pacific time and label them as such. Date pickers produce calendar dates, not instants      |
| P2  | Date-only expiration is valid through the end of that local day            | Phrase as "Valid through June 30, 2027", not "Expires June 30"                                                      |
| P3  | Revocation is permanent                                                    | Revoke must read as irreversible, with explicit confirmation and a required reason. No "un-revoke" control anywhere |
| P4  | Restore returns the prior status and keeps the original ID and URL         | Restore confirmation states the status the credential will return to (a revoked credential stays revoked)           |
| P5  | Corrections to revoked credentials are allowed but do not restore validity | The correction form on a revoked credential must say the credential stays revoked                                   |
| P6  | Changing the issue date does not move the expiration                       | When the issue date changes in a correction, show the unchanged expiration and let staff edit it explicitly         |
| P7  | Automatic recipient matching only on an unambiguous name and email match   | Design the ambiguity workflow (section 9); never auto-merge                                                         |
| P8  | Registry totals capped at 10,000, clearly indicated                        | When `total.capped` is true, show "More than 10,000" (or similar), never a precise count                            |

## 3. V1 screens and workflows inventory

V1 is a server-rendered admin site plus a statically generated public site. "V2 status" says where each workflow stands.

### Staff (admin) area

| V1 screen                           | Route                                                                               | What staff do                                                                                                                                                                                                                                                                                                     | V2 status                                                                                                                                                                                                                           |
| ----------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admin login / logout                | `/admin/login`, `/admin/logout`                                                     | Shared admin password; IP lockout after failed attempts                                                                                                                                                                                                                                                           | Replaced by individual staff accounts **[Available now]** (Phase 3)                                                                                                                                                                 |
| Dashboard ("Issued badge registry") | `/admin`                                                                            | Stats (total issued, valid, latest issue date); search by name, title, date, or ID; table: awardee/badge/email, issue date, credential ID, status, verification page (Open, Copy link), Delete; links to Issue, generator, CSV export, public site                                                                | Registry API **[Available now]**; stats **[Missing information]** (no stats endpoint; see section 13)                                                                                                                               |
| Issue badge                         | `/admin/issue`                                                                      | Recipient name, email, issue date; choose a template (auto-fills every field) **or "Custom one-off badge"**; **override any field per credential**; evidence URL and note; success panel with ID, public URL, Copy link, "Issue another"                                                                          | Template-driven issuance **[Available now]**; one-off and per-credential overrides **[Decision needed]** (section 4)                                                                                                                |
| Bulk issue                          | `/admin/bulk-issue` (+ validate, start, progress, success, CSV template, jobs list) | Upload CSV, choose template and issue-date mode, validate rows, start, watch progress, see results; job history (status, total, completed, failed, created)                                                                                                                                                       | **[Future: Phase 10]**                                                                                                                                                                                                              |
| Templates                           | `/admin/templates` (save, delete)                                                   | Create, edit, delete templates: title, label, description, summary, meaning, criteria, evidence prompts, skills, standards, pathway, issuer fields, badge image and certificate background (upload or path), per-section visibility toggles, certificate coordinate override, award email template, widget layout | **[Future: Phase 9]** (V2 has publish/archive service primitives only; templates are versioned and never deleted once used)                                                                                                         |
| Settings                            | `/admin/settings`                                                                   | Site name and hero text, organization, support email, Career Center URL, public site URL, credential prefix, footer note, global certificate template (background and text coordinates)                                                                                                                           | Engine settings API **[Available now]** (prefix, public URL, organization, support email, Career Center URL, footer, timezone, default certificate layout). Hero text and certificate coordinate editing **[Future: Phase 9 / 12]** |
| Award email settings                | `/admin/email`, `/admin/email/sync-body`                                            | Email templates and Brevo configuration                                                                                                                                                                                                                                                                           | **[Future: Phase 13]**                                                                                                                                                                                                              |
| Email log                           | `/admin/email-log`                                                                  | Delivery history                                                                                                                                                                                                                                                                                                  | **[Future: Phase 13]** (history preserved by migration)                                                                                                                                                                             |
| Debug log                           | `/admin/debug-log`                                                                  | Operational errors                                                                                                                                                                                                                                                                                                | **[Future: Phase 14]**                                                                                                                                                                                                              |
| Jobs (GitHub sync)                  | `/admin/jobs`, `/admin/jobs/sync`                                                   | Publish status to GitHub Pages                                                                                                                                                                                                                                                                                    | Retired in V2 (no GitHub publishing). **[Decision needed]** whether any status screen replaces it                                                                                                                                   |
| Analytics                           | `/admin/analytics`, CSV export                                                      | Views, lookups, downloads by badge type                                                                                                                                                                                                                                                                           | **[Future: Phase 14]**                                                                                                                                                                                                              |
| Backups                             | `/admin/backups` (snapshot, restore JSON or CSV), exports                           | Snapshot and restore application state; export CSV and app state                                                                                                                                                                                                                                                  | **[Future: Phase 14/16]**; restore semantics in V2 **[Decision needed]**                                                                                                                                                            |
| Delete credential                   | `POST /admin/badges/delete`                                                         | Browser confirm dialog, then delete and regenerate the site                                                                                                                                                                                                                                                       | Delete with typed-ID confirmation, reversible by restore **[Available now]**                                                                                                                                                        |
| Revoke                              | (none)                                                                              | V1 has **no revoke action** in the admin UI; status values exist only in data                                                                                                                                                                                                                                     | Revoke **[Available now]** (new in V2)                                                                                                                                                                                              |

### Public area

| V1 surface           | Route                                               | Behavior                                                                                                                                                                      | V2 status                                                                                   |
| -------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Credential page      | `/badges/<slug>/` (+ `details.json`)                | Badge image, recipient, meaning, criteria, issuer trust, evidence, skills, pathway, certificate preview and client-side PDF download; each section can be hidden per template | **[Future: Phase 12]**; V2 stores the section toggles and artifacts now                     |
| Home                 | `/`                                                 | Program landing page; behind the optional public password                                                                                                                     | **[Future: Phase 12]**                                                                      |
| Public registry      | `/registry/`                                        | Search all credentials by recipient, title, date, or ID; behind the optional public password                                                                                  | **[Future: Phase 12]**; whether a public registry continues **[Decision needed]** (privacy) |
| Find my badges       | `/lookup/` → `POST /api/public/badges-by-email`     | Anyone enters an email and sees that person's badges (rate-limited)                                                                                                           | **[Future: Phase 12]**; privacy review required **[Decision needed]**                       |
| Public password gate | `/access`                                           | Shared password protects home, registry, and `/data`                                                                                                                          | **[Decision needed]** for Phase 12                                                          |
| Generator and widget | `/generator/`, `/widget/`, `POST /api/public/issue` | External self-issue flow                                                                                                                                                      | Disabled in V2 (`501`); **[Future: Phase 11]** integration authentication                   |

## 4. V1 functionality V2 must keep, and known gaps

Must keep (covered by the backend now unless marked):

- V1-format credential IDs and slugs, permanent URLs, and existing public URLs (Phase 12 serves them).
- Every V1 credential field, including evidence, skills, standards, pathway, issuer fields, and per-template section visibility.
- Certificate inheritance: templates use the global certificate layout unless they have their own; the template's background wins. Badge-only presentation (certificate card hidden) is preserved.
- Template-driven issuance with server-side issuer fallbacks from settings.
- Copy-link and "issue another" convenience after issuing.
- Search by name, title, date, or ID. V2 searches ID prefix, slug prefix, and name substring; **title and date search are not supported by `q`** (date has `issuedFrom`/`issuedTo`; title has `templateId`). **[Decision needed]** whether that is acceptable.
- Exports: V1 offers a links CSV and an app-state export. **[Missing information]** whether staff use them; no V2 export endpoint exists.

Gaps that need an owner decision before design:

1. **Custom one-off badges and per-credential field overrides.** V1 lets staff issue without a template and edit any template field for a single credential. V2 issues only from published template versions, by design (integrity and versioning). Options include "create a template first" or a future one-off flow. **[Decision needed]**
2. **Badge-only certificate requirement.** V1 requires a certificate background even when the certificate card is hidden; V2 matches this. **[Decision needed]** for the Phase 9 editor.
3. **Dashboard statistics.** No V2 endpoint yet. **[Decision needed]** which figures matter.
4. **Public registry and email lookup** (privacy). **[Decision needed]** before Phase 12.

## 5. Backend operations

### Credential engine (19 operations) **[Available now]**

All under `/api/v1`, active staff only; mutations need CSRF. Full contracts: [CREDENTIAL_ENGINE.md §14](./CREDENTIAL_ENGINE.md#14-api-contracts).

| #   | Operation                      | Endpoint                                    |
| --- | ------------------------------ | ------------------------------------------- |
| 1   | List templates for issuance    | `GET /issuance/templates`                   |
| 2   | Issue one credential           | `POST /credentials` (`Idempotency-Key`)     |
| 3   | Registry                       | `GET /credentials`                          |
| 4   | Credential detail              | `GET /credentials/:id`                      |
| 5   | History (events and revisions) | `GET /credentials/:id/history`              |
| 6   | Stored artifacts               | `GET /credentials/:id/artifacts`            |
| 7   | Correct                        | `POST /credentials/:id/corrections`         |
| 8   | Revoke                         | `POST /credentials/:id/revoke`              |
| 9   | Delete                         | `POST /credentials/:id/delete`              |
| 10  | Restore                        | `POST /credentials/:id/restore`             |
| 11  | Verify (id, slug, or digest)   | `GET /verification`                         |
| 12  | Recipient directory            | `GET /recipients`                           |
| 13  | Create recipient               | `POST /recipients`                          |
| 14  | Recipient detail               | `GET /recipients/:id`                       |
| 15  | Update recipient profile       | `PATCH /recipients/:id`                     |
| 16  | Recipient's credentials        | `GET /recipients/:id/credentials`           |
| 17  | Read engine settings           | `GET /credential-settings`                  |
| 18  | Save engine settings           | `PUT /credential-settings`                  |
| 19  | Activate migrated V1 settings  | `POST /credential-settings/activate-legacy` |

### Authentication and staff operations **[Available now]** (Phase 3)

| Operation                          | Endpoint                                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| CSRF token, session, current staff | `GET /auth/csrf`, `GET /auth/session`, `GET /auth/me`                                               |
| Sign in, sign out                  | `POST /auth/login`, `POST /auth/logout`                                                             |
| Forgot and reset password          | `POST /auth/forgot-password`, `POST /auth/reset-password`                                           |
| Accept invitation                  | `POST /auth/accept-invite`                                                                          |
| Staff list                         | `GET /staff`                                                                                        |
| Invite, resend, cancel invitation  | `POST /staff/invitations`, `POST /staff/:id/resend-invitation`, `POST /staff/:id/cancel-invitation` |
| Deactivate, reactivate             | `POST /staff/:id/deactivate`, `POST /staff/:id/reactivate`                                          |

Rules the design must reflect: the last active staff member cannot be disabled; staff cannot disable themselves; invitation email sending is limited (see [AUTH.md](./AUTH.md)).

### Future operations **[Future]**

| Phase        | Capability                                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| 7, 8         | **[Missing information]**: the scope of Phases 7 and 8 is not recorded in the repository                                             |
| 9            | Template editor: create, version, publish, archive; expiration policy authoring; artwork; section toggles; certificate layout choice |
| 10           | Bulk issuance (CSV, validation, progress, results), historical bulk job import                                                       |
| 11           | External integration authentication (generator and widget), scoped credentials                                                       |
| 12           | Public verification, recipient lookup, credential pages, certificate download, legacy URLs, artifact privacy review                  |
| 13           | Award email delivery, email templates, delivery history                                                                              |
| 14           | Analytics, audit and error history, backup history                                                                                   |
| Not assigned | Certificate rendering and the certificate editor                                                                                     |

## 6. Issue form fields **[Available now]**

| Field            | Required | Rules                                                                                                             |
| ---------------- | -------- | ----------------------------------------------------------------------------------------------------------------- |
| Template         | Yes      | Only `issuable: true` templates can be chosen; show the `reason` for others if they are listed                    |
| Recipient name   | Yes      | 1–200 characters                                                                                                  |
| Recipient email  | Yes      | Valid address, at most 320                                                                                        |
| Recipient choice | No       | `auto` (default), `existing` (pick a recipient), or `create_new`; see section 9                                   |
| Issue date       | No       | Defaults to today in Pacific time; cannot be in the future                                                        |
| Expiration       | No       | `template_default` (default), `never`, a date (valid through end of day, P2), or a date-time with explicit offset |
| Evidence URL     | No       | At most 2,000 characters                                                                                          |
| Evidence note    | No       | At most 5,000 characters                                                                                          |

The form must generate one idempotency key per submission and reuse it on retry, so a double click or network retry never issues twice. After success, show the credential ID and (once Phase 12 exists) the public URL with copy.

## 7. Edit (correction) fields **[Available now]**

Changeable: recipient name, recipient email, issue date, expiration, evidence URL, evidence note. Every correction needs a reason (3–1000) and the `expectedVersion` the user saw. Never changeable: ID, URL, template and version, issuer, original issue-time values, original digest.

The design must show a before/after preview, apply policies P5 and P6, and handle `409 stale_credential` (someone else changed it: reload and show the difference) and `expiration_before_issue`.

## 8. Registry columns and filters **[Available now]**

Each registry row provides: ID, slug, recipient name and email (staff-only), template id and title, effective issue date, issued-at time, status, computed validity, expiration (kind, date or instant), origin (`legacy_v1` or `v2`), current revision, and revoked and deleted times. Which of these appear as columns is a design decision; V1 showed awardee and badge (with email), issue date, ID, status, verification link, and actions.

| Filter           | Values                                                             |
| ---------------- | ------------------------------------------------------------------ |
| Search `q`       | ID prefix, slug prefix, or name substring (case-insensitive)       |
| Email            | Exact                                                              |
| Template         | Exact template id                                                  |
| Recipient        | Exact recipient id                                                 |
| Status           | valid, revoked, invalid, deleted                                   |
| Validity         | valid, expired, revoked, deleted, invalid, inconsistent            |
| Origin           | Migrated V1 or V2                                                  |
| Issue date range | From and to (inclusive)                                            |
| Include deleted  | Off by default                                                     |
| Sort             | Newest, oldest, ID ascending or descending, name, soonest expiring |

Pagination is cursor-based ("load more" or next/previous by cursor); there is no jump-to-page. Totals are optional and capped (P8).

## 9. Lifecycle actions and confirmations **[Available now]**

| Status            | Shown as (validity) | Actions available       |
| ----------------- | ------------------- | ----------------------- |
| valid             | Valid or Expired    | Correct, Revoke, Delete |
| revoked           | Revoked             | Correct, Delete         |
| invalid (V1 only) | Invalid             | Correct, Delete         |
| deleted           | Deleted             | Restore                 |

- **Revoke:** irreversible (P3). Confirmation plus reason.
- **Delete:** the user types the credential ID and gives a reason. The ID and URL stay reserved; restore is possible.
- **Restore:** states the status it returns to (P4); reason required.
- Every action uses `expectedVersion`; a stale version returns `409` with the current version.
- Expired is not an action; it is computed from the expiration.

## 10. Recipient ambiguity workflows **[Available now]**

With `recipient: auto`, the server reuses a recipient only when exactly one has the same normalized email **and** name (P7). Otherwise it returns `409 recipient_ambiguous` with candidate ids and display names. The design must let staff:

1. Pick one candidate (`recipient: existing`), whose email must equal the entered email (`recipient_email_mismatch` otherwise), or
2. Create a separate recipient (`recipient: create_new`) for a different person who shares the email.

Editing a recipient profile never changes already-issued credentials; only a correction does. **[Missing information]**: how often shared emails occur in real data (unknown until the Phase 16 snapshot is reviewed).

## 11. Revision and history display **[Available now]**

Available for each credential:

- Original issue-time values next to current effective values.
- Every correction: number, changed fields, full before and after state, reason, staff member, time.
- Every lifecycle event: issued, corrected, revoked, deleted, restored, migration conflict resolved; from and to status, reason, staff, time.
- Original and current integrity digests. Verification by a historical digest reports `superseded` (or the current negative outcome) and is never shown as currently valid.
- Migrated records: origin `legacy_v1`; they may have no V2 events.

Revisions and history are staff-only and must never appear on public pages.

## 12. Template eligibility and certificate display **[Available now]**

`GET /issuance/templates` returns every template with `issuable` and, if not issuable, a `reason`:

| Reason                               | Meaning for staff                                 |
| ------------------------------------ | ------------------------------------------------- |
| `template_not_published`             | Draft                                             |
| `template_archived`                  | Retired; existing credentials unaffected          |
| `template_version_unpublished`       | No published version                              |
| `template_version_not_issuable`      | Historical reconstruction from V1 data; view-only |
| `template_expiration_policy_invalid` | Configuration problem; contact an administrator   |

Issuable templates also carry `expirationPolicy`, `certificateLayout` (`template_version` or `organization_default`), and `certificateSection` (whether the certificate card is shown). Issuance can still fail with `certificate_layout_unavailable` if the template inherits the default layout and none is configured.

## 13. Expiration controls **[Available now]**

- Template default (never, relative such as 12 months, or a fixed date), shown before submitting.
- Override: never, a date (valid through the end of that Pacific day, P2), or a date-time with an explicit offset.
- The expiration cannot precede the issue date.
- Registry shows expiration and computed validity; "Soonest expiring" sort.
- Expired credentials need no action; validity changes automatically.

## 14. Required interface states

| State        | Sources                                                                                                                                                                                       |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Empty        | Settings not configured (`configured: false` blocks issuance); no issuable templates; no registry or recipient results; credential with no corrections; migrated credential with no V2 events |
| Loading      | Every request; issuance and corrections take about 1–2 s on staging (synthetic measurement), so the submit control must show progress and prevent double submission                           |
| Validation   | `400 validation_error` with `details.reason` or field-level `details.issues` (paths only, never values)                                                                                       |
| Conflict     | `409 conflict` with `details.reason` (stale version, ambiguity, lifecycle rule, template not issuable); some include `currentVersion`, `candidates`, or `fields`                              |
| Retryable    | `409 concurrent_update` or `503 dependency_unavailable` with `retryable: true`: offer retry (issuance retries reuse the idempotency key)                                                      |
| Permission   | `401` (signed out, expired, invited, disabled, no profile): return to sign-in with a return path. `403` (CSRF): refresh the token and retry once                                              |
| Not found    | `404`                                                                                                                                                                                         |
| Server error | `500` with a generic message only                                                                                                                                                             |

The complete reason list is in [CREDENTIAL_ENGINE.md §24](./CREDENTIAL_ENGINE.md#error-states).

## 15. Responsive and accessibility requirements

- WCAG 2.1 AA as the minimum target (contrast, keyboard operation, visible focus, labels, error identification, status messages announced to assistive technology).
- Every page has exactly one `h1` at every breakpoint.
- Tables (registry, history, staff) must remain usable on narrow screens without losing actions.
- Destructive confirmations must be accessible dialogs.
- Times and dates labelled with the timezone (P1).
- **[Missing information]**: supported browsers and minimum screen width.

### Mandatory: invitation dialog focus management

Recorded in Phase 3 ([AUTH.md](./AUTH.md#phase-6-accessibility-follow-up)): the invitation dialog has `role="dialog"`, `aria-modal`, and a labelled title, but no focus trap and no focus restoration. Phase 6 must:

1. Move focus into the dialog when it opens.
2. Keep Tab and Shift+Tab inside the dialog while it is open.
3. Close on Escape.
4. Return focus to the control that opened it when it closes.

The same behavior applies to every new dialog (revoke, delete, restore, correction preview).

## 16. Phase 3 login design issues requiring redesign

**[Missing information]**: the owner's specific feedback on the Phase 3 login screens is not recorded in the repository. The owner should list it. Issues observable in the current code (`apps/web/src/pages/auth/LoginPage.tsx`, `components/auth/AuthLayout.tsx`):

- Below the large breakpoint the branded panel, which holds the page's only `h1`, is hidden, so small screens have no `h1`.
- The form disables native validation (`noValidate`) and shows only a general error message; there are no field-level errors.
- The error message uses hard-coded colors instead of the theme tokens.
- A layout row built for two items holds only the "Forgot password?" link.
- Secondary text on the dark panel (`text-white/55`) may not meet contrast requirements; verify.
- The help footer names a team but gives no contact method.

Phase 3 captured screenshots in `engineering/screenshots/` (login, forgot and reset password, accept invite, staff and admin portals, staff accounts, invitation dialog).

## 17. Public recipient and certificate experience **[Future: Phase 12]**

Requirements known now:

- Preserve existing public URLs (`/badges/<slug>/`) and the V1 sections: recipient, meaning, criteria, issuer trust, evidence, skills, pathway, certificate. Respect each template's section toggles, including badge-only templates that hide the certificate card.
- Show validity from the engine: valid, expired, revoked; deleted credentials must look exactly like missing ones.
- A historical digest must be shown as superseded, never as the current credential.
- Never show email, staff, evidence that is not public, revisions, or internal fields. The integrity digest must be described as an integrity check, not a digital signature.
- Certificate download: V1 renders the PDF in the browser from the stored layout. Certificate rendering has no assigned phase yet.
- **[Decision needed]**: public registry, email lookup, and the shared public password (section 3).
- **[Missing information]**: recipient-facing sharing (for example to professional networks) beyond copying the URL.

## 18. Existing versus future capability summary

| Area                                                                                                   | Status                                                                   |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Staff sign-in, invitations, staff management                                                           | **[Available now]** (UI is a functional foundation; redesign in Phase 6) |
| Single issuance, registry, detail, history, corrections, lifecycle, verification, recipients, settings | **[Available now]** (API only; no screens)                               |
| Template editing and artwork                                                                           | **[Future: Phase 9]**                                                    |
| Bulk issuance                                                                                          | **[Future: Phase 10]**                                                   |
| Integrations (generator, widget)                                                                       | **[Future: Phase 11]**                                                   |
| Public pages and lookup                                                                                | **[Future: Phase 12]**                                                   |
| Award email                                                                                            | **[Future: Phase 13]**                                                   |
| Analytics, logs, backups                                                                               | **[Future: Phase 14]**                                                   |
| Certificate rendering and editor                                                                       | Not assigned                                                             |
| One-off badges, dashboard statistics, exports, public registry                                         | **[Decision needed]**                                                    |
