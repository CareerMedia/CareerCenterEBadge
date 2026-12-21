import type pg from 'pg';
import { hashCanonical } from '../migration/canonical.js';
import type { PgPool } from '../../infra/supabase/pool.js';
import { appendCredentialEvent, writeAudit } from './audit.js';
import { advisoryXactLock, conflict, inTransaction, invalid, type Q } from './db.js';
import {
  dateExpiration,
  expirationFromPolicy,
  isValidIsoDate,
  NEVER_EXPIRES,
  parseZonedTimestamp,
  timestampExpiration,
  todayInTimeZone,
  validateExpiration,
  type CredentialExpiration
} from './expiration.js';
import { allocateCredentialId, buildCredentialSlug, credentialStem } from './identifiers.js';
import {
  assembleRecord,
  buildIssueRecord,
  buildTemplateSnapshot,
  generateArtifacts,
  missingTemplateFields,
  siteConfigForRecord
} from './records.js';
import {
  cleanDisplayName,
  normalizeEmail,
  resolveRecipientForIssuance,
  type RecipientResolution
} from './recipients.js';
import { loadCredential, type CredentialEntity } from './repository.js';
import { requireCredentialSettings, type CredentialSettings } from './settings.js';
import {
  resolveIssuableTemplate,
  type CertificateLayoutSource,
  type IssuableTemplate
} from './templates.js';

export type ExpirationInput =
  | { mode: 'template_default' }
  | { mode: 'never' }
  | { mode: 'date'; expiresOn: string }
  | { mode: 'timestamp'; expiresAt: string };

export type IssueCredentialInput = {
  templateId: string;
  recipientName: string;
  recipientEmail: string;
  recipient: RecipientResolution;
  /** YYYY-MM-DD; defaults to today in the organization timezone. */
  issueDate?: string;
  expiration: ExpirationInput;
  evidenceUrl?: string;
  evidenceText?: string;
};

export type IssuanceActor = { staffId: string };

export type IssueResult = {
  credential: CredentialEntity;
  /** True when an identical earlier request with the same key already issued it. */
  replayed: boolean;
  recipientCreated: boolean;
  eventId: string | null;
};

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,128}$/;

export function assertIdempotencyKey(key: unknown): string {
  if (typeof key !== 'string' || !IDEMPOTENCY_KEY.test(key)) {
    throw invalid(
      'idempotency_key_required',
      'An Idempotency-Key header (16-128 characters: letters, digits, "-" or "_") is required.'
    );
  }
  return key;
}

/** Canonical request hash: identical retries match; any input difference does not. */
export function issuanceRequestHash(actorStaffId: string, input: IssueCredentialInput): string {
  return hashCanonical({ actorStaffId, input });
}

export function resolveExpiration(
  input: ExpirationInput,
  template: Pick<IssuableTemplate, 'expirationPolicy'>,
  issueDate: string,
  settings: Pick<CredentialSettings, 'timezone'>
): { expiration: CredentialExpiration; source: 'template_default' | 'issuance_override' } {
  let expiration: CredentialExpiration;
  let source: 'template_default' | 'issuance_override' = 'issuance_override';
  switch (input.mode) {
    case 'template_default':
      expiration = expirationFromPolicy(template.expirationPolicy, issueDate, settings.timezone);
      source = 'template_default';
      break;
    case 'never':
      expiration = { ...NEVER_EXPIRES };
      break;
    case 'date':
      if (!isValidIsoDate(input.expiresOn))
        throw invalid('expiration_date_invalid', 'Expiration date must be YYYY-MM-DD.');
      expiration = dateExpiration(input.expiresOn, settings.timezone);
      break;
    case 'timestamp': {
      const at = parseZonedTimestamp(input.expiresAt);
      if (!at) {
        throw invalid(
          'expiration_timestamp_invalid',
          'Expiration timestamp must be ISO-8601 with an explicit offset or Z.'
        );
      }
      expiration = timestampExpiration(at);
      break;
    }
  }
  const error = validateExpiration(expiration, issueDate, settings.timezone);
  if (error) {
    throw invalid(
      error,
      error === 'expiration_before_issue'
        ? 'Expiration must not be earlier than the issue date.'
        : 'Expiration is invalid.'
    );
  }
  return { expiration, source };
}

