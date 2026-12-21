import { sha256Hex, v1PrettyJson } from '../migration/canonical.js';
import { reconstructV1Record, TEMPLATE_SNAPSHOT_FIELDS } from '../migration/plan.js';
import {
  badgeToOpenBadge,
  badgeToVcJson,
  buildVerificationHash,
  getPublicBadgeUrl,
  normalizeCertificateConfig,
  normalizeUrl,
  parseListField,
  toPublicBadge
} from '../migration/v1-port.js';
import type { CredentialExpiration } from './expiration.js';
import type { CredentialSettings } from './settings.js';
import type { IssuableTemplate } from './templates.js';

type Rec = Record<string, unknown>;

const text = (value: unknown) => String(value ?? '').trim();

/** Long display date V1 stores in `issueDate` (en-US, e.g. "June 30, 2027"), computed for the calendar date itself. */
export function displayIssueDate(isoDate: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC'
  }).format(new Date(`${isoDate}T00:00:00.000Z`));
}

function verificationSections(source: unknown) {
  const value = (source && typeof source === 'object' ? source : {}) as Rec;
  return {
    recipient: value.recipient !== false,
    meaning: value.meaning !== false,
    criteria: value.criteria !== false,
    issuerTrust: value.issuerTrust !== false,
    evidence: value.evidence !== false,
    skills: value.skills !== false,
    pathway: value.pathway !== false,
    certificate: value.certificate !== false
  };
}

/**
 * Issue-time template snapshot: V1 `mergeTemplateFields` with no per-credential
 * content overrides (V2 issuance is template-driven), site-config fallbacks
 * from the active credential settings, and the version's certificate layout.
 */
export function buildTemplateSnapshot(
  template: IssuableTemplate,
  settings: CredentialSettings,
  layoutConfig: Rec
): Rec {
  const t = template.definition;
  const layout = normalizeCertificateConfig(layoutConfig);
  const certificateBackground = text(t.certificateBackground) || text(layout.backgroundImage);
  const snapshot: Rec = {
    badgeTemplateId: template.templateId,
    badgeTitle: text(t.title),
    badgeLabel: text(t.badgeLabel || t.title),
    description: text(t.description),
    publicSummary: text(t.publicSummary || t.description),
    meaning: text(t.meaning),
    criteria: text(t.criteria),
    evidenceLabel: text(t.evidenceLabel) || 'Evidence',
    evidencePrompt: text(t.evidencePrompt),
    evidenceExampleUrl: text(t.evidenceExampleUrl),
    evidenceDescription: text(t.evidenceDescription),
    skills: parseListField(t.skills),
    standards: parseListField(t.standards),
    pathwayId: text(t.pathwayId),
    pathwayTitle: text(t.pathwayTitle),
    pathwayDescription: text(t.pathwayDescription),
    pathwayOrder: Number(t.pathwayOrder || 1) || 1,
    pathwayItems: parseListField(t.pathwayItems),
    issuerName: text(t.issuerName) || settings.organizationName,
    issuerOrganization: text(t.issuerOrganization) || settings.organizationName,
    issuerWebsite: normalizeUrl(text(t.issuerWebsite) || settings.defaultCareerCenterUrl),
    careerCenterUrl: normalizeUrl(text(t.careerCenterUrl) || settings.defaultCareerCenterUrl),
    issuerContactEmail: text(t.issuerContactEmail) || settings.supportEmail,
    issuerVerificationNote: text(t.issuerVerificationNote) || settings.footerNote,
    issuerRegistryUrl: normalizeUrl(text(t.issuerRegistryUrl)),
    issuerTrustLabel: text(t.issuerTrustLabel) || 'Official issuer',
    badgeImage: text(t.badgeImage),
    certificateBackground,
    certificateTemplateApplied: { ...layout, backgroundImage: certificateBackground },
    verificationSections: verificationSections(t.verificationSections)
  };
  const ordered: Rec = {};
  for (const key of TEMPLATE_SNAPSHOT_FIELDS) ordered[key] = snapshot[key];
  return ordered;
}

/** V1 `createBadgeRecord` requirements, evaluated on the server-resolved snapshot. */
export function missingTemplateFields(snapshot: Rec): string[] {
  const required = [
    'badgeTitle',
    'publicSummary',
    'meaning',
    'criteria',
    'issuerName',
    'issuerOrganization',
    'issuerWebsite',
    'careerCenterUrl',
    'badgeImage',
    'certificateBackground'
  ];
  return required.filter((key) => !text(snapshot[key]));
}

