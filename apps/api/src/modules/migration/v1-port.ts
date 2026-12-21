/**
 * Faithful TypeScript port of the pure V1 helpers that define credential
 * identity, public URLs, and portable artifacts (lib/store.js,
 * lib/credential-utils.js, lib/site-generator.js). Behavior must stay
 * byte-compatible with V1; tests compare this module against the legacy code.
 * The migration engine never imports the legacy modules at runtime.
 */
import { createHash } from 'node:crypto';

type Rec = Record<string, unknown>;

export const V1_DEFAULT_SITE_CONFIG = {
  siteName: 'CSUN Career Center E-Badges',
  organizationName: 'CSUN Career Center',
  heroTitle: 'CSUN Career Center E-Badges',
  heroIntro:
    'Access the protected badge directory, verify official CSUN Career Center credentials, and issue polished e-badges with matching certificates.',
  publicSiteUrl: 'https://YOUR-GITHUB-USERNAME.github.io/YOUR-REPO-NAME',
  defaultCareerCenterUrl: 'https://csun.edu/career',
  supportEmail: 'career.center@csun.edu',
  credentialPrefix: 'CSUNCC',
  footerNote: 'Official credential records are maintained by the CSUN Career Center.'
} as const;

export const V1_EMAIL_CONFIG_KEYS = [
  'emailBrevoEnabled',
  'emailBrevoApiKey',
  'emailBrevoSenderEmail',
  'emailBrevoSenderName',
  'emailBrevoReplyTo',
  'emailBrevoTransport',
  'emailAwardTemplates',
  'emailAwardDefaultTemplateId'
] as const;

export const V1_DEFAULT_CERTIFICATE_TEMPLATE = {
  backgroundImage: 'assets/certificate.png',
  fileNameSuffix: '_Certificate',
  name: {
    x: 2000,
    y: 1400,
    fontSize: 180,
    fontFamily: 'Times New Roman',
    fontWeight: 'bold',
    color: '#000000',
    align: 'center',
    maxWidth: 2400
  },
  date: {
    x: 1150,
    y: 2150,
    fontSize: 48,
    fontFamily: 'Arial',
    fontWeight: 'normal',
    color: '#333333',
    align: 'center',
    maxWidth: 700
  }
};

const DEFAULT_VERIFICATION_SECTIONS = {
  recipient: true,
  meaning: true,
  criteria: true,
  issuerTrust: true,
  evidence: true,
  skills: true,
  pathway: true,
  certificate: true
};

export const V1_DEFAULT_TEMPLATE_FIELDS: Rec = {
  id: '',
  title: '',
  badgeLabel: '',
  description: '',
  publicSummary: '',
  meaning: '',
  criteria: '',
  evidenceLabel: 'Evidence',
  evidencePrompt: '',
  evidenceExampleUrl: '',
  evidenceDescription: '',
  skills: [],
  standards: [],
  pathwayId: '',
  pathwayTitle: '',
  pathwayDescription: '',
  pathwayOrder: 1,
  pathwayItems: [],
  issuerName: 'CSUN Career Center',
  issuerOrganization: 'CSUN Career Center',
  issuerWebsite: 'https://csun.edu',
  careerCenterUrl: 'https://csun.edu/career',
  issuerContactEmail: 'career.center@csun.edu',
  issuerVerificationNote:
    'Issued directly by the CSUN Career Center and maintained in the official credential registry.',
  issuerRegistryUrl: '',
  issuerTrustLabel: 'Official issuer',
  badgeImage: 'assets/badges/career-champion-badge.svg',
  certificateBackground: 'assets/certificate.png',
  verificationSections: DEFAULT_VERIFICATION_SECTIONS,
  certificateTemplateOverrideEnabled: false,
  certificateTemplate: V1_DEFAULT_CERTIFICATE_TEMPLATE,
  widgetLayout: 'stacked',
  emailAwardTemplateId: ''
};

function asRec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}

function s(value: unknown): string {
  return String(value || '');
}

export function normalizeUrl(url: unknown): string {
  return s(url).trim().replace(/\/+$/, '');
}

export function slugify(value: unknown): string {
  return s(value)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 80);
}

export function buildBadgeSlug(badge: Rec): string {
  const base = slugify(`${badge.awardeeName}-${badge.badgeTitle}`) || slugify(badge.id) || 'badge';
  return `${base}-${slugify(badge.id).toLowerCase()}`;
}

export function isSafeSlug(slug: unknown): boolean {
  return /^[a-z0-9][a-z0-9-]*$/i.test(String(slug || ''));
}

export function hasConfiguredPublicUrl(siteConfig: Rec): boolean {
  const base = normalizeUrl(siteConfig.publicSiteUrl || '');
  return Boolean(base) && !/YOUR-GITHUB-USERNAME|YOUR-REPO-NAME/.test(base);
}

