import type { PgPool } from '../../infra/supabase/pool.js';
import { appendCredentialEvent, writeAudit } from './audit.js';
import { conflict, inTransaction, invalid, notFound, type Q } from './db.js';
import { validateExpiration, type CredentialExpiration } from './expiration.js';
import { resolveExpiration, resolveIssueDate, type ExpirationInput } from './issuance.js';
import { assertReason } from './lifecycle.js';
import {
  artifactSiteConfig,
  effectiveRecord,
  generateArtifacts,
  siteConfigForRecord
} from './records.js';
import { assertValidEmail, cleanDisplayName, normalizeEmail } from './recipients.js';
import { loadArtifacts, loadCredential, type CredentialEntity } from './repository.js';
import { requireCredentialSettings } from './settings.js';
import { expirationPolicySchema, LEGACY_VERSION_SCHEMA } from './templates.js';

export const CORRECTABLE_FIELDS = [
  'recipientName',
  'recipientEmail',
  'issueDate',
  'expiration',
  'evidenceUrl',
  'evidenceText'
] as const;
export type CorrectableField = (typeof CORRECTABLE_FIELDS)[number];

export type CorrectionChanges = {
  recipientName?: string;
  recipientEmail?: string;
  issueDate?: string;
  expiration?: ExpirationInput;
  evidenceUrl?: string;
  evidenceText?: string;
};

export type CorrectionOptions = {
  actorStaffId: string;
  reason: string;
  expectedVersion: number;
  requestId: string;
  source?: 'staff_correction' | 'legacy_conflict_resolution';
  /** Conflict resolution applies a source expiration verbatim. */
  expirationOverride?: CredentialExpiration;
};

async function templatePolicy(q: Q, versionId: string) {
  const r = await q.query<{ snapshot: Record<string, unknown> }>(
    'select snapshot from public.badge_template_versions where id = $1',
    [versionId]
  );
  const snapshot = r.rows[0]?.snapshot ?? {};
  if (snapshot.schema === LEGACY_VERSION_SCHEMA) return { mode: 'never' as const };
  const parsed = expirationPolicySchema.safeParse(snapshot.expirationPolicy);
  return parsed.success ? parsed.data : { mode: 'never' as const };
}

const sameExpiration = (a: CredentialExpiration, b: CredentialExpiration) =>
  a.kind === b.kind &&
  a.expiresOn === b.expiresOn &&
  a.expiresAt === b.expiresAt &&
  a.timezone === b.timezone;

/**
 * Applies an audited, append-only correction inside the caller's transaction.
 *
 * - Identifier, slug, public path, template version, recipient link and the
 *   issue-time snapshots never change; the original verification digest is
 *   immutable.
 * - The effective columns change, `current_revision` increments, and a
 *   `credential_revisions` row records the previous and new effective state
 *   (enforced at commit by a deferred trigger).
 * - The current integrity digest is recomputed from the effective record;
 *   lookups by any earlier digest still resolve.
 * - Artifacts are regenerated; each superseded artifact (including migrated
 *   V1 artifacts) is first copied to credential_artifact_revisions.
 * - Changing the issue date does not recompute the expiration; send an
 *   explicit expiration change if intended.
 */