/** Site-config subset the V1 artifact builders use as fallbacks; frozen per credential. */
export function artifactSiteConfig(settings: CredentialSettings): Rec {
  return {
    organizationName: settings.organizationName,
    supportEmail: settings.supportEmail,
    defaultCareerCenterUrl: settings.defaultCareerCenterUrl,
    footerNote: settings.footerNote,
    publicSiteUrl: settings.publicSiteUrl
  };
}

export function expirationRecordFields(expiration: CredentialExpiration): Rec {
  if (expiration.kind === 'date') {
    return {
      expiresOn: expiration.expiresOn,
      expiresAt: expiration.expiresAt,
      expirationTimezone: expiration.timezone
    };
  }
  if (expiration.kind === 'timestamp') return { expiresAt: expiration.expiresAt };
  return {};
}

/** Fields V2 stores in `issue_record` (V1 record keys not in the recipient/template snapshots). */
export function buildIssueRecord(input: {
  id: string;
  slug: string;
  issueDate: string;
  createdAt: string;
  evidenceUrl: string;
  evidenceText: string;
  expiration: CredentialExpiration;
  settings: CredentialSettings;
  recipientSnapshot: Rec;
  templateSnapshot: Rec;
  certificateLayout: { id: string; source: 'template_version' | 'organization_default' };
}): Rec {
  const slug = input.slug;
  const record: Rec = {
    id: input.id,
    issueDate: displayIssueDate(input.issueDate),
    issueDateISO: input.issueDate,
    evidenceUrl: input.evidenceUrl,
    evidenceText: input.evidenceText,
    status: 'valid',
    neverExpires: input.expiration.kind === 'none',
    ...expirationRecordFields(input.expiration),
    createdAt: input.createdAt,
    source: 'admin',
    slug,
    relativeUrl: `../badges/${slug}/`,
    relativeJsonUrl: `../badges/${slug}/details.json`,
    publicUrl: getPublicBadgeUrl({ publicSiteUrl: input.settings.publicSiteUrl }, slug),
    repoPath: `docs/badges/${slug}/index.html`,
    detailsJsonPath: `docs/badges/${slug}/details.json`,
    openBadgeJsonPath: `docs/badges/${slug}/open-badge.json`,
    verifiableCredentialPath: `docs/badges/${slug}/credential.json`,
    _v2: {
      schema: 'ebadges-issue-record/1',
      siteConfig: artifactSiteConfig(input.settings),
      certificateLayout: input.certificateLayout
    }
  };
  record.verificationHash = buildVerificationHash(
    assembleRecord({
      issueRecord: record,
      recipientSnapshot: input.recipientSnapshot,
      templateSnapshot: input.templateSnapshot
    })
  );
  return record;
}

/** V1 record key order (createBadgeRecord), used to assemble V2-issued records deterministically. */
const V1_KEY_ORDER = [
  'id',
  'awardeeName',
  'awardeeEmail',
  'issueDate',
  'issueDateISO',
  'badgeTemplateId',
  'badgeTitle',
  'badgeLabel',
  'description',
  'publicSummary',
  'meaning',
  'criteria',
  'evidenceLabel',
  'evidencePrompt',
  'evidenceExampleUrl',
  'evidenceDescription',
  'evidenceUrl',
  'evidenceText',
  'skills',
  'standards',
  'pathwayId',
  'pathwayTitle',
  'pathwayDescription',
  'pathwayOrder',
  'pathwayItems',
  'issuerName',
  'issuerOrganization',
  'issuerWebsite',
  'careerCenterUrl',
  'issuerContactEmail',
  'issuerVerificationNote',
  'issuerRegistryUrl',
  'issuerTrustLabel',
  'badgeImage',
  'certificateBackground',
  'certificateTemplateApplied',
  'verificationSections',
  'status',
  'neverExpires',
  'expiresOn',
  'expiresAt',
  'expirationTimezone',
  'createdAt',
  'source',
  'slug',
  'relativeUrl',
  'relativeJsonUrl',
  'publicUrl',
  'repoPath',
  'detailsJsonPath',
  'openBadgeJsonPath',
  'verifiableCredentialPath',
  'verificationHash'
];

