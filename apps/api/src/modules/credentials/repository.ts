import type { Q } from './db.js';
import type { CredentialExpiration, ExpirationKind } from './expiration.js';
import type { CredentialRecordSource } from './records.js';
import type { CredentialValidity } from './validity.js';

type Rec = Record<string, unknown>;

const iso = (column: string) =>
  `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

export const CREDENTIAL_SELECT = `
  c.id, c.slug, c.recipient_id, c.recipient_snapshot, c.template_id, c.template_version_id, c.template_snapshot,
  c.status, c.never_expires, c.issuance_source, c.verification_hash, c.current_verification_hash,
  c.issue_date::text as issue_date, ${iso('c.issued_at')} as issued_at, c.public_path,
  case when c.deleted_at is null then null else ${iso('c.deleted_at')} end as deleted_at,
  c.legacy_record, c.issue_record, c.issued_by_staff_id,
  c.effective_recipient_name, c.effective_recipient_email, c.effective_issue_date::text as effective_issue_date,
  c.effective_details, c.expiration_kind, c.expires_on::text as expires_on,
  case when c.expires_at is null then null else ${iso('c.expires_at')} end as expires_at,
  c.expiration_timezone, c.expiration_source, c.current_revision, c.row_version,
  case when c.revoked_at is null then null else ${iso('c.revoked_at')} end as revoked_at,
  c.pre_deletion_status, ${iso('c.created_at')} as created_at, ${iso('c.updated_at')} as updated_at,
  public.credential_effective_validity(c.status, c.deleted_at, c.expiration_kind, c.expires_at, now()) as validity,
  ${iso('now()')} as evaluated_at`;

export type CredentialEntity = CredentialRecordSource & {
  slug: string;
  recipientId: string | null;
  templateId: string;
  templateVersionId: string;
  issuanceSource: string | null;
  originalVerificationHash: string | null;
  currentVerificationHash: string | null;
  issueDate: string;
  issuedAt: string;
  issuedByStaffId: string | null;
  publicPath: string;
  expirationSource: string | null;
  rowVersion: number;
  revokedAt: string | null;
  preDeletionStatus: string | null;
  createdAt: string;
  updatedAt: string;
  validity: CredentialValidity;
  evaluatedAt: string;
};

export function mapCredential(row: Rec): CredentialEntity {
  const expiration: CredentialExpiration = {
    kind: row.expiration_kind as ExpirationKind,
    expiresOn: (row.expires_on as string | null) ?? null,
    expiresAt: (row.expires_at as string | null) ?? null,
    timezone: (row.expiration_timezone as string | null) ?? null
  };
  return {
    id: String(row.id),
    slug: String(row.slug),
    status: String(row.status),
    deletedAt: (row.deleted_at as string | null) ?? null,
    recipientId: (row.recipient_id as string | null) ?? null,
    recipientSnapshot: row.recipient_snapshot as Rec,
    templateId: String(row.template_id),
    templateVersionId: String(row.template_version_id),
    templateSnapshot: row.template_snapshot as Rec,
    issueRecord: (row.issue_record as Rec | null) ?? null,
    legacyRecord: (row.legacy_record as Rec | null) ?? null,
    effectiveRecipientName: String(row.effective_recipient_name),
    effectiveRecipientEmail: (row.effective_recipient_email as string | null) ?? null,
    effectiveIssueDate: String(row.effective_issue_date),
    effectiveDetails: (row.effective_details as Rec) ?? {},
    expiration,
    currentRevision: Number(row.current_revision),
    issuanceSource: (row.issuance_source as string | null) ?? null,
    originalVerificationHash: (row.verification_hash as string | null) ?? null,
    currentVerificationHash: (row.current_verification_hash as string | null) ?? null,
    issueDate: String(row.issue_date),
    issuedAt: String(row.issued_at),
    issuedByStaffId: (row.issued_by_staff_id as string | null) ?? null,
    publicPath: String(row.public_path),
    expirationSource: (row.expiration_source as string | null) ?? null,
    rowVersion: Number(row.row_version),
    revokedAt: (row.revoked_at as string | null) ?? null,
    preDeletionStatus: (row.pre_deletion_status as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    validity: row.validity as CredentialValidity,
    evaluatedAt: String(row.evaluated_at)
  };
}

export async function loadCredential(
  q: Q,
  id: string,
  lock: 'none' | 'update' = 'none'
): Promise<CredentialEntity | null> {
  const r = await q.query(
    `select ${CREDENTIAL_SELECT} from public.credentials c where c.id = $1${lock === 'update' ? ' for update of c' : ''}`,
    [id]
  );
  return r.rows[0] ? mapCredential(r.rows[0]) : null;
}

export type ArtifactEntity = {
  kind: string;
  content: Rec;
  contentHash: string | null;
  origin: 'legacy_v1' | 'v2_generated';
  credentialRevision: number;
};

export async function loadArtifacts(q: Q, credentialId: string): Promise<ArtifactEntity[]> {
  const r = await q.query(
    `select artifact_kind, content, content_hash, origin, credential_revision
       from public.credential_artifacts where credential_id = $1 order by artifact_kind`,
    [credentialId]
  );
  return r.rows.map((row) => ({
    kind: row.artifact_kind,
    content: row.content,
    contentHash: row.content_hash,
    origin: row.origin,
    credentialRevision: Number(row.credential_revision)
  }));
}