export async function correctInTransaction(
  q: Q,
  id: string,
  changes: CorrectionChanges,
  options: CorrectionOptions
): Promise<{ credential: CredentialEntity; revision: number; changedFields: CorrectableField[] }> {
  const reason = assertReason(options.reason);
  const current = await loadCredential(q, id, 'update');
  if (!current) throw notFound('Credential not found.');
  if (current.rowVersion !== options.expectedVersion) {
    throw conflict(
      'stale_credential',
      'The credential changed since it was loaded. Reload and retry.',
      {
        currentVersion: current.rowVersion
      }
    );
  }
  if (current.status === 'identifier_reserved') {
    throw conflict(
      'credential_deleted',
      'Deleted credentials cannot be corrected. Restore it first.'
    );
  }
  const settings = await requireCredentialSettings(q);

  const changed: CorrectableField[] = [];
  let name = current.effectiveRecipientName;
  if (changes.recipientName !== undefined) {
    const next = cleanDisplayName(changes.recipientName);
    if (!next || next.length > 200)
      throw invalid('recipient_name_invalid', 'Recipient name is required (200 characters max).');
    if (next !== name) changed.push('recipientName');
    name = next;
  }
  let email = current.effectiveRecipientEmail;
  if (changes.recipientEmail !== undefined) {
    const next = assertValidEmail(changes.recipientEmail);
    if (next !== (email === null ? null : normalizeEmail(email))) {
      changed.push('recipientEmail');
      email = next;
    }
  }
  let issueDate = current.effectiveIssueDate;
  if (changes.issueDate !== undefined) {
    const next = resolveIssueDate(changes.issueDate, settings);
    if (next !== issueDate) changed.push('issueDate');
    issueDate = next;
  }
  let expiration = current.expiration;
  if (options.expirationOverride) {
    if (!sameExpiration(options.expirationOverride, expiration)) changed.push('expiration');
    expiration = options.expirationOverride;
  } else if (changes.expiration !== undefined) {
    const policy = await templatePolicy(q, current.templateVersionId);
    const next = resolveExpiration(
      changes.expiration,
      { expirationPolicy: policy },
      issueDate,
      settings
    ).expiration;
    if (!sameExpiration(next, expiration)) changed.push('expiration');
    expiration = next;
  }
  const details = { ...current.effectiveDetails };
  const base = effectiveRecord(current);
  for (const key of ['evidenceUrl', 'evidenceText'] as const) {
    if (changes[key] === undefined) continue;
    const next = changes[key]!.trim();
    if (next.length > (key === 'evidenceUrl' ? 2000 : 5000))
      throw invalid('evidence_too_long', 'Evidence value is too long.');
    if (next !== String(base[key] ?? '')) changed.push(key);
    details[key] = next;
  }
  if (!changed.length) throw invalid('no_changes', 'The correction does not change any field.');
  const expirationError = validateExpiration(expiration, issueDate, settings.timezone);
  if (expirationError) {
    throw conflict(
      expirationError,
      'The corrected expiration would be earlier than the issue date. Correct the expiration too.'
    );
  }

  const revision = current.currentRevision + 1;
  const nextSource = {
    ...current,
    effectiveRecipientName: name,
    effectiveRecipientEmail: email,
    effectiveIssueDate: issueDate,
    effectiveDetails: details,
    expiration,
    currentRevision: revision
  };
  const record = effectiveRecord(nextSource);
  const previous = await q.query<{ state: Record<string, unknown> }>(
    'select public.credential_effective_state(c) as state from public.credentials c where id = $1',
    [id]
  );
  await q.query(
    `update public.credentials
        set effective_recipient_name = $2, effective_recipient_email = $3, effective_issue_date = $4::date,
            effective_details = $5::jsonb, expiration_kind = $6, expires_on = $7::date, expires_at = $8::timestamptz,
            expiration_timezone = $9, never_expires = $10,
            expiration_source = case when $11::boolean then $12 else expiration_source end,
            current_revision = $13, current_verification_hash = $14
      where id = $1`,
    [
      id,
      name,
      nextSource.effectiveRecipientEmail,
      issueDate,
      JSON.stringify(details),
      expiration.kind,
      expiration.expiresOn,
      expiration.expiresAt,
      expiration.timezone,
      expiration.kind === 'none',
      changed.includes('expiration'),
      options.source === 'legacy_conflict_resolution' ? 'legacy_conflict_resolution' : 'correction',
      revision,
      record.verificationHash
    ]
  );
  await q.query(
    `insert into public.credential_revisions
       (credential_id, revision_number, source, changed_fields, previous_state, effective_state, reason,
        actor_staff_id, request_id)
     select c.id, $2, $3, $4::text[], $5::jsonb, public.credential_effective_state(c), $6, $7, $8
       from public.credentials c where c.id = $1`,
    [
      id,
      revision,
      options.source ?? 'staff_correction',
      changed,
      JSON.stringify(previous.rows[0]!.state),
      reason,
      options.actorStaffId,
      options.requestId.slice(0, 128)
    ]
  );

  const site = siteConfigForRecord(current, artifactSiteConfig(settings));
  const existing = await loadArtifacts(q, id);
  for (const artifact of generateArtifacts(record, site)) {
    const found = existing.find((a) => a.kind === artifact.kind);
    if (found) {
      await q.query(
        `insert into public.credential_artifact_revisions
           (credential_id, artifact_kind, credential_revision, origin, content, content_hash)
         values ($1, $2, $3, $4, $5::jsonb, $6)`,
        [
          id,
          found.kind,
          found.credentialRevision,
          found.origin,
          JSON.stringify(found.content),
          found.contentHash
        ]
      );
      await q.query(
        `update public.credential_artifacts
            set content = $3::jsonb, content_hash = $4, origin = 'v2_generated', credential_revision = $5
          where credential_id = $1 and artifact_kind = $2`,
        [id, artifact.kind, JSON.stringify(artifact.content), artifact.contentHash, revision]
      );
    } else {
      await q.query(
        `insert into public.credential_artifacts
           (credential_id, artifact_kind, content, content_hash, origin, credential_revision)
         values ($1, $2, $3::jsonb, $4, 'v2_generated', $5)`,
        [id, artifact.kind, JSON.stringify(artifact.content), artifact.contentHash, revision]
      );
    }
  }

  const eventSource =
    options.source === 'legacy_conflict_resolution' ? 'legacy_conflict_resolution' : 'staff_api';
  await appendCredentialEvent(q, {
    credentialId: id,
    type: 'corrected',
    actorStaffId: options.actorStaffId,
    source: eventSource,
    revisionNumber: revision,
    reason,
    requestId: options.requestId,
    metadata: { changedFields: changed }
  });
  await writeAudit(q, {
    actorStaffId: options.actorStaffId,
    action: 'credential.correct',
    entityType: 'credential',
    entityId: id,
    metadata: {
      requestId: options.requestId,
      revision,
      changedFields: changed,
      source: eventSource
    }
  });
  const credential = await loadCredential(q, id);
  return { credential: credential!, revision, changedFields: changed };
}

export function correctCredential(
  pool: PgPool,
  id: string,
  changes: CorrectionChanges,
  options: CorrectionOptions
) {
  return inTransaction(pool, (client) => correctInTransaction(client, id, changes, options));
}