/** Base (issue-time) V1-shaped record of a V2-issued credential. `_v2` metadata is excluded. */
export function assembleRecord(parts: {
  issueRecord: Rec;
  recipientSnapshot: Rec;
  templateSnapshot: Rec;
}): Rec {
  const merged: Rec = {
    ...parts.issueRecord,
    ...parts.recipientSnapshot,
    ...parts.templateSnapshot
  };
  delete merged._v2;
  const out: Rec = {};
  for (const key of V1_KEY_ORDER) if (key in merged) out[key] = merged[key];
  for (const key of Object.keys(merged).sort()) if (!(key in out)) out[key] = merged[key];
  return out;
}

export type CredentialRecordSource = {
  id: string;
  status: string;
  deletedAt: string | null;
  recipientSnapshot: Rec;
  templateSnapshot: Rec;
  issueRecord: Rec | null;
  legacyRecord: Rec | null;
  effectiveRecipientName: string;
  effectiveRecipientEmail: string | null;
  effectiveIssueDate: string;
  effectiveDetails: Rec;
  expiration: CredentialExpiration;
  currentRevision: number;
};

/** Original issue-time record: exact V1 reconstruction for migrated rows; assembled for V2 rows. */
export function baseRecord(source: CredentialRecordSource): Rec {
  if (source.legacyRecord) {
    return reconstructV1Record({
      recipientSnapshot: source.recipientSnapshot,
      templateSnapshot: source.templateSnapshot,
      legacyRecord: source.legacyRecord,
      deletedAt: null,
      collection: 'active'
    }) as Rec;
  }
  return assembleRecord({
    issueRecord: source.issueRecord ?? {},
    recipientSnapshot: source.recipientSnapshot,
    templateSnapshot: source.templateSnapshot
  });
}

/**
 * Effective (current) record: the issue-time record with audited corrections
 * applied. Identifier, slug and public URL never change. The record's
 * `verificationHash` is the current integrity digest of the effective
 * representation (SHA-256 over V1's hashed fields); the original digest is
 * kept separately and remains resolvable.
 */
export function effectiveRecord(source: CredentialRecordSource): Rec {
  const base = baseRecord(source);
  if (source.currentRevision === 0) return base;
  const record: Rec = {
    ...base,
    awardeeName: source.effectiveRecipientName,
    issueDateISO: source.effectiveIssueDate,
    ...source.effectiveDetails
  };
  if (source.effectiveRecipientEmail === null) delete record.awardeeEmail;
  else record.awardeeEmail = source.effectiveRecipientEmail;
  if (source.effectiveIssueDate !== base.issueDateISO) {
    record.issueDate = displayIssueDate(source.effectiveIssueDate);
  }
  for (const key of ['expiresOn', 'expiresAt', 'expirationTimezone']) delete record[key];
  Object.assign(record, expirationRecordFields(source.expiration), {
    neverExpires: source.expiration.kind === 'none'
  });
  record.verificationHash = buildVerificationHash(record);
  const ordered: Rec = {};
  for (const key of V1_KEY_ORDER) if (key in record) ordered[key] = record[key];
  for (const key of Object.keys(record).sort()) if (!(key in ordered)) ordered[key] = record[key];
  return ordered;
}

export type ArtifactKind = 'details_json' | 'open_badge_json' | 'credential_json';

export type GeneratedArtifact = { kind: ArtifactKind; content: Rec; contentHash: string };

/**
 * Portable artifacts from the effective record via the V1 builders. Adds
 * `validUntil` for expiring credentials. Recipient email and internal fields
 * are never included. Deterministic for a given record and site config.
 */
export function generateArtifacts(record: Rec, siteConfig: Rec): GeneratedArtifact[] {
  const validUntil =
    record.neverExpires === false && typeof record.expiresAt === 'string'
      ? record.expiresAt
      : undefined;
  const details = toPublicBadge(record);
  const openBadge = badgeToOpenBadge(record, siteConfig);
  const vc = badgeToVcJson(record, siteConfig);
  if (validUntil) {
    openBadge.validUntil = validUntil;
    vc.validUntil = validUntil;
  }
  const out: Array<[ArtifactKind, Rec]> = [
    ['details_json', details],
    ['open_badge_json', openBadge],
    ['credential_json', vc]
  ];
  return out.map(([kind, content]) => {
    const normalized = JSON.parse(JSON.stringify(content)) as Rec;
    return { kind, content: normalized, contentHash: sha256Hex(v1PrettyJson(content)) };
  });
}

export function siteConfigForRecord(source: { issueRecord: Rec | null }, fallback: Rec): Rec {
  const v2 = source.issueRecord?._v2 as Rec | undefined;
  return (v2?.siteConfig as Rec | undefined) ?? fallback;
}