export function resolveIssueDate(
  value: string | undefined,
  settings: CredentialSettings,
  now = new Date()
) {
  const today = todayInTimeZone(settings.timezone, now);
  const issueDate = value ?? today;
  if (!isValidIsoDate(issueDate))
    throw invalid('issue_date_invalid', 'Issue date must be YYYY-MM-DD.');
  if (issueDate > today)
    throw invalid('issue_date_in_future', 'Issue date cannot be in the future.');
  if (issueDate < '1970-01-01') throw invalid('issue_date_invalid', 'Issue date is out of range.');
  return issueDate;
}

/**
 * The version's own layout, else the organization default (V1 inherits the
 * global certificate template). Locked `for share` so it cannot change mid-issuance.
 */
export async function resolveCertificateLayout(
  q: Q,
  template: Pick<IssuableTemplate, 'layoutId' | 'layoutConfig'>,
  settings: Pick<CredentialSettings, 'defaultCertificateLayoutId'>
): Promise<{ id: string; source: CertificateLayoutSource; config: Record<string, unknown> }> {
  if (template.layoutId && template.layoutConfig) {
    return { id: template.layoutId, source: 'template_version', config: template.layoutConfig };
  }
  const id = settings.defaultCertificateLayoutId;
  const r = id
    ? await q.query<{ config: Record<string, unknown> }>(
        'select config from public.certificate_layouts where id = $1 for share',
        [id]
      )
    : { rows: [] as Array<{ config: Record<string, unknown> }> };
  if (!id || !r.rows[0]) {
    throw conflict(
      'certificate_layout_unavailable',
      'This template inherits the default certificate layout, but no default layout is configured.'
    );
  }
  return { id, source: 'organization_default', config: r.rows[0].config };
}

async function insertArtifacts(
  q: Q,
  credentialId: string,
  record: Record<string, unknown>,
  site: Record<string, unknown>
) {
  for (const artifact of generateArtifacts(record, site)) {
    await q.query(
      `insert into public.credential_artifacts (credential_id, artifact_kind, content, content_hash, origin, credential_revision)
       values ($1, $2, $3::jsonb, $4, 'v2_generated', 0)`,
      [credentialId, artifact.kind, JSON.stringify(artifact.content), artifact.contentHash]
    );
  }
}

/**
 * The single authoritative issuance path. Every future entry point (staff UI,
 * bulk issuance, integrations) must call this function rather than writing
 * credentials directly.
 *
 * One transaction: idempotency check, settings, server-resolved published
 * template, recipient resolution, identifier allocation, credential row,
 * artifacts, idempotency record, outbox event, and audit row. Nothing is sent.
 */
export async function issueCredential(
  pool: PgPool,
  actor: IssuanceActor,
  input: IssueCredentialInput,
  idempotencyKey: string,
  requestId: string
): Promise<IssueResult> {
  assertIdempotencyKey(idempotencyKey);
  const requestHash = issuanceRequestHash(actor.staffId, input);
  return inTransaction(pool, (client) =>
    issueInTransaction(client, actor, input, idempotencyKey, requestHash, requestId)
  );
}

