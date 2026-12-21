# Credential engine (Phase 5)

The credential engine is the single backend authority for issuing, correcting, revoking, deleting, restoring, verifying, and listing credentials. It lives in `apps/api/src/modules/credentials/` inside the existing Fastify modular monolith. There is no new service, worker, queue, Redis, or paid infrastructure.

Phase 5 is backend-only. No staff or public screens were built. Public verification and artifact routes, award email, bulk issuance, the template editor, and certificate rendering belong to later phases (see [Future integration boundaries](#21-future-integration-boundaries)).

## Owner-approved product policies

The owner formally approved these eight policies during the Phase 5 final review (2026-12-21). They are product policies, not provisional engineering assumptions. The engine implements each one, and the [UI/UX handoff](./UI_UX_HANDOFF.md) carries them into Phase 6 design.

| #   | Policy                                                                                                         | Where it is enforced                                                                                       |
| --- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| P1  | The organization timezone is **America/Los_Angeles**, including daylight saving time                           | Settings `timezone` (default and V1 activation); local-midnight arithmetic in `expiration.ts`; SQL trigger |
| P2  | A date-only expiration is valid **through the end of that local day**                                          | `expires_at` = start of the next local day (exclusive); SQL/TypeScript parity tests across DST             |
| P3  | Revocation is **permanent** through ordinary management. There is no un-revoke                                 | Lifecycle matrix in `lifecycle.ts` and the `credentials_guard_update` trigger                              |
| P4  | Restoring a deleted credential returns it to its **prior status** and keeps the original credential ID and URL | `pre_deletion_status`; id, slug, and public path are immutable                                             |
| P5  | Corrections to a revoked credential are allowed, but **do not restore validity**                               | Corrections never change status; validity precedence puts `revoked` above `valid`                          |
| P6  | Changing the issue date **does not move the expiration**                                                       | `corrections.ts`; an expiration earlier than the new issue date is refused (`expiration_before_issue`)     |
| P7  | Recipients are matched automatically **only** on an unambiguous match of normalized name and email             | `recipient.mode = auto`; anything else is `409 recipient_ambiguous` with candidates                        |
| P8  | Registry totals are **capped at 10,000**, and the API states when the cap is reached                           | `includeTotal` returns `total: { count, capped }`; `capped: true` means "more than 10,000"                 |

## 1. Architecture

```text
HTTP (routes.ts, /api/v1/*)            CLI (scripts/v2/legacy-migration-runner.ts)
  CSRF -> active-staff session -> Zod     conflicts / resolve-conflicts (synthetic only)
            |                                         |
            v                                         v
  issuance.ts  corrections.ts  lifecycle.ts   migration/conflicts.ts
  recipients.ts  settings.ts  templates.ts      (reuses the same in-transaction
  registry.ts  verification.ts                    lifecycle and correction functions)
            |                                         |
            +---------- db.ts: one pg transaction per operation ----------+
                        (lock_timeout 5s, statement_timeout 20s)
                                      |
               PostgreSQL triggers and constraints (final authority)
```

Design rules:

- **One issuance path.** `issueCredential` in `issuance.ts` is the only code that inserts V2 credentials. Future entry points (staff UI, bulk issuance, integrations) must call it.
- **The database is the last line of defense.** Lifecycle transitions, immutability, the expiration shape, revision bookkeeping, artifact preservation, and identifier reservations are enforced by triggers and check constraints, not only by TypeScript. A bug in application code produces an error instead of corrupt data.
- **Every mutation is one transaction.** The domain change, the history row (event or revision), and the audit row commit together or not at all.
- **Validity is computed, never stored.** Expiration needs no scheduled job. SQL (`credential_effective_validity`) and TypeScript (`validity.ts`) implement the same rule, and hosted tests assert they agree.
- **Clients never supply trusted content.** Request schemas are `.strict()`. Identifiers, slugs, status, template content, issuer fields, and staff attribution are always resolved by the server.

| File                        | Responsibility                                                                         |
| --------------------------- | -------------------------------------------------------------------------------------- |
| `issuance.ts`               | Authoritative issuance, idempotency, issue-date and expiration resolution              |
| `identifiers.ts`            | V1-format id allocation and slug construction                                          |
| `recipients.ts`             | Recipient directory, normalization, issuance-time resolution                           |
| `templates.ts`              | Published-version resolution, issuance eligibility, minimal publish/archive primitives |
| `records.ts`                | V1-shaped issue record, effective record, and portable artifact generation             |
| `expiration.ts`             | Expiration types, policies, timezone arithmetic, legacy expiration typing              |
| `validity.ts`               | Computed validity (TypeScript mirror of the SQL function)                              |
| `lifecycle.ts`              | Revoke, delete, restore; transition matrix; history read                               |
| `corrections.ts`            | Versioned corrections, digest recomputation, artifact supersession                     |
| `verification.ts`           | Verification by id, slug, or digest; internal and public-safe representations          |
| `registry.ts`               | Filtered, sorted, keyset-paginated registry                                            |
| `settings.ts`               | Credential engine settings (prefix, public URL, issuer fallbacks, timezone)            |
| `audit.ts`                  | Audit rows (sanitized metadata) and the `credential_events` outbox                     |
| `repository.ts`             | Row mapping and loading (with optional row lock)                                       |
| `views.ts`                  | Staff-only internal view and registry row shapes                                       |
| `db.ts`                     | Transactions, advisory locks, safe database error mapping                              |
| `routes.ts`                 | Versioned authenticated HTTP API                                                       |
| `shared/src/credentials.ts` | Zod request contracts shared with the future frontend                                  |

## 2. Domain responsibilities

| Concept            | Owner                     | Notes                                                                                    |
| ------------------ | ------------------------- | ---------------------------------------------------------------------------------------- |
| Credential         | `credentials` row         | Issue-time snapshots are immutable; the effective (corrected) representation is separate |
| Recipient          | `recipients` row          | Directory entry only. No Auth account. Email is not a unique identity key                |
| Template version   | `badge_template_versions` | Immutable once published; a credential references exactly one                            |
| Certificate layout | `certificate_layouts`     | Linked from the template version; frozen into the credential's template snapshot         |
| Lifecycle event    | `credential_events`       | Append-only outbox                                                                       |
| Correction         | `credential_revisions`    | Append-only before/after effective state                                                 |
| Audit              | `audit_logs`              | Identifiers and short codes only; no personal data                                       |

## 3. Issuance workflow

`POST /api/v1/credentials` with an `Idempotency-Key` header. Everything below runs in one transaction:

1. Take a transaction advisory lock on the idempotency key. If the key was used before, return the original credential (`200`, `replayed: true`) when the canonical request hash matches, or `409 idempotency_key_reused` when it does not.
2. Load credential engine settings. Issuance fails closed with `409 credential_settings_missing` until settings are saved or the migrated V1 site configuration is explicitly activated.
3. Resolve the template on the server (`for share` lock on the template row): it must be `published`, have a published current version, and carry an issuable snapshot (see [Template version resolution](#6-template-version-resolution)). Resolve its certificate layout: the version's own layout, else the organization default (see [Certificate layout associations](#7-certificate-layout-associations)).
4. Validate the recipient name, issue date (defaults to today in the organization timezone; future dates are rejected), and expiration.
5. Build the template snapshot (V1 `mergeTemplateFields` semantics with settings fallbacks) and reject incomplete templates (`409 template_incomplete`).
6. Resolve or create the recipient (see [Recipient reconciliation](#5-recipient-reconciliation)).
7. Allocate the identifier and build the slug.
8. Insert the credential with its recipient snapshot, template snapshot, V1-shaped `issue_record`, original integrity digest, typed expiration, and `issued_by_staff_id`.
9. Generate and insert the three portable artifacts.
10. Insert the idempotency record, the `issued` event, and the `credential.issue` audit row.

Nothing is emailed or published. The committed `issued` event is the boundary that later phases consume.

## 4. Identifier allocation

IDs use the V1 format `${PREFIX}-YYYYMMDD-NNNN` (prefix from settings, slugified and upper-cased exactly as V1 `buildCredentialId`). The slug is V1 `buildBadgeSlug`: `slugify(name-title)-<lower-case id>`.

`allocateCredentialId` (in the issuance transaction):

1. Ensures a `credential_identifier_counters` row exists for the stem and locks it `for update`. Concurrent issuers on any process serialize on that row.
2. Takes the next sequence as one past the highest of: the counter, every existing credential id with that stem (active **and deleted**, migrated or not), and every reserved id with that stem.
3. Updates the counter.

Consequences:

- Deleted ids (`identifier_reserved`) and reserved ids are never reallocated.
- Losing or resetting a counter row is harmless: the allocator recomputes from existing ids.
- The credentials primary key remains the authoritative uniqueness guarantee.
- The insert trigger rejects a V2 credential whose id or slug is in `credential_identifier_reservations`.

`credential_identifier_reservations` holds identifiers that must never be issued: well-formed V1 ids of records the migration could not import (`legacy_v1_unimportable`, written by `apply`) and administrative holds. Reservations are immutable and cannot be created for an id or slug that already belongs to a credential.

Sequences are per stem (per prefix and issue date). Four digits are padding, not a cap: the 10,000th credential on one day becomes `…-10000`.

## 5. Recipient reconciliation

Recipients never receive accounts, and the engine never merges recipients silently.

Normalization: names are Unicode NFC, trimmed, with whitespace runs collapsed (case and diacritics kept). Emails are NFC, trimmed, and lower-cased (V1 `normalizeEmail`); matching is exact on that value.

Issuance `recipient.mode`:

| Mode             | Behavior                                                                                                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `auto` (default) | Serialized per normalized email by an advisory lock. Unknown email: create a recipient. Exactly one recipient with that email **and** the same name key: reuse it. Anything else: `409 recipient_ambiguous` with candidate ids and display names |
| `existing`       | Use that recipient. Its email must match the issued email (`409 recipient_email_mismatch`)                                                                                                                                                       |
| `create_new`     | Always create a new recipient (for two different people who share an email)                                                                                                                                                                      |

Updating a recipient profile (`PATCH /api/v1/recipients/:id`, optimistic `expectedVersion`) never changes issued credentials. Only an audited correction changes what a credential states.

## 6. Template version resolution

Issuance uses the template's `current_published_version_id`, resolved on the server. Clients send only `templateId`.

| Snapshot schema                                                      | Issuable?                            | Expiration policy                                |
| -------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------ |
| `ebadges-template-version/1` (V2 published)                          | Yes                                  | Required `expirationPolicy` in the version       |
| `legacy-v1-template-version/1` with `provenance: catalog_definition` | Yes                                  | Never expires (V1 had no expiration)             |
| `legacy-v1-template-version/1` reconstructed from issued credentials | No (`template_version_not_issuable`) | Records what was issued, not a complete template |

Other rejection reasons: `template_archived`, `template_not_published`, `template_version_unpublished`, `template_expiration_policy_invalid`, `certificate_layout_unavailable` (the version inherits the organization default and none is configured), and `404` for unknown templates. Rejected issuance has no side effects (no recipient, counter, credential, event, or audit row), which hosted tests verify.

`publishTemplateVersion` and `archiveTemplate` are minimal service primitives used by tests and future phases. Publishing is idempotent by content hash and creates a new immutable version; archiving blocks new issuance and leaves existing credentials untouched. There is no template editor and no HTTP route for these in Phase 5.

## 7. Certificate layout associations

**What V1 does (inspected in the final review):**

- Every V1 template inherits the **global certificate template** unless "Use template-specific certificate coordinates" is enabled (`certificateTemplateOverrideEnabled`), in which case its own layout applies (`getCertificateTemplateForTemplate` in `lib/store.js`). The template's own certificate background, when set, replaces the inherited background.
- V1 issuance always requires a badge image **and** a certificate background (`createBadgeRecord` in `server.js`), and every issued record stores the applied layout (`certificateTemplateApplied`). V1 therefore never issues a credential without certificate configuration.
- V1 supports **badge-only presentation**: a template can hide the certificate download card (`verificationSections.certificate = false`, the "Certificate download card" toggle in the template form). The public page then omits the certificate section (`lib/site-generator.js`), but the record still carries its certificate configuration.
- Older V1 records may lack `certificateTemplateApplied`; the migration reconstructs their template versions with no layout (`certificate_layout_id` null), which the Phase 2 schema already allows.

**V2 semantics (matching V1, without imposing a template-specific layout):**

| Configuration                                 | V2 behavior                                                                                                                                        |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Version with its own layout                   | Uses it (V1 template override, or a migrated catalog version whose effective layout was resolved at migration time). Source `template_version`     |
| Version with no layout                        | Inherits the organization default certificate layout (`defaultCertificateLayoutId` in settings; V1 global template). Source `organization_default` |
| No version layout and no organization default | Issuance refused with `409 certificate_layout_unavailable`, no side effects                                                                        |
| Certificate section hidden (badge-only)       | Issuable. `verificationSections.certificate = false` is frozen into the snapshot for Phase 12 to honor                                             |
| Reconstructed historical version, no layout   | Preserved as-is; not issuable (it records what was issued, not a template)                                                                         |

- `publishTemplateVersion` accepts `certificateLayoutId: null` (inherit). Settings validate that `defaultCertificateLayoutId` exists (`409 certificate_layout_not_found`). Activating migrated V1 settings sets it from the migrated V1 global certificate template (`legacy_v1_certificate_default`).
- At issuance the resolved layout configuration (with the template background, as in V1) is copied into the issue-time template snapshot (`certificateTemplateApplied`), and the association is recorded in `issue_record._v2.certificateLayout = { id, source }` and in the `credential.issue` audit metadata. Changing the organization default later never rewrites issued credentials (hosted test).
- The template list (`GET /issuance/templates`) reports `certificateLayout` (`template_version` or `organization_default`) and `certificateSection` (whether the certificate card is shown).
- V1, like V2, requires a certificate background at issuance (`template_incomplete` lists `certificateBackground`). Relaxing that for badge-only templates would go beyond V1 and is left to the Phase 9 template editor decision.
- Published-version and referenced-layout immutability triggers from Phase 2 keep associations permanent. No schema change was needed. PDF or image rendering and the certificate editor are not implemented.

## 8. Lifecycle transition matrix

Persisted status values: `valid`, `revoked`, `invalid`, `identifier_reserved` (deleted). The matrix is enforced in `lifecycle.ts` and again by the `credentials_guard_update` trigger.

| Action  | From                          | To                            | Rules                                                                                                                                             |
| ------- | ----------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| revoke  | `valid`                       | `revoked`                     | Terminal. Sets `revoked_at` once. There is no un-revoke                                                                                           |
| delete  | `valid`, `revoked`, `invalid` | `identifier_reserved`         | Requires `confirmId` equal to the credential id. Records `pre_deletion_status`; id and slug stay reserved                                         |
| restore | `identifier_reserved`         | exactly `pre_deletion_status` | Restoring never undoes a revocation. Migrated V1 deletions restore to their V1 status; unknown prior status is refused (`restore_target_unknown`) |

All other transitions are rejected (`409` with `already_revoked`, `already_deleted`, `not_deleted`, `credential_deleted`, or `transition_not_allowed`). Every action requires a reason (3–1000 characters) and `expectedVersion`, and writes one event and one audit row. Expiration is not a status: an expired credential is still `valid` in storage and is reported as `expired` validity.

`invalid` exists only on migrated V1 records; V2 never sets it.

## 9. Expiration semantics

Expiration is first-class on every credential:

| `expiration_kind` | Columns                                                   | Meaning                                                                                                                                             |
| ----------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`            | all null                                                  | Never expires                                                                                                                                       |
| `date`            | `expires_on`, `expiration_timezone`, derived `expires_at` | Valid through the **end** of `expires_on` in that timezone. `expires_at` is the exclusive instant (start of the next local day), derived by trigger |
| `timestamp`       | `expires_at`                                              | Valid while `now < expires_at` (exclusive)                                                                                                          |
| `unresolved`      | all null                                                  | Legacy value that could not be typed. Never reported as valid (validity `inconsistent`)                                                             |

`expiration_source` records where the value came from: `template_default`, `issuance_override`, `legacy_v1`, `correction`, or `legacy_conflict_resolution`.

Constraints: the column shape must match the kind, `never_expires` must equal `kind = 'none'`, date expirations cannot precede the effective issue date, timestamp expirations cannot precede the issue day, and timezone values must be safe IANA-shaped names.

**Issuance input** (`expiration.mode`): `template_default` (apply the version's policy), `never`, `date` (`YYYY-MM-DD`, interpreted in the organization timezone), or `timestamp` (ISO-8601 with an explicit `Z` or offset; zone-less values are rejected).

**Template policies:** `never`; `relative` (`days`, `months`, or `years`; month and year arithmetic clamps to month end, so 2028-02-29 plus one year is 2029-02-28); `fixed_date`.

**Timezone:** settings carry an IANA `timezone`; activation from V1 defaults it to `America/Los_Angeles` (owner-approved policy P1). DST transitions are handled by computing local midnight per date; hosted tests compare the TypeScript and PostgreSQL results across both 2027 DST changes.

**Validity precedence** (identical in SQL and TypeScript): `deleted` > `revoked` > `invalid` > `inconsistent` > `expired` > `valid`.

**Legacy expiration** (`typeLegacyExpiration`, used by the migration planner): V1 code always writes `neverExpires: true` and never writes an expiration value, so production expiration patterns are **unknown** until an authorized snapshot is reviewed. The planner never infers a favorable answer:

- `neverExpires: true` with no expiration keys becomes `none`.
- A valid `YYYY-MM-DD` value becomes a `date` expiration in `America/Los_Angeles`.
- A zoned ISO timestamp becomes a `timestamp` expiration.
- Zone-less timestamps, malformed or calendar-invalid values, contradictory values, `neverExpires: false` with no value, non-boolean `neverExpires`, and expirations before the issue date block the record for review.
- Typed expiring records are flagged `expiring_credential_typed` (review severity). The original value stays verbatim in `legacy_record`.

## 10. Correction and revision model

`POST /api/v1/credentials/:id/corrections` with `expectedVersion`, `reason`, and one or more of `recipientName`, `recipientEmail`, `issueDate`, `expiration`, `evidenceUrl`, `evidenceText`.

- Never change: id, slug, public path, template and template version, recipient link, issue-time snapshots, original digest, issuer, staff attribution.
- The effective columns change, `current_revision` increments, and a `credential_revisions` row stores the full previous and new effective state, the changed fields, the reason, and the actor. A deferred constraint trigger refuses to commit a correction without its matching revision row.
- The current integrity digest is recomputed from the effective record. Verification still resolves the original digest and every superseded revision digest (`credential_revisions_verification_hash_idx`).
- Artifacts are regenerated. Each superseded artifact, including migrated V1 artifacts, is first copied to `credential_artifact_revisions`; a trigger refuses replacement otherwise.
- Changing the issue date does **not** recompute the expiration. If the result would expire before the new issue date, the correction is refused (`409 expiration_before_issue`) and staff must correct the expiration too.
- Deleted credentials cannot be corrected (`409 credential_deleted`); restore first. Revoked credentials can be corrected (for example, a misspelled name on a revoked record); the correction never restores validity (policy P5).
- A request that changes nothing is `400 no_changes`.

## 11. Verification behavior

`GET /api/v1/verification?id=…` (or `slug=…` or `hash=…`, exactly one) is staff-only in Phase 5.

| Outcome        | Meaning                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------ |
| `valid`        | Active, unexpired, integrity checks pass                                                                           |
| `expired`      | Active, past `expires_at`                                                                                          |
| `revoked`      | Revoked                                                                                                            |
| `deleted`      | Deleted (`identifier_reserved`)                                                                                    |
| `invalid`      | Migrated record V1 marked invalid                                                                                  |
| `inconsistent` | Integrity check failed, unresolved expiration, unknown status, or a digest that matches more than one credential   |
| `superseded`   | Digest lookup only: the digest matches a **historical** representation of a credential that is otherwise valid now |
| `missing`      | No credential matches                                                                                              |

Malformed lookups are `400 lookup_malformed`, not outcomes. Integrity checks: the public path matches the slug, the record identity matches, the original digest matches the issue record (V2 credentials), and the current digest matches the effective record (V2 credentials and corrected legacy credentials).

**Historical digests.** Every verification result separates four facts:

| Field                                             | Meaning                                                                                                          |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `digest.matched`                                  | Whether the presented digest matches any stored representation (digest lookups only; `digest` is null otherwise) |
| `digest.representation`, `digest.matchedRevision` | `current`, `original` (revision 0), or `superseded_revision` (revision n)                                        |
| `digest.isCurrentRepresentation`                  | True only when the digest matches the credential's current effective record                                      |
| `currentStatus`, `currentValidity`                | The credential's stored status and effective validity **now**, independent of the presented digest               |

`outcome` is `valid` only for the current representation of a currently valid credential. A historical digest of a currently valid credential is `superseded`; a historical digest of a revoked, expired, deleted, invalid, or inconsistent credential reports that current outcome. A historical match is therefore never reported as currently valid. The public-safe projection carries `outcome`, `currentValidity`, and `integrity.isCurrentRepresentation`.

**How lifecycle changes affect digests and artifacts:**

| Change      | Current digest                           | Historical digests                                                                                  | Artifacts                                                                             |
| ----------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Correction  | Recomputed from the new effective record | Original and every superseded digest still resolve, as `superseded` or the current negative outcome | Regenerated; each superseded artifact copied to `credential_artifact_revisions` first |
| Expiration  | Unchanged                                | Resolve to `expired`                                                                                | Unchanged (expiry is computed; `validUntil` already present)                          |
| Revocation  | Unchanged                                | Resolve to `revoked`                                                                                | Unchanged (Phase 12 must render revoked status from validity, not artifacts)          |
| Deletion    | Unchanged                                | Resolve to `deleted`; public projection `missing`                                                   | Unchanged and retained; no route serves them                                          |
| Restoration | Unchanged                                | Resolve to the restored status's outcome                                                            | Unchanged                                                                             |

Hosted tests cover historical digests after correction, expiration, revocation, deletion, and restoration (both a revoked and a never-revoked credential).

Two representations exist:

- **Internal** (served now, staff only): full internal view, checks, digest result, current status and validity.
- **Public-safe** (`toPublicVerification`, not served by any route in Phase 5): deleted is indistinguishable from missing; no email, staff ids, evidence, revision history, or internal fields; `unresolved` expiration appears as `unknown`.

The digest is a SHA-256 integrity value over the fields V1 hashes. It shows the stored record was not altered relative to the stored digest. **It is not a cryptographic digital signature** and does not prove who issued the credential.

## 12. Artifact generation

Three artifacts per credential, generated with the ported V1 builders from the effective record: `details_json` (V1 `toPublicBadge`), `open_badge_json`, and `credential_json`. Expiring credentials add `validUntil` to the latter two. Recipient email and internal fields are never included. Output is deterministic for a given record and the settings captured at issue time (`issue_record._v2.siteConfig`), so later settings changes do not silently alter existing artifacts.

Artifacts carry `origin` (`legacy_v1` or `v2_generated`) and `credential_revision`. Artifacts are stored only; no route serves them in Phase 5, and no formal Open Badges or Verifiable Credentials conformance is claimed.

## 13. Database schema

Migrations: `20261221150000_phase5_credential_engine.sql` and `20261221150100_phase5_revision_hash_index.sql` (forward-only, additive; earlier migrations unchanged; `app_schema_meta` unchanged). Details are in [DATABASE.md](./DATABASE.md).

New `credentials` columns: typed expiration (`expiration_kind`, `expires_on`, `expires_at`, `expiration_timezone`, `expiration_source`), `issued_by_staff_id`, `issue_record`, effective representation (`effective_recipient_name`, `effective_recipient_email`, `effective_issue_date`, `effective_details`, `current_revision`, `current_verification_hash`), `row_version`, `revoked_at`, `pre_deletion_status`.

New tables: `credential_identifier_reservations`, `credential_identifier_counters`, `credential_revisions`, `credential_events`, `credential_issuance_requests`, `credential_artifact_revisions`, `legacy_conflict_resolutions`. `recipients` gained `row_version`. `credential_artifacts` gained `origin` and `credential_revision`.

Functions: `credential_effective_state(credentials)` and `credential_effective_validity(status, deleted_at, kind, expires_at, at)`.

## 14. API contracts

All routes are under `/api/v1`, require an **active** staff session, and return `{ ok: true, … }` or the standard error body `{ ok: false, error: { code, message, details? } }`. Mutations also require the double-submit CSRF header. Request bodies and queries are strict Zod schemas from `shared/src/credentials.ts`; unknown keys are rejected with `400 validation_error` (with field paths, never values).

| Method | Path                                   | Purpose                                                  | Body / query                                                                                                                |
| ------ | -------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/issuance/templates`                  | Templates with issuability and reason                    | —                                                                                                                           |
| POST   | `/credentials`                         | Issue (header `Idempotency-Key`, 16–128 `[A-Za-z0-9_-]`) | `templateId`, `recipientName`, `recipientEmail`, `recipient?`, `issueDate?`, `expiration?`, `evidenceUrl?`, `evidenceText?` |
| GET    | `/credentials`                         | Registry                                                 | See [Registry](#15-registry-query-capabilities)                                                                             |
| GET    | `/credentials/:id`                     | Internal view                                            | —                                                                                                                           |
| GET    | `/credentials/:id/history`             | Events and revisions                                     | —                                                                                                                           |
| GET    | `/credentials/:id/artifacts`           | Stored artifacts                                         | —                                                                                                                           |
| POST   | `/credentials/:id/corrections`         | Correct                                                  | `expectedVersion`, `reason`, `changes`                                                                                      |
| POST   | `/credentials/:id/revoke`              | Revoke                                                   | `expectedVersion`, `reason`                                                                                                 |
| POST   | `/credentials/:id/delete`              | Delete                                                   | `expectedVersion`, `reason`, `confirmId`                                                                                    |
| POST   | `/credentials/:id/restore`             | Restore                                                  | `expectedVersion`, `reason`                                                                                                 |
| GET    | `/verification`                        | Verify                                                   | exactly one of `id`, `slug`, `hash`                                                                                         |
| GET    | `/recipients`                          | Recipient directory                                      | `q?`, `email?`, `limit?`, `cursor?`                                                                                         |
| POST   | `/recipients`                          | Create recipient (never merges)                          | `displayName`, `email`                                                                                                      |
| GET    | `/recipients/:id`                      | Recipient                                                | —                                                                                                                           |
| PATCH  | `/recipients/:id`                      | Update directory profile                                 | `expectedVersion`, `displayName?`, `email?`                                                                                 |
| GET    | `/recipients/:id/credentials`          | Recipient's credentials                                  | Registry query                                                                                                              |
| GET    | `/credential-settings`                 | Settings and `configured` flag                           | —                                                                                                                           |
| PUT    | `/credential-settings`                 | Save settings                                            | `expectedUpdatedAt` (null for first save), `settings`                                                                       |
| POST   | `/credential-settings/activate-legacy` | Activate migrated V1 site configuration                  | `expectedUpdatedAt`, `sourceSettingKey?`                                                                                    |

Status codes: `201` issue (new) or recipient created; `200` otherwise, including idempotent replay; `400` validation; `401` no or invalid session (including disabled staff); `403` CSRF failure (checked before the session, so an anonymous request without CSRF gets `403`); `404` not found; `409` conflicts and stale versions; `503 dependency_unavailable` with `retryable: true` when the database is unreachable or the pool is exhausted; `500` with a generic message.

`POST /api/public/issue` still returns `501`. No `/api/public/*` credential route exists.

## 15. Registry query capabilities

`GET /api/v1/credentials`:

| Parameter                   | Values                                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `q`                         | ID prefix, slug prefix, or case-insensitive name substring                                                 |
| `email`                     | Exact normalized recipient email                                                                           |
| `templateId`, `recipientId` | Exact                                                                                                      |
| `status`                    | Comma list of `valid`, `revoked`, `invalid`, `identifier_reserved`                                         |
| `validity`                  | Comma list of `valid`, `expired`, `revoked`, `deleted`, `invalid`, `inconsistent` (computed at query time) |
| `origin`                    | `legacy_v1` or `v2`                                                                                        |
| `issuedFrom`, `issuedTo`    | Effective issue date range (inclusive)                                                                     |
| `includeDeleted`            | `true` to include deleted (default excludes them unless `status` asks for them)                            |
| `sort`                      | `issued_desc` (default), `issued_asc`, `id_asc`, `id_desc`, `name_asc`, `expires_asc`                      |
| `limit`                     | 1–100 (default 25)                                                                                         |
| `cursor`                    | Opaque keyset cursor bound to the sort                                                                     |
| `includeTotal`              | `true` adds `total: { count, capped }`, counted up to 10,000                                               |

Every sort ends with the primary key, so ordering is total and pagination has no gaps or duplicates under concurrent inserts. There is no `OFFSET`. Name search is a bounded substring scan (no trigram extension on this project).

**Query plans** (hosted staging, 2,054 rows, `EXPLAIN ANALYZE` of the first 25-row page; server execution time, no network):

| Sort / query   | Plan                                                                              | Execution  |
| -------------- | --------------------------------------------------------------------------------- | ---------- |
| `issued_desc`  | Index scan `credentials_effective_issue_idx`                                      | ≈ 0.5 ms   |
| `issued_asc`   | Same index, backward                                                              | ≈ 0.5 ms   |
| `id_asc`       | Index scan `credentials_pkey`                                                     | ≈ 0.5 ms   |
| `id_desc`      | Same index, backward                                                              | ≈ 0.5 ms   |
| `name_asc`     | Index scan `credentials_effective_name_idx`                                       | ≈ 0.6 ms   |
| `expires_asc`  | Sequential scan and sort (no index on the `coalesce(expires_at, 'infinity')` key) | ≈ 10–12 ms |
| Name substring | Sequential scan and sort                                                          | ≈ 3 ms     |

The hosted test asserts that the five indexed sorts are served in index order. `expires_asc` and name substring search grow linearly with the table. No index was added in Phase 5 (no speculative optimization); an expression index for `expires_asc` and a trigram index for name search are candidates if measurements at realistic volume (Phase 10 or 15) show a need.

## 16. Authorization requirements

- Every credential route requires an active staff profile. Invited, disabled, and profile-less users are refused; disabling a staff member invalidates their existing session on the next request.
- Mutations require CSRF. There is no unauthenticated issuance and no public route.
- Database: credential and recipient writes were revoked from `authenticated`; writes happen only through the server's guarded pool. New tables force RLS; active staff may read history tables; `anon` has no access. Counters and idempotency records are not readable by `authenticated`.
- Migration conflict resolution runs only from the guarded CLI on the authoritative staging project, against synthetic namespaces, with an active staff id.

## 17. Transactions and concurrency

| Concern                          | Mechanism                                                                                                                                                                                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Duplicate ids                    | Locked per-stem counter row plus the primary key                                                                                                                                                                   |
| Duplicate issuance on retry      | Advisory lock on the idempotency key plus `credential_issuance_requests` primary key                                                                                                                               |
| Duplicate recipients in `auto`   | Advisory lock per normalized email                                                                                                                                                                                 |
| Lost updates                     | `row_version` (`expectedVersion`) on credentials and recipients; `expectedUpdatedAt` on settings                                                                                                                   |
| Conflicting lifecycle/correction | `select … for update` on the credential; the loser gets `409 stale_credential`                                                                                                                                     |
| Template archived mid-issuance   | `for share` lock on the template row                                                                                                                                                                               |
| Lock waits                       | `lock_timeout` 5 s and `statement_timeout` 20 s. Lock or serialization failures map to `409 concurrent_update` with `retryable: true`; clients may retry the same request (issuance with the same idempotency key) |
| Database unavailable             | Pool connect timeout, refused or terminated connections, `08xxx`, `53300`, `57P0x` map to `503 dependency_unavailable` with `retryable: true`                                                                      |

**Runtime pool (reviewed in the final review).** The API uses one process-wide pool (`getSharedPgPool`): at most 3 connections, 5 s connect timeout, 10 s idle timeout, verified TLS, and the authoritative project identity guard. The test-only pools (6 + 4 connections, 60 s connect timeout) are created by the hosted test file and do not change runtime defaults. Every engine transaction goes through `db.ts`:

- `inTransaction`: `begin`, `set local lock_timeout = '5s'`, `set local statement_timeout = '20s'`. `inReadTransaction`: read-only, `statement_timeout = '15s'`. `set local` settings end with the transaction and never leak to the next pool user.
- The client is released in `finally` on success and failure; a client whose rollback fails is destroyed instead of returned to the pool. Connect failures are mapped (unit tests with a fake pool).
- Retryable errors (`409 concurrent_update`, `503 dependency_unavailable`, both with `retryable: true`) are distinct from validation (`400 validation_error`) and integrity failures (`409 integrity_rule`, no `retryable`).
- Concurrency control is entirely in PostgreSQL (row locks, advisory transaction locks, constraints). Nothing relies on process-local locks, so several API instances are safe.
- Staff-profile and staff-directory lookups previously opened a new single-connection pool (and TLS handshake) per call. They now use the shared pool, which bounds connections per process at 3.

**Phase 10 capacity note.** The staging session pooler admits 15 clients in total. Measured from a laptop, one issuance takes about 1.6 s of mostly network round trips (about 20 statements); with 3 connections per instance that is roughly 2 issuances per second per instance before same-region latency gains, and issuances for one issue date serialize on the identifier counter row. Phase 10 bulk issuance should call `issueCredential` per row with per-row idempotency keys, bounded concurrency no higher than the pool size, retries on `retryable: true`, and a measurement on Render in the same region before sizing. No workers, Redis, or paid infrastructure are needed for the measured volumes.

Hosted tests cover 20 concurrent issuances from two independent pools, six concurrent `auto` resolutions for one new email, concurrent requests sharing an idempotency key, correction versus revocation, deletion versus correction, and conflict resolution versus correction. Each race has exactly one winner and no partial writes.

## 18. Audit events

| Action                                          | Entity          | Metadata (sanitized)                                                                                                                                    |
| ----------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `credential.issue`                              | credential      | requestId, templateId, templateVersionId, recipientId, recipientCreated, certificateLayoutId, certificateLayoutSource, expirationKind, expirationSource |
| `credential.correct`                            | credential      | requestId, revision, changedFields, source                                                                                                              |
| `credential.revoke` / `.delete` / `.restore`    | credential      | requestId, fromStatus, toStatus, source                                                                                                                 |
| `recipient.create` / `.update`                  | recipient       | requestId, changedFields                                                                                                                                |
| `credential_settings.update` / `.activate`      | app_setting     | requestId, changedFields, sourceSettingKey                                                                                                              |
| `template.publish_version` / `template.archive` | badge_template  | requestId, versionId, versionNumber                                                                                                                     |
| `legacy_conflict.resolve`                       | legacy_conflict | decision, recordKind, conflictCode, syntheticRun, requestId                                                                                             |

`safeAuditMetadata` drops any key matching `password|token|secret|authorization|cookie|email|name|hash`, any free-text value outside a short safe character set, and nested objects. Correlation identifiers (`requestId`, `credentialId`, `recipientId`, `templateId`, `templateVersionId`, `versionId`, `conflictId`, `certificateLayoutId`, `syntheticRun`) are never dropped: unsafe characters, including `@`, become `_` and values are bounded to 128 characters, so a client-supplied `x-request-id` cannot remove correlation or smuggle an email address. `writeAudit` refuses to write a row without a `requestId`, and `credential_events.request_id` uses the same normalization. Names, emails, reasons, and digests live only in staff-only domain tables (`credential_revisions`, `credential_events`, `legacy_conflict_resolutions`). Audit rows are written in the same transaction as the change, so an audit row exists only if the change committed.

`credential_events` is the transactional outbox: `issued`, `corrected`, `revoked`, `deleted`, `restored`, `legacy_conflict_resolved`, each with actor, source, request id, and optional reason. Phase 5 has no consumer.

## 19. Migration conflict resolution

Conflicts are differences between the V1 source plan and what is already in V2 (for example, a V1 record changed after import, or a V2 correction or revocation changed a migrated record). They are never overwritten automatically. See [MIGRATION.md](./MIGRATION.md#21-phase-5-conflict-resolution) for the CLI procedure.

- `conflicts` (read-only) writes a private review (`legacy-conflict-review/1`), a resolution-plan template, and `cutover-readiness.json`. Every conflict has a stable `conflictId`, allowed decisions, and the source and destination hashes. The review hash covers the plan hash and every conflict.
- **Nothing is approved by default.** The template lists every conflict with `decision: null`, `confirmed: false`, and an empty reason. A plan (`legacy-conflict-resolution/2`) is accepted only if every listed decision is an explicit allowed value, `confirmed: true`, and a 3–1000 character reason; otherwise it fails with `resolution_decision_missing`, `resolution_decision_unconfirmed`, or `resolution_plan_invalid`. `keep_destination` is a recorded decision, never an implied default. Plans in the older `/1` format are rejected.
- `resolve-conflicts` applies a reviewed plan in **one transaction**. It recomputes the review and rejects the plan as stale if anything changed, locks and re-hashes each entity, rejects disallowed decisions (`accept_source` where unsupported stays blocked), and requires an active staff actor.
- Conflicts the operator did not decide stay **unresolved** and stay visible: the result reports `summary: { accepted, retained, unresolved }` and lists every unresolved conflict (ids, kinds, codes, field names; no values). A later V1 source change to a resolved record produces a new conflict.
- **Cutover gate:** `assessCutoverReadiness` reports `ready: false` while any conflict is unresolved, with counts by kind. Phase 16 cutover must not proceed unless the review is empty.
- Decisions: `keep_destination` (always allowed; records the decision) and `accept_source` (only where safe):
  - credential lifecycle: allowed only when V1's `legacy_record` differs from V2 in `status` alone; applied through the normal lifecycle functions (for example revoke or delete with the V1 deletion instant).
  - credential correction: allowed only for V1 name, email, issue date, verification hash, and expiration differences; applied as a correction revision with `source = legacy_conflict_resolution`.
  - recipients, settings, templates (title and status only): applied with audit. Template version conflicts are `keep_destination` only.
  - V2-originated lifecycle changes (such as a V2 revocation) are `keep_destination` only, because V1 cannot represent them.
- Each decision writes an append-only `legacy_conflict_resolutions` row (before and after hashes and values), a `legacy_conflict_resolved` event for credentials, and an audit row. Later `apply` and `verify` runs treat a resolved conflict as reconciled while the stored hashes still match, and count it in `resolvedConflicts`.
- Non-synthetic resolutions cannot be deleted (trigger). Real snapshots cannot be resolved in Phase 5 (`resolution_requires_synthetic`).

**Differences that cannot be reconciled automatically**, with the phase that owns them:

| Difference                                                                                        | Why automatic reconciliation is unsafe                                                              | Owner phase                                                      |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Template configuration (anything beyond title and status; published version content)              | Published versions are immutable; a V1 template change must become a new version through the editor | Phase 9                                                          |
| Badge artwork and certificate background files                                                    | Binary assets need visual review; credentials reference issue-time paths                            | Phase 9 (assets), Phase 16 (final sync)                          |
| Certificate layout associations (global layout, template overrides)                               | Changing a version's layout would alter historical rendering; needs a new version or new default    | Phase 9 (editor); certificate rendering (phase not yet assigned) |
| Historical credential information (V1 fields outside name, email, issue date, expiration, status) | `legacy_record` is immutable; only a reviewed correction can change effective values                | Phase 16                                                         |
| Records restored in V1 after deletion, or V2-originated revocations                               | V1 cannot express V2 lifecycle; restoring could undo a revocation (refused)                         | Phase 16 (owner review)                                          |
| Any conflict in the authorized production snapshot                                                | Real data; requires owner approval                                                                  | Phase 16                                                         |

## 20. Performance measurements

Synthetic measurements on hosted staging (free tier, Supavisor session pooler, client on a developer laptop over the public internet, 2026-12-21). Values are the range across the two final-review runs of `test:credentials-staging`. They include network round trips and are **not** production performance claims.

| Measurement                                                                | Result                                        |
| -------------------------------------------------------------------------- | --------------------------------------------- |
| Seed 2,000 synthetic credentials (bulk insert)                             | 2.9 s                                         |
| Registry page (100 rows) over 2,000 rows, 21 pages for each of six sorts   | p50 0.31 s, p95 ≤ 0.32 s, max ≤ 0.43 s        |
| Filtered registry queries (email, name, status, validity, template, total) | 0.28–0.38 s                                   |
| Sequential single issuance (30 requests)                                   | p50 1.64 s, p95 1.66 s                        |
| 20 concurrent issuances, two pools (10 connections)                        | 16.1–16.3 s wall clock, 0 retryable conflicts |

Pagination correctness is tested for **all six sorts**: every page sequence covers all 2,000+ seeded rows with no gaps or duplicates, and the concatenated order equals an independently written SQL ordering. Name search is tested for an interior, case-insensitive substring, paginated in pages of 7, with an exact total. The capped total (`capped: true` above 10,000) is verified with a unit test; the hosted data set is far below the cap, so a hosted capped count was not exercised.

Client-observed times are dominated by round trips: a registry page is four statements (begin, timeout, query, commit) at about 75 ms each, while server execution is under 1 ms for indexed sorts (see the plan table in §15). Issuance is roughly 20 sequential statements. Render in the same region as the database should be markedly faster, but that has not been measured: **Render measurement is assigned to the next authorized deployment verification or Phase 15.** Concurrent issuance for one stem is serialized by design. Free-tier limits that matter: the session pooler allows 15 clients (the app pool uses 3), and storage of revisions and artifact copies grows with corrections.

## 21. Future integration boundaries

| Phase | Consumes                                                                                                    |
| ----- | ----------------------------------------------------------------------------------------------------------- |
| 6     | This API and the capability inventory below for the staff interface design                                  |
| 9     | `publishTemplateVersion` / `archiveTemplate` behind a template editor; expiration policy authoring          |
| 10    | `issueCredential` per row (with per-row idempotency keys); `issued` events                                  |
| 12    | `verifyCredential` + `toPublicVerification`; stored artifacts; legacy URL manifest; artifact privacy review |
| 13    | Committed `issued` events as the award-email outbox; no email is sent by the engine                         |
| 14    | `audit_logs` and `credential_events` for analytics and operations history                                   |
| 15    | Render-hosted performance measurement (if not done at the next authorized deployment verification)          |
| 16    | Conflict resolution on the authorized production snapshot; settings activation; cutover gate                |

## 22. Security requirements

- No public issuance, verification, or artifact routes. `/api/public/issue` returns `501`.
- Active staff, CSRF, strict schemas, and server-resolved templates on every mutation.
- Error responses never include SQL, connection details, row contents, or submitted values.
- Audit metadata never contains names, emails, reasons, digests, or secrets.
- Public-safe verification projection omits email and internal data, and deleted looks like missing.
- No legacy SMTP or GitHub synchronization code is imported (guarded by `migration-security.test.ts`).
- The digest is described as an integrity check, never as a signature.

## 23. Known limitations

- Staff-only: no screens, no public verification, no artifact routes, no email.
- Real V1 expiration patterns are unknown until an authorized snapshot is reviewed (Phase 16). The timezone and date-only semantics are owner-approved (P1, P2).
- Name search and `expires_asc` are sequential scans; fast at about 2,000 rows but not measured at production scale.
- `includeTotal` counts at most 10,000 rows (policy P8); a hosted capped count was not exercised.
- Badge-only templates still need a certificate background at issuance, as in V1.
- Recipient `auto` mode refuses when one email has several recipients with different names; staff must choose.
- Template authoring is limited to service primitives (no HTTP route).
- Measurements are synthetic and client-observed.
- Conflict resolution is synthetic-only until a production snapshot is authorized (Phase 16).

## 24. Frontend-ready capability inventory (input to Phase 6)

This inventory describes what the backend supports. It does not prescribe screens or visual design. The full design handoff, including V1 workflows and gaps, is [UI_UX_HANDOFF.md](./UI_UX_HANDOFF.md).

### Operations

| Capability                 | Endpoint                                             | Notes for design                                                                                                           |
| -------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Check issuance readiness   | `GET /credential-settings`                           | `configured: false` blocks issuance until settings are saved or activated                                                  |
| Configure settings         | `PUT /credential-settings`, `POST …/activate-legacy` | Optimistic `expectedUpdatedAt`                                                                                             |
| Choose a template          | `GET /issuance/templates`                            | Each row has `issuable` and a `reason`; expiration policy, `certificateLayout`, and `certificateSection` for issuable ones |
| Issue one credential       | `POST /credentials`                                  | Generate one idempotency key per form submission and reuse it on retry                                                     |
| Find recipients            | `GET /recipients`                                    | Name substring or exact email; cursor pagination                                                                           |
| Create or edit a recipient | `POST /recipients`, `PATCH /recipients/:id`          | Editing does not change issued credentials                                                                                 |
| Browse the registry        | `GET /credentials`                                   | Filters, sorts, cursor, optional capped total                                                                              |
| View a credential          | `GET /credentials/:id`                               | Effective and original values, expiration, integrity digests                                                               |
| View history               | `GET /credentials/:id/history`                       | Events and full revision before/after states                                                                               |
| View artifacts             | `GET /credentials/:id/artifacts`                     | Staff-only JSON                                                                                                            |
| Correct                    | `POST /credentials/:id/corrections`                  | Only changed fields; reason required                                                                                       |
| Revoke, delete, restore    | `POST /credentials/:id/{revoke,delete,restore}`      | Reason required; see confirmations                                                                                         |
| Verify                     | `GET /verification`                                  | By id, slug, or digest; historical digests are `superseded` or the current negative outcome                                |

### Required form fields

- **Issue:** `templateId`, `recipientName` (1–200), `recipientEmail` (valid address, at most 320). Optional: `recipient` (`auto`, `existing` with `recipientId`, `create_new`), `issueDate` (not in the future), `expiration` (`template_default`, `never`, `date`, or `timestamp` with offset), `evidenceUrl` (at most 2000), `evidenceText` (at most 5000).
- **Correct:** `expectedVersion`, `reason` (3–1000), at least one changed field.
- **Revoke / restore:** `expectedVersion`, `reason`.
- **Delete:** `expectedVersion`, `reason`, `confirmId` (the credential id typed by the user).
- **Recipient:** `displayName`, `email`; edits also need `expectedVersion`.
- **Settings:** `credentialPrefix`, `publicSiteUrl` (https or empty), `organizationName`, `supportEmail`, `defaultCareerCenterUrl` (https), `footerNote`, `timezone` (IANA), `defaultCertificateLayoutId` (optional layout id or null).

### Filters

See [Registry query capabilities](#15-registry-query-capabilities). The recipient directory supports name substring and exact email.

### Lifecycle actions available per state

| Status                | Validity examples | Available actions                     |
| --------------------- | ----------------- | ------------------------------------- |
| `valid`               | valid, expired    | correct, revoke, delete               |
| `revoked`             | revoked           | correct, delete                       |
| `invalid` (V1 only)   | invalid           | correct, delete                       |
| `identifier_reserved` | deleted           | restore (returns to the prior status) |

### Important validation rules

- Expiration cannot precede the issue date; changing the issue date does not move the expiration.
- Date expirations mean "valid through the end of that day" in the organization timezone.
- Timestamps must carry an explicit offset.
- Templates must be issuable; archived and draft templates are refused.
- Recipient `auto` mode can return `recipient_ambiguous` with candidates; the UI must let staff pick one or create a new recipient.
- Stale `expectedVersion` returns `409 stale_credential` or `stale_recipient` with `currentVersion`; the UI should reload and show the change.
- `409 concurrent_update` with `retryable: true` can be retried as-is.

### Empty states

- Settings not configured (`configured: false`): issuance unavailable.
- No issuable templates (all rows `issuable: false`).
- Registry or recipient search with no results; `nextCursor: null` at the end.
- Credential with no revisions (`revision: 0`) or no events beyond `issued`.
- Migrated V1 credentials may have only the `legacy_v1` origin and no V2 events.

### Error states

`400` responses use `error.code = 'validation_error'` and `409` responses use `error.code = 'conflict'`; the specific condition is `error.details.reason` (schema failures have `details.issues` with field paths instead). `409` details may also carry `currentVersion`, `candidates`, `fields`, or `retryable`.

| HTTP | `error.details.reason` (or `error.code` for 401, 403, 404, 500)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400  | schema failure (`details.issues`), `idempotency_key_required`, `issue_date_invalid`, `issue_date_in_future`, `expiration_date_invalid`, `expiration_timestamp_invalid`, `expiration_before_issue` (issuance), `recipient_name_invalid`, `recipient_email_invalid`, `recipient_name_missing`, `reason_required`, `confirmation_mismatch`, `no_changes`, `evidence_too_long`, `lookup_malformed`, `cursor_invalid`, `credential_id_invalid`, `recipient_id_invalid`                                                                                           |
| 401  | `unauthorized` (signed out, expired, invited, disabled, or no staff profile)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 403  | `forbidden` (CSRF)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 404  | `not_found` (credential, recipient, template, layout, migrated settings)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 409  | `credential_settings_missing`, `stale_settings`, `legacy_settings_invalid`, `certificate_layout_not_found`, `certificate_layout_unavailable`, `template_*` reasons, `template_incomplete`, `recipient_ambiguous`, `recipient_email_mismatch`, `idempotency_key_reused`, `stale_credential`, `stale_recipient`, `already_revoked`, `already_deleted`, `not_deleted`, `credential_deleted`, `transition_not_allowed`, `restore_target_unknown`, `expiration_before_issue` (correction), `integrity_rule`, `unique_violation`, `concurrent_update` (retryable) |
| 503  | `dependency_unavailable` with `retryable: true` (database unreachable or pool exhausted)                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 500  | `internal_error` (generic message only)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

### Destructive-action confirmations

- **Revoke** is permanent; there is no un-revoke. Confirm explicitly and require a reason.
- **Delete** requires the user to type the credential id (`confirmId`) and a reason. The id and slug stay reserved forever; deletion is reversible only through restore.
- **Restore** returns the credential to its exact prior status (a revoked credential stays revoked).
- **Corrections** change what the credential states, recompute the current digest, and regenerate artifacts. The previous state is kept in history; show a before/after preview.
- **Settings changes** affect future credentials only.

### Historical information available for display

- Original issue-time values versus current effective values (`original` block in the internal view).
- Every revision with changed fields, full before and after state, reason, actor, and time.
- Every lifecycle event with from and to status, reason, actor, and time.
- Superseded artifact copies (database only; no route yet).
- Original and current integrity digests; verification by any historical digest.
- For migrated records: origin `legacy_v1`, preserved V1 fields, and V1 artifacts until corrected.

## 25. Retained synthetic fixtures and release requirement

The hosted certification suite deletes every synthetic credential, recipient, counter, reservation, idempotency record, resolution, engine setting, audit row it can attribute, and temporary staff user, and asserts that nothing is left. These synthetic catalog fixtures are **retained** on staging by design, because published template versions and referenced layouts are immutable and cannot be deleted without disabling integrity triggers (which is prohibited):

| Fixture                                                          | Kind                                                            |
| ---------------------------------------------------------------- | --------------------------------------------------------------- |
| `zz-synthetic-p5-standard`, `zz-synthetic-p5-expiring`           | Published templates (never; 12 months)                          |
| `zz-synthetic-p5-archived`                                       | Archived template                                               |
| `zz-synthetic-p5-draft`                                          | Draft template (no version)                                     |
| `zz-synthetic-p5-inherit-badge-only`                             | Published, inherits the default layout, certificate card hidden |
| `zz-synthetic-p5-layout`, `zz-synthetic-p5-default-layout`       | Certificate layouts                                             |
| Their `template.publish_version` / `template.archive` audit rows | Audit                                                           |

They are re-used idempotently on every run (publishing is idempotent by content hash). Phase 4 retained fixtures are listed in [MIGRATION.md](./MIGRATION.md).

**Release requirement (before any production release):** synthetic fixtures must never appear in production template selection or registry results. The production database must not contain `zz-synthetic-*` templates, layouts, or `ZZ*`-prefixed credentials, and the release checklist (Phase 15/16) must verify this with a read-only query on production. Synthetic data is created only on staging: the migration runner and every hosted test suite refuse the production project.
