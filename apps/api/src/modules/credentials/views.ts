import { effectiveRecord } from './records.js';
import type { CredentialEntity } from './repository.js';

/**
 * Staff-only representation. Includes recipient email and lifecycle internals.
 * Served only from authenticated, active-staff routes.
 */
export function toInternalView(c: CredentialEntity) {
  const record = effectiveRecord(c);
  const issueRecord = c.issueRecord ?? c.legacyRecord ?? {};
  return {
    id: c.id,
    slug: c.slug,
    publicPath: c.publicPath,
    publicUrl: typeof record.publicUrl === 'string' ? record.publicUrl : null,
    origin: c.legacyRecord ? ('legacy_v1' as const) : ('v2' as const),
    status: c.status,
    validity: c.validity,
    evaluatedAt: c.evaluatedAt,
    recipient: {
      id: c.recipientId,
      name: c.effectiveRecipientName,
      email: c.effectiveRecipientEmail
    },
    original: {
      recipientName: String(c.recipientSnapshot.awardeeName ?? ''),
      recipientEmail:
        typeof c.recipientSnapshot.awardeeEmail === 'string'
          ? c.recipientSnapshot.awardeeEmail
          : null,
      issueDate: c.issueDate
    },
    issueDate: c.effectiveIssueDate,
    issuedAt: c.issuedAt,
    issuedByStaffId: c.issuedByStaffId,
    issuanceSource: c.issuanceSource,
    template: {
      id: c.templateId,
      versionId: c.templateVersionId,
      title: String(c.templateSnapshot.badgeTitle ?? '')
    },
    issuer: {
      name: String(c.templateSnapshot.issuerName ?? ''),
      organization: String(c.templateSnapshot.issuerOrganization ?? '')
    },
    expiration: { ...c.expiration, source: c.expirationSource },
    evidence: {
      url: String(record.evidenceUrl ?? issueRecord.evidenceUrl ?? ''),
      text: String(record.evidenceText ?? issueRecord.evidenceText ?? '')
    },
    revision: c.currentRevision,
    rowVersion: c.rowVersion,
    revokedAt: c.revokedAt,
    deletedAt: c.deletedAt,
    preDeletionStatus: c.preDeletionStatus,
    integrity: {
      algorithm: 'sha256' as const,
      originalDigest: c.originalVerificationHash,
      currentDigest: c.currentVerificationHash,
      note: 'SHA-256 content integrity digest of selected credential fields. Not a digital signature.'
    },
    createdAt: c.createdAt,
    updatedAt: c.updatedAt
  };
}

export type InternalCredentialView = ReturnType<typeof toInternalView>;

/** Registry row: staff-only summary. */
export function toRegistryItem(c: CredentialEntity) {
  return {
    id: c.id,
    slug: c.slug,
    origin: c.legacyRecord ? ('legacy_v1' as const) : ('v2' as const),
    recipientName: c.effectiveRecipientName,
    recipientEmail: c.effectiveRecipientEmail,
    templateId: c.templateId,
    badgeTitle: String(c.templateSnapshot.badgeTitle ?? ''),
    issueDate: c.effectiveIssueDate,
    issuedAt: c.issuedAt,
    status: c.status,
    validity: c.validity,
    expiration: {
      kind: c.expiration.kind,
      expiresOn: c.expiration.expiresOn,
      expiresAt: c.expiration.expiresAt
    },
    revision: c.currentRevision,
    revokedAt: c.revokedAt,
    deletedAt: c.deletedAt
  };
}