export function getPublicBadgeUrl(siteConfig: Rec, slug: string): string {
  if (!hasConfiguredPublicUrl(siteConfig)) {
    return `/badges/${slug}/`;
  }
  return `${normalizeUrl(siteConfig.publicSiteUrl)}/badges/${slug}/`;
}

export function parseListField(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item || '').trim()).filter(Boolean);
  }
  return s(value)
    .split(/\r?\n|,|;/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeEvidence(record: Rec) {
  return {
    label: String(record.evidenceLabel || 'Evidence').trim() || 'Evidence',
    prompt: s(record.evidencePrompt).trim(),
    description: s(record.evidenceDescription).trim(),
    exampleUrl: s(record.evidenceExampleUrl).trim(),
    submissionUrl: s(record.evidenceUrl).trim(),
    submissionNote: s(record.evidenceText).trim()
  };
}

function normalizeIssuerTrust(record: Rec, siteConfig: Rec) {
  return {
    issuerTrustLabel:
      String(record.issuerTrustLabel || 'Official issuer').trim() || 'Official issuer',
    issuerVerificationNote: String(
      record.issuerVerificationNote || siteConfig.footerNote || ''
    ).trim(),
    issuerContactEmail: String(record.issuerContactEmail || siteConfig.supportEmail || '').trim(),
    issuerRegistryUrl: s(record.issuerRegistryUrl).trim(),
    issuerWebsite: s(record.issuerWebsite).trim(),
    careerCenterUrl: String(
      record.careerCenterUrl || siteConfig.defaultCareerCenterUrl || ''
    ).trim(),
    issuerName: String(record.issuerName || siteConfig.organizationName || '').trim(),
    issuerOrganization: String(
      record.issuerOrganization || siteConfig.organizationName || ''
    ).trim()
  };
}

function normalizePathway(record: Rec) {
  return {
    pathwayId: s(record.pathwayId).trim(),
    pathwayTitle: s(record.pathwayTitle).trim(),
    pathwayDescription: s(record.pathwayDescription).trim(),
    pathwayOrder: Number(record.pathwayOrder || 1) || 1,
    pathwayItems: parseListField(record.pathwayItems)
  };
}

export function buildVerificationHash(badge: Rec): string {
  const payload = {
    id: badge.id,
    slug: badge.slug,
    awardeeName: badge.awardeeName,
    badgeTitle: badge.badgeTitle,
    issueDateISO: badge.issueDateISO,
    issuerName: badge.issuerName,
    badgeTemplateId: badge.badgeTemplateId,
    publicUrl: badge.publicUrl
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function badgeToOpenBadge(badge: Rec, siteConfig: Rec): Rec {
  const trust = normalizeIssuerTrust(badge, siteConfig);
  const evidence = normalizeEvidence(badge);
  const pathway = normalizePathway(badge);
  const skills = parseListField(badge.skills);
  const standards = parseListField(badge.standards);

  return {
    '@context': [
      'https://www.w3.org/ns/credentials/v2',
      'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json'
    ],
    id: badge.publicUrl,
    type: ['VerifiableCredential', 'OpenBadgeCredential'],
    name: badge.badgeTitle,
    description: badge.publicSummary || badge.description || badge.meaning,
    validFrom: badge.issueDateISO,
    issuer: {
      type: 'Profile',
      id: trust.issuerWebsite || trust.careerCenterUrl || siteConfig.defaultCareerCenterUrl,
      name: trust.issuerName,
      url: trust.issuerWebsite || trust.careerCenterUrl || siteConfig.defaultCareerCenterUrl,
      email: trust.issuerContactEmail,
      official: true,
      verificationNote: trust.issuerVerificationNote,
      registryUrl: trust.issuerRegistryUrl || undefined
    },
    credentialSubject: {
      type: ['AchievementSubject'],
      id: `urn:uuid:${badge.id}`,
      name: badge.awardeeName,
      achievement: {
        id: `${badge.publicUrl}#achievement`,
        type: 'Achievement',
        name: badge.badgeTitle,
        description: badge.publicSummary || badge.description || badge.meaning,
        criteria: {
          narrative: badge.criteria
        },
        image: badge.badgeImage,
        skills,
        standards,
        pathway,
        evidence,
        alignment: standards.map((label) => ({ targetName: label }))
      }
    },
    verificationHash: buildVerificationHash(badge)
  };
}

export function badgeToVcJson(badge: Rec, siteConfig: Rec): Rec {
  const trust = normalizeIssuerTrust(badge, siteConfig);
  const evidence = normalizeEvidence(badge);
  const pathway = normalizePathway(badge);
  return {
    '@context': ['https://www.w3.org/ns/credentials/v2'],
    id: badge.publicUrl,
    type: ['VerifiableCredential', 'EducationalOccupationalCredential'],
    issuer: {
      id: trust.issuerWebsite || trust.careerCenterUrl || siteConfig.defaultCareerCenterUrl,
      name: trust.issuerName,
      official: true,
      contactEmail: trust.issuerContactEmail,
      registryUrl: trust.issuerRegistryUrl || undefined
    },
    validFrom: badge.issueDateISO,
    credentialSubject: {
      id: `urn:uuid:${badge.id}`,
      name: badge.awardeeName,
      achievementTitle: badge.badgeTitle,
      publicSummary: badge.publicSummary || badge.description || badge.meaning,
      meaning: badge.meaning,
      criteria: badge.criteria,
      evidence,
      skills: parseListField(badge.skills),
      standards: parseListField(badge.standards),
      pathway
    },
    proof: {
      type: 'Sha256IntegrityProof',
      verificationMethod: badge.publicUrl,
      created: badge.createdAt,
      proofPurpose: 'assertionMethod',
      proofValue: buildVerificationHash(badge)
    }
  };
}

/** details.json content: the stored badge record minus recipient email. */
export function toPublicBadge(badge: Rec): Rec {
  const rest = { ...badge };
  delete rest.awardeeEmail;
  return rest;
}

export function stripEmailKeys(source: unknown): Rec {
  const out = { ...asRec(source) };
  for (const key of V1_EMAIL_CONFIG_KEYS) delete out[key];
  return out;
}

export function pickEmailKeys(source: unknown): Rec {
  const input = asRec(source);
  const out: Rec = {};
  for (const key of V1_EMAIL_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(input, key)) out[key] = input[key];
  }
  return out;
}

/**
 * Non-email site configuration exactly as V1 resolves it (defaults + stored,
 * trailing slashes removed from publicSiteUrl). Used to rebuild artifacts.
 */
export function effectiveSiteConfig(siteBlob: unknown): Rec {
  const site = asRec(siteBlob);
  return {
    ...V1_DEFAULT_SITE_CONFIG,
    ...stripEmailKeys(site),
    publicSiteUrl: normalizeUrl(site.publicSiteUrl || V1_DEFAULT_SITE_CONFIG.publicSiteUrl)
  };
}

export function normalizeCertificateConfig(
  config: unknown,
  fallback: unknown = V1_DEFAULT_CERTIFICATE_TEMPLATE
): Rec {
  const c = asRec(config);
  const f = asRec(fallback);
  return {
    ...V1_DEFAULT_CERTIFICATE_TEMPLATE,
    ...f,
    ...c,
    name: {
      ...V1_DEFAULT_CERTIFICATE_TEMPLATE.name,
      ...asRec(f.name),
      ...asRec(c.name)
    },
    date: {
      ...V1_DEFAULT_CERTIFICATE_TEMPLATE.date,
      ...asRec(f.date),
      ...asRec(c.date)
    }
  };
}

function normalizeTemplateVerificationSections(source: unknown) {
  const value = asRec(source);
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

/** `normalizeBadgeTemplate` from lib/store.js (what V1 actually serves for a catalog entry). */
export function normalizeBadgeTemplate(template: unknown): Rec {
  const source = asRec(template);
  return {
    ...V1_DEFAULT_TEMPLATE_FIELDS,
    ...source,
    publicSummary: source.publicSummary || source.description || '',
    description: source.description || source.publicSummary || '',
    skills: parseListField(source.skills),
    standards: parseListField(source.standards),
    pathwayItems: parseListField(source.pathwayItems),
    pathwayOrder: Number(source.pathwayOrder || 1) || 1,
    verificationSections: normalizeTemplateVerificationSections(source.verificationSections),
    certificateTemplateOverrideEnabled: Boolean(source.certificateTemplateOverrideEnabled),
    certificateTemplate: normalizeCertificateConfig(
      source.certificateTemplate,
      V1_DEFAULT_CERTIFICATE_TEMPLATE
    )
  };
}

/** `getCertificateTemplateForTemplate` from lib/store.js. */
export function certificateLayoutForTemplate(template: unknown, globalTemplate: unknown): Rec {
  const normalized = normalizeBadgeTemplate(template);
  const global = asRec(globalTemplate);
  const override = asRec(normalized.certificateTemplate);
  if (normalized.certificateTemplateOverrideEnabled) {
    return normalizeCertificateConfig(
      {
        ...override,
        backgroundImage:
          normalized.certificateBackground || override.backgroundImage || global.backgroundImage
      },
      global
    );
  }
  return normalizeCertificateConfig(
    {
      ...global,
      backgroundImage: normalized.certificateBackground || global.backgroundImage
    },
    global
  );
}