async function issueInTransaction(
  client: pg.PoolClient,
  actor: IssuanceActor,
  input: IssueCredentialInput,
  idempotencyKey: string,
  requestHash: string,
  requestId: string
): Promise<IssueResult> {
  await advisoryXactLock(client, 'issuance-idempotency', idempotencyKey);
  const prior = await client.query<{ request_hash: string; credential_id: string }>(
    'select request_hash, credential_id from public.credential_issuance_requests where idempotency_key = $1',
    [idempotencyKey]
  );
  if (prior.rows[0]) {
    if (prior.rows[0].request_hash !== requestHash) {
      throw conflict(
        'idempotency_key_reused',
        'This Idempotency-Key was already used for a different issuance request.'
      );
    }
    const existing = await loadCredential(client, prior.rows[0].credential_id);
    if (!existing)
      throw conflict('idempotency_record_orphaned', 'The original issuance no longer exists.');
    return { credential: existing, replayed: true, recipientCreated: false, eventId: null };
  }

  const settings = await requireCredentialSettings(client);
  const template = await resolveIssuableTemplate(client, input.templateId);
  const recipientName = cleanDisplayName(input.recipientName);
  if (!recipientName || recipientName.length > 200) {
    throw invalid('recipient_name_invalid', 'Recipient name is required (200 characters max).');
  }
  const issueDate = resolveIssueDate(input.issueDate, settings);
  const { expiration, source: expirationSource } = resolveExpiration(
    input.expiration,
    template,
    issueDate,
    settings
  );
  const certificateLayout = await resolveCertificateLayout(client, template, settings);
  const templateSnapshot = buildTemplateSnapshot(template, settings, certificateLayout.config);
  const missing = missingTemplateFields(templateSnapshot);
  if (missing.length) {
    throw conflict('template_incomplete', 'The badge template is missing required content.', {
      fields: missing
    });
  }
  const { recipient, created } = await resolveRecipientForIssuance(
    client,
    actor.staffId,
    input.recipient,
    recipientName,
    input.recipientEmail,
    requestId
  );

  const id = await allocateCredentialId(
    client,
    credentialStem(settings.credentialPrefix, issueDate)
  );
  const slug = buildCredentialSlug(recipientName, String(templateSnapshot.badgeTitle), id);
  const recipientSnapshot = {
    awardeeName: recipientName,
    awardeeEmail: normalizeEmail(input.recipientEmail)
  };
  const issueRecord = buildIssueRecord({
    id,
    slug,
    issueDate,
    createdAt: new Date().toISOString(),
    evidenceUrl: (input.evidenceUrl ?? '').trim(),
    evidenceText: (input.evidenceText ?? '').trim(),
    expiration,
    settings,
    recipientSnapshot,
    templateSnapshot,
    certificateLayout: { id: certificateLayout.id, source: certificateLayout.source }
  });

  await client.query(
    `insert into public.credentials
       (id, slug, recipient_id, recipient_snapshot, template_id, template_version_id, template_snapshot,
        status, never_expires, issuance_source, verification_hash, issue_date, public_path,
        issue_record, issued_by_staff_id, expiration_kind, expires_on, expires_at, expiration_timezone,
        expiration_source)
     values ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb, 'valid', $8, 'admin', $9, $10::date, $11,
             $12::jsonb, $13, $14, $15::date, $16::timestamptz, $17, $18)`,
    [
      id,
      slug,
      recipient.id,
      JSON.stringify(recipientSnapshot),
      template.templateId,
      template.versionId,
      JSON.stringify(templateSnapshot),
      expiration.kind === 'none',
      issueRecord.verificationHash,
      issueDate,
      `/badges/${slug}/`,
      JSON.stringify(issueRecord),
      actor.staffId,
      expiration.kind,
      expiration.expiresOn,
      expiration.expiresAt,
      expiration.timezone,
      expirationSource
    ]
  );
  const record = assembleRecord({ issueRecord, recipientSnapshot, templateSnapshot });
  await insertArtifacts(client, id, record, siteConfigForRecord({ issueRecord }, {}));
  await client.query(
    `insert into public.credential_issuance_requests (idempotency_key, actor_staff_id, request_hash, credential_id)
     values ($1, $2, $3, $4)`,
    [idempotencyKey, actor.staffId, requestHash, id]
  );
  const eventId = await appendCredentialEvent(client, {
    credentialId: id,
    type: 'issued',
    actorStaffId: actor.staffId,
    source: 'staff_api',
    toStatus: 'valid',
    requestId,
    metadata: {
      templateId: template.templateId,
      templateVersionId: template.versionId,
      certificateLayoutId: certificateLayout.id,
      certificateLayoutSource: certificateLayout.source,
      expirationKind: expiration.kind
    }
  });
  await writeAudit(client, {
    actorStaffId: actor.staffId,
    action: 'credential.issue',
    entityType: 'credential',
    entityId: id,
    metadata: {
      requestId,
      templateId: template.templateId,
      templateVersionId: template.versionId,
      recipientId: recipient.id,
      recipientCreated: created,
      certificateLayoutId: certificateLayout.id,
      certificateLayoutSource: certificateLayout.source,
      expirationKind: expiration.kind,
      expirationSource
    }
  });
  const credential = await loadCredential(client, id);
  return { credential: credential!, replayed: false, recipientCreated: created, eventId };
}
