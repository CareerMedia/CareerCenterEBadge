/**
 * Synthetic V1 snapshot generator (Phase 4). Every identity is fictional:
 * names are invented, emails use the reserved `.invalid` TLD, credential ids
 * carry a `ZZ…` namespace, and template ids start with `zz-synthetic`.
 *
 * Records are shaped exactly like V1 `createBadgeRecord` output (server.js) so
 * the migration engine is exercised against the real legacy schema.
 *
 * The template catalog and assets are constant across namespaces, so repeated
 * hosted runs reuse the same immutable synthetic template versions.
 */
import fs from 'node:fs';
import path from 'node:path';
import { v1PrettyJson } from '../../src/modules/migration/canonical.js';
import {
  badgeToOpenBadge,
  badgeToVcJson,
  buildBadgeSlug,
  buildVerificationHash,
  effectiveSiteConfig,
  getPublicBadgeUrl,
  normalizeBadgeTemplate,
  normalizeCertificateConfig,
  toPublicBadge,
  V1_DEFAULT_CERTIFICATE_TEMPLATE
} from '../../src/modules/migration/v1-port.js';

type Rec = Record<string, unknown>;

/** Fake secret used only to prove redaction; never a real credential. */
export const SYNTHETIC_FAKE_BREVO_KEY =
  'xkeysib-zzsyntheticfakekey0000000000000000000000000000000000000000-ZZFAKE01';
export const SYNTHETIC_CAPTURED_AT = '2026-01-15T00:00:00.000Z';

const PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);
const PNG_BG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);
const SVG_SAFE = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#c8102e"/></svg>\n'
);
const SVG_UNSAFE = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>\n'
);
const NOT_A_PNG = Buffer.from('this file claims to be a png but is not\n');

export const SYNTHETIC_SITE_CONFIG: Rec = {
  siteName: 'ZZ Synthetic E-Badges',
  organizationName: 'ZZ Synthetic Career Center',
  heroTitle: 'ZZ Synthetic E-Badges',
  heroIntro: 'Synthetic migration fixture.',
  publicSiteUrl: 'https://badges.synthetic.example.invalid/ebadges',
  defaultCareerCenterUrl: 'https://career.synthetic.example.invalid',
  supportEmail: 'support@synthetic.example.invalid',
  credentialPrefix: 'ZZSYN',
  footerNote: 'Synthetic records for migration testing only.'
};

const ISSUER: Rec = {
  issuerName: 'ZZ Synthetic Career Center',
  issuerOrganization: 'ZZ Synthetic University',
  issuerWebsite: 'https://synthetic.example.invalid',
  careerCenterUrl: 'https://career.synthetic.example.invalid',
  issuerContactEmail: 'issuer@synthetic.example.invalid',
  issuerVerificationNote: 'Synthetic issuer for migration testing.',
  issuerRegistryUrl: '',
  issuerTrustLabel: 'Synthetic issuer'
};

const CUSTOM_CERTIFICATE = normalizeCertificateConfig({
  ...V1_DEFAULT_CERTIFICATE_TEMPLATE,
  backgroundImage: 'assets/uploads/certificate-backgrounds/zz-background.png',
  nameX: 812,
  nameY: 604,
  nameFontSize: 64
});

export const SYNTHETIC_TEMPLATES: Rec[] = [
  {
    id: 'zz-synthetic-career-ready',
    title: 'ZZ Synthetic Career Ready',
    badgeLabel: 'Career Ready',
    description: 'Synthetic career readiness badge.',
    publicSummary: 'Completed the synthetic career readiness series.',
    meaning: 'Synthetic meaning text.',
    criteria: 'Attend three synthetic workshops.',
    evidenceLabel: 'Reflection',
    evidencePrompt: 'Share a synthetic reflection link.',
    skills: ['Communication', 'Teamwork'],
    standards: ['ZZ-STD-1'],
    pathwayId: 'zz-pathway',
    pathwayTitle: 'ZZ Synthetic Pathway',
    pathwayOrder: 1,
    pathwayItems: ['Step one', 'Step two'],
    ...ISSUER,
    badgeImage: 'assets/uploads/badge-icons/zz-icon-a.png',
    certificateBackground: 'assets/uploads/certificate-backgrounds/zz-background.png',
    certificateTemplateOverrideEnabled: true,
    certificateTemplate: CUSTOM_CERTIFICATE,
    widgetLayout: 'compact',
    emailAwardTemplateId: 'zz-award-default'
  },
  {
    id: 'zz-synthetic-networking',
    title: 'ZZ Synthetic Networking — Café Series',
    badgeLabel: 'Networking',
    description: 'Synthetic networking badge with “special” characters & symbols.',
    publicSummary: 'Completed the synthetic networking café series.',
    meaning: 'Synthetic networking meaning.',
    criteria: 'Attend two synthetic networking events.',
    skills: 'Networking; Professional presence',
    ...ISSUER,
    badgeImage: 'assets/badges/zz-synthetic-network.svg',
    certificateBackground: 'assets/uploads/certificate-backgrounds/zz-background.png'
  },
  {
    id: 'zz-synthetic-resume',
    title: 'ZZ Synthetic Resume Review',
    badgeLabel: 'Resume',
    description: 'Synthetic resume badge.',
    publicSummary: 'Completed a synthetic resume review.',
    meaning: 'Synthetic resume meaning.',
    criteria: 'Submit a synthetic resume.',
    ...ISSUER,
    badgeImage: 'assets/uploads/badge-icons/zz-icon-a-copy.png',
    certificateBackground: 'assets/uploads/certificate-backgrounds/zz-missing-background.png'
  },
  {
    id: 'zz-synthetic-unsafe-art',
    title: 'ZZ Synthetic Unsafe Artwork',
    badgeLabel: 'Unsafe art',
    description: 'Template whose artwork fails validation.',
    publicSummary: 'Synthetic.',
    meaning: 'Synthetic.',
    criteria: 'Synthetic.',
    ...ISSUER,
    badgeImage: 'assets/uploads/badge-icons/zz-unsafe.svg',
    certificateBackground: 'assets/uploads/badge-icons/zz-corrupt.png'
  }
];

const CERTIFICATE_GLOBAL = normalizeCertificateConfig({
  ...V1_DEFAULT_CERTIFICATE_TEMPLATE,
  backgroundImage: 'assets/uploads/certificate-backgrounds/zz-background.png'
});

const TEMPLATE_FIELDS = [
  'badgeLabel',
  'description',
  'publicSummary',
  'meaning',
  'criteria',
  'evidenceLabel',
  'evidencePrompt',
  'evidenceExampleUrl',
  'evidenceDescription',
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
  'verificationSections'
];

/** Mirrors V1 mergeTemplateFields + createBadgeRecord for a catalog template. */
function issue(
  ns: string,
  seq: number,
  input: {
    name: string;
    email?: string | null;
    templateId?: string | null;
    overrides?: Rec;
    issueDateISO: string;
    source?: string;
    status?: string;
    createdAt?: string | null;
  }
): Rec {
  const template = input.templateId
    ? normalizeBadgeTemplate(
        SYNTHETIC_TEMPLATES.find((t) => t.id === input.templateId) ?? {
          id: input.templateId,
          title: input.templateId,
          ...ISSUER
        }
      )
    : null;
  const fromTemplate: Rec = {};
  if (template) {
    for (const key of TEMPLATE_FIELDS) fromTemplate[key] = template[key];
    fromTemplate.badgeTitle = template.title;
    fromTemplate.certificateTemplateApplied = template.certificateTemplateOverrideEnabled
      ? normalizeCertificateConfig(template.certificateTemplate)
      : CERTIFICATE_GLOBAL;
  } else {
    Object.assign(fromTemplate, ISSUER, {
      badgeTitle: 'ZZ Synthetic Ad-hoc Award',
      badgeLabel: 'Ad-hoc',
      description: 'Issued without a template.',
      publicSummary: 'Synthetic ad-hoc award.',
      meaning: 'Synthetic.',
      criteria: 'Synthetic.',
      badgeImage: 'assets/uploads/badge-icons/zz-icon-a.png',
      certificateBackground: 'assets/uploads/certificate-backgrounds/zz-background.png',
      certificateTemplateApplied: CERTIFICATE_GLOBAL
    });
  }
  const [y, m, d] = input.issueDateISO.split('-');
  const id = `${ns}-${y}-${String(seq).padStart(4, '0')}`;
  const record: Rec = {
    id,
    awardeeName: input.name,
    ...(input.email === null ? {} : { awardeeEmail: input.email ?? '' }),
    issueDate: `${m}/${d}/${y}`,
    issueDateISO: input.issueDateISO,
    badgeTemplateId: input.templateId ?? '',
    ...fromTemplate,
    status: input.status ?? 'valid',
    neverExpires: true,
    ...(input.createdAt === null
      ? {}
      : { createdAt: input.createdAt ?? `${input.issueDateISO}T17:30:00.000Z` }),
    source: input.source ?? 'admin',
    ...(input.overrides ?? {})
  };
  if (
    input.overrides &&
    'neverExpires' in input.overrides &&
    input.overrides.neverExpires === undefined
  ) {
    delete record.neverExpires;
  }
  const site = effectiveSiteConfig(SYNTHETIC_SITE_CONFIG);
  record.slug = (input.overrides?.slug as string | undefined) ?? buildBadgeSlug(record);
  record.relativeUrl = `badges/${record.slug}/`;
  record.relativeJsonUrl = `badges/${record.slug}/details.json`;
  record.publicUrl = getPublicBadgeUrl(site, String(record.slug));
  record.repoPath = `docs/badges/${record.slug}/index.html`;
  record.detailsJsonPath = `docs/badges/${record.slug}/details.json`;
  record.openBadgeJsonPath = `docs/badges/${record.slug}/open-badge.json`;
  record.verifiableCredentialPath = `docs/badges/${record.slug}/credential.json`;
  record.verificationHash = buildVerificationHash(record);
  return record;
}

export type SyntheticSnapshot = {
  namespace: string;
  files: Map<string, Buffer>;
  expected: {
    importableActive: string[];
    importableDeleted: string[];
    blockedSourceKeys: string[];
    sharedEmailConflict: string[];
  };
};

const encode = (value: unknown) => Buffer.from(v1PrettyJson(value));
const ndjson = (lines: Array<unknown | string>) =>
  Buffer.from(lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');

export function buildSyntheticSnapshot(namespace: string): SyntheticSnapshot {
  if (!/^ZZ[A-Z0-9]{1,24}$/.test(namespace))
    throw new Error('Synthetic namespace must match ^ZZ[A-Z0-9]{1,24}$');
  const ns = namespace;
  const site = effectiveSiteConfig(SYNTHETIC_SITE_CONFIG);
  const n = (seq: number, input: Parameters<typeof issue>[2]) => issue(ns, seq, input);

  // Valid, importable credentials.
  const alpha1 = n(1, {
    name: 'Avery Synthetic',
    email: 'avery@learners.example.invalid',
    templateId: 'zz-synthetic-career-ready',
    issueDateISO: '2025-02-03'
  });
  const alpha2 = n(2, {
    name: 'Avery Synthetic',
    email: 'Avery@Learners.Example.Invalid',
    templateId: 'zz-synthetic-networking',
    issueDateISO: '2025-03-04',
    source: 'admin-bulk-issue'
  });
  const alphaVariant = n(3, {
    name: 'avery  synthetic',
    email: 'avery@learners.example.invalid',
    templateId: 'zz-synthetic-resume',
    issueDateISO: '2025-03-05'
  });
  const sharedOther = n(4, {
    name: 'Blake Placeholder',
    email: 'avery@learners.example.invalid',
    templateId: 'zz-synthetic-career-ready',
    issueDateISO: '2025-03-06',
    source: 'public-generator',
    overrides: {
      evidenceUrl: 'https://evidence.synthetic.example.invalid/blake',
      evidenceText: 'Synthetic reflection.'
    }
  });
  // Historical template content (catalog changed later): a second reconstructed version.
  const historical = n(5, {
    name: 'Casey Fixture',
    email: 'casey@learners.example.invalid',
    templateId: 'zz-synthetic-career-ready',
    issueDateISO: '2024-09-10',
    overrides: {
      description: 'Older synthetic career readiness description.',
      criteria: 'Attend two synthetic workshops (2024 rules).'
    }
  });
  const unicode = n(6, {
    name: 'Zoë Ñandú-O’Brien 李',
    email: 'zoe@learners.example.invalid',
    templateId: 'zz-synthetic-networking',
    issueDateISO: '2025-04-01',
    status: 'revoked'
  });
  const expiring = n(7, {
    name: 'Devon Example',
    email: 'devon@learners.example.invalid',
    templateId: 'zz-synthetic-resume',
    issueDateISO: '2025-05-01',
    overrides: { neverExpires: false, expiresAt: '2027-06-30' }
  });
  const csvRestored = n(8, {
    name: 'Emery Restored',
    email: null,
    templateId: 'zz-synthetic-career-ready',
    issueDateISO: '2025-05-02',
    createdAt: null,
    overrides: { neverExpires: undefined }
  });
  delete csvRestored.verificationHash;
  const retired = n(9, {
    name: 'Finley Archive',
    email: 'finley@learners.example.invalid',
    templateId: 'zz-synthetic-retired-series',
    issueDateISO: '2024-01-15',
    status: 'invalid'
  });
  const untemplated = n(10, {
    name: 'Gray Adhoc',
    email: 'gray@learners.example.invalid',
    templateId: null,
    issueDateISO: '2025-06-01'
  });
  const unknownSource = n(11, {
    name: 'Harper Import',
    email: 'harper@learners.example.invalid',
    templateId: 'zz-synthetic-networking',
    issueDateISO: '2025-06-02',
    source: 'legacy-import'
  });
  const malformedEmail = n(12, {
    name: 'Indigo Typo',
    email: 'indigo-at-learners.example.invalid',
    templateId: 'zz-synthetic-networking',
    issueDateISO: '2025-06-03'
  });
  const unsafeArt = n(13, {
    name: 'Jules Artwork',
    email: 'jules@learners.example.invalid',
    templateId: 'zz-synthetic-unsafe-art',
    issueDateISO: '2025-06-04'
  });
  const urlChanged = n(14, {
    name: 'Kai Moved',
    email: 'kai@learners.example.invalid',
    templateId: 'zz-synthetic-career-ready',
    issueDateISO: '2025-06-05'
  });
  urlChanged.publicUrl = `https://old-host.synthetic.example.invalid/badges/${urlChanged.slug}/`;
  urlChanged.verificationHash = buildVerificationHash(urlChanged);

  // Blocked: duplicate ids, duplicate slugs, malformed records.
  const dupIdA = n(20, {
    name: 'Lane Duplicate',
    email: 'lane@learners.example.invalid',
    templateId: 'zz-synthetic-career-ready',
    issueDateISO: '2025-07-01'
  });
  const dupIdB = n(20, {
    name: 'Lane Other',
    email: 'lane2@learners.example.invalid',
    templateId: 'zz-synthetic-networking',
    issueDateISO: '2025-07-02'
  });
  const dupSlugA = n(21, {
    name: 'Morgan Slug',
    email: 'morgan@learners.example.invalid',
    templateId: 'zz-synthetic-career-ready',
    issueDateISO: '2025-07-03',
    overrides: { slug: `zz-shared-slug-${ns.toLowerCase()}` }
  });
  const dupSlugB = n(22, {
    name: 'Morgan Slug',
    email: 'morgan@learners.example.invalid',
    templateId: 'zz-synthetic-career-ready',
    issueDateISO: '2025-07-04',
    overrides: { slug: `zz-shared-slug-${ns.toLowerCase()}` }
  });
  const badDate = n(23, {
    name: 'Nico Baddate',
    email: 'nico@learners.example.invalid',
    templateId: 'zz-synthetic-career-ready',
    issueDateISO: '2025-07-05',
    overrides: { issueDateISO: '2025-13-45' }
  });
  const badStatus = n(24, {
    name: 'Oakley Status',
    email: 'oakley@learners.example.invalid',
    templateId: 'zz-synthetic-career-ready',
    issueDateISO: '2025-07-06',
    status: 'archived'
  });
  const conflictingExpiry = n(25, {
    name: 'Parker Expiry',
    email: 'parker@learners.example.invalid',
    templateId: 'zz-synthetic-resume',
    issueDateISO: '2025-07-07',
    overrides: { expiresAt: '2026-01-01' }
  });
  const badId = {
    ...n(26, {
      name: 'Quinn Badid',
      email: 'quinn@learners.example.invalid',
      templateId: 'zz-synthetic-resume',
      issueDateISO: '2025-07-08'
    }),
    id: `${ns} 2025/0026`
  };

  const badges: unknown[] = [
    alpha1,
    alpha2,
    alphaVariant,
    sharedOther,
    historical,
    unicode,
    expiring,
    csvRestored,
    retired,
    untemplated,
    unknownSource,
    malformedEmail,
    unsafeArt,
    urlChanged,
    dupIdA,
    dupIdB,
    dupSlugA,
    dupSlugB,
    badDate,
    badStatus,
    conflictingExpiry,
    badId,
    'not-a-credential-object'
  ];

  const deletedFlat: Rec = {
    ...n(30, {
      name: 'Rowan Removed',
      email: 'rowan@learners.example.invalid',
      templateId: 'zz-synthetic-career-ready',
      issueDateISO: '2024-11-11'
    }),
    deletedAt: '2025-01-20T10:00:00.000Z'
  };
  const deletedWrapped = {
    badge: n(31, {
      name: 'Sage Wrapped',
      email: 'sage@learners.example.invalid',
      templateId: 'zz-synthetic-networking',
      issueDateISO: '2024-12-12',
      status: 'revoked'
    }),
    deletedAt: '2025-02-02T09:00:00.000Z',
    deletedBy: 'admin'
  };
  const deletedBadTimestamp: Rec = {
    ...n(32, {
      name: 'Tatum Undated',
      email: 'tatum@learners.example.invalid',
      templateId: 'zz-synthetic-resume',
      issueDateISO: '2024-12-13'
    }),
    deletedAt: 'sometime'
  };
  const deletedBadges: unknown[] = [deletedFlat, deletedWrapped, deletedBadTimestamp];

  const bulkIssueJobs = [
    {
      id: 'zz-bulk-job-1',
      createdAt: '2025-03-04T16:00:00.000Z',
      status: 'completed',
      templateId: 'zz-synthetic-networking',
      total: 2,
      issued: 1,
      failed: 1,
      rows: [
        { row: 1, status: 'issued', badgeId: alpha2.id },
        { row: 2, status: 'failed', error: 'Awardee email must be a valid email address.' }
      ]
    }
  ];

  const emailConfig = {
    emailBrevoEnabled: false,
    emailBrevoApiKey: SYNTHETIC_FAKE_BREVO_KEY,
    emailBrevoSenderEmail: 'sender@synthetic.example.invalid',
    emailBrevoSenderName: 'ZZ Synthetic Sender',
    emailBrevoReplyTo: 'reply@synthetic.example.invalid',
    emailBrevoTransport: 'api',
    emailAwardDefaultTemplateId: 'zz-award-default',
    // Same entry shape and placeholder tokens as V1 normalizeEmailAwardTemplateEntry / brevo-mailer.
    emailAwardTemplates: [
      {
        id: 'zz-award-default',
        name: 'Default synthetic award',
        subject: 'Your {badge-name} Badge Has Been Awarded',
        bodyPlain:
          'Hello {recipient-name},\n\nBadge: {badge-link} ({badge-id})\n\nBest regards,\n{sender-name}',
        bodyHtml:
          '<!DOCTYPE html>\n<html lang="en"><body><p>Hello {recipient-name},</p><p><strong>Badge:</strong> {badge-link}</p><p>Best regards,<br />{sender-name}</p></body></html>'
      },
      {
        id: 'zz-award-networking',
        name: 'Networking award',
        subject: '{organization-name}: {badge-name}',
        bodyPlain: 'Questions? Contact {support-email}. Visit {site-name}.',
        bodyHtml: '<p>Questions? Contact {support-email}. Visit {site-name}.</p>'
      }
    ]
  };

  const analyticsSummary = {
    totals: { badge_issued: 14, badge_viewed: 3 },
    updatedAt: '2025-06-05T00:00:00.000Z'
  };
  const appState = {
    badges,
    deletedBadges,
    templates: SYNTHETIC_TEMPLATES,
    certificateTemplate: CERTIFICATE_GLOBAL,
    siteConfig: SYNTHETIC_SITE_CONFIG,
    bulkIssueJobs,
    analyticsSummary
  };

  const files = new Map<string, Buffer>();
  files.set(
    'snapshot-provenance.json',
    encode({
      sourceRepository: 'synthetic/legacy-v1-fixture',
      dataBranch: null,
      dataCommit: null,
      codeCommit: null,
      capturedAt: SYNTHETIC_CAPTURED_AT,
      capturedBy: 'synthetic-fixture-generator',
      sourceKind: 'synthetic',
      syntheticNamespace: ns
    })
  );
  files.set('data/badges.json', encode(badges));
  files.set('data/deleted-badges.json', encode(deletedBadges));
  files.set('data/badge-catalog.json', encode(SYNTHETIC_TEMPLATES));
  files.set('data/certificate-template.json', encode(CERTIFICATE_GLOBAL));
  files.set('data/site-config.json', encode(SYNTHETIC_SITE_CONFIG));
  files.set('data/email-config.json', encode(emailConfig));
  files.set('data/app-state.json', encode(appState));
  files.set('data/bulk-issue-jobs.json', encode(bulkIssueJobs));
  files.set('data/analytics-summary.json', encode(analyticsSummary));
  files.set(
    'data/audit-log.ndjson',
    ndjson([
      {
        timestamp: '2025-02-03T17:30:00.000Z',
        action: 'badge.issue',
        actor: 'admin',
        badgeId: alpha1.id,
        awardeeName: alpha1.awardeeName
      },
      {
        timestamp: '2025-01-20T10:00:00.000Z',
        action: 'badge.delete',
        actor: 'admin',
        badgeId: deletedFlat.id
      }
    ])
  );
  files.set(
    'data/analytics-events.ndjson',
    ndjson([
      {
        type: 'badge_issued',
        timestamp: '2025-02-03T17:30:00.000Z',
        badgeId: alpha1.id,
        awardeeEmail: alpha1.awardeeEmail,
        source: 'admin',
        context: 'issuance'
      },
      { type: 'badge_viewed', timestamp: '2025-02-04T08:00:00.000Z', badgeId: alpha1.id }
    ])
  );
  files.set(
    'data/email-log.ndjson',
    ndjson([
      {
        timestamp: '2025-02-03T17:31:00.000Z',
        type: 'badge_awarded',
        badgeId: alpha1.id,
        to: alpha1.awardeeEmail,
        status: 'sent',
        provider: 'brevo',
        messageId: 'zz-msg-1'
      },
      {
        timestamp: '2025-03-04T16:01:00.000Z',
        type: 'badge_awarded',
        badgeId: alpha2.id,
        to: alpha2.awardeeEmail,
        status: 'failed',
        error: `401 api-key ${SYNTHETIC_FAKE_BREVO_KEY} rejected`
      }
    ])
  );
  files.set(
    'data/app-error-log.ndjson',
    ndjson([
      {
        timestamp: '2025-04-01T00:00:00.000Z',
        level: 'error',
        message: 'Synthetic GitHub sync timeout'
      },
      '{this line is not json'
    ])
  );
  files.set(
    'data/badge-links.csv',
    Buffer.from(
      `id,awardeeName,publicUrl\n${alpha1.id},${alpha1.awardeeName},${alpha1.publicUrl}\n`
    )
  );
  files.set(
    'data/backups/manifest.json',
    encode({
      backups: [
        { id: 'zz-backup-20250301', createdAt: '2025-03-01T00:00:00.000Z', reason: 'scheduled' }
      ]
    })
  );
  files.set(
    'data/backups/zz-backup-20250301/metadata.json',
    encode({ id: 'zz-backup-20250301', createdAt: '2025-03-01T00:00:00.000Z', badgeCount: 1 })
  );
  files.set(
    'data/backups/zz-backup-20250301/app-state.json',
    encode({ badges: [historical], deletedBadges: [], templates: SYNTHETIC_TEMPLATES.slice(0, 1) })
  );
  files.set(
    'data/backups/zz-backup-20250301/badge-links.csv',
    Buffer.from(`id,awardeeName\n${historical.id},${historical.awardeeName}\n`)
  );

  files.set('docs/assets/uploads/badge-icons/zz-icon-a.png', PNG_A);
  files.set('docs/assets/uploads/badge-icons/zz-icon-a-copy.png', PNG_A);
  files.set('docs/assets/uploads/badge-icons/zz-unsafe.svg', SVG_UNSAFE);
  files.set('docs/assets/uploads/badge-icons/zz-corrupt.png', NOT_A_PNG);
  files.set('docs/assets/uploads/certificate-backgrounds/zz-background.png', PNG_BG);
  files.set('docs/assets/badges/zz-synthetic-network.svg', SVG_SAFE);

  // Portable artifacts as V1 publishBadgeArtifacts would have written them.
  for (const record of [alpha1, unicode]) {
    const dir = `docs/badges/${record.slug}`;
    files.set(`${dir}/details.json`, encode(toPublicBadge(record)));
    files.set(`${dir}/open-badge.json`, encode(badgeToOpenBadge(record, site)));
    files.set(`${dir}/credential.json`, encode(badgeToVcJson(record, site)));
  }

  files.set(
    'notes/zz-unrecognized.txt',
    Buffer.from('An unrecognized file the owner must review.\n')
  );

  return {
    namespace: ns,
    files,
    expected: {
      importableActive: [
        alpha1,
        alpha2,
        alphaVariant,
        sharedOther,
        historical,
        unicode,
        expiring,
        csvRestored,
        retired,
        untemplated,
        unknownSource,
        malformedEmail,
        unsafeArt,
        urlChanged
      ].map((r) => String(r.id)),
      importableDeleted: [deletedFlat.id, (deletedWrapped.badge as Rec).id].map(String),
      blockedSourceKeys: [
        `badges:14:${dupIdA.id}`,
        `badges:15:${dupIdB.id}`,
        `badges:16:${dupSlugA.id}`,
        `badges:17:${dupSlugB.id}`,
        `badges:18:${badDate.id}`,
        `badges:19:${badStatus.id}`,
        `badges:20:${conflictingExpiry.id}`,
        'badges:21',
        'badges:22',
        `deleted:2:${deletedBadTimestamp.id}`
      ],
      sharedEmailConflict: [String(alpha1.id), String(sharedOther.id)]
    }
  };
}

export function writeSnapshotFiles(dir: string, files: Map<string, Buffer>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, bytes] of files) {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
  }
}

export function writeSyntheticSnapshot(dir: string, options: { namespace: string }) {
  const snapshot = buildSyntheticSnapshot(options.namespace);
  writeSnapshotFiles(dir, snapshot.files);
  return {
    namespace: snapshot.namespace,
    files: snapshot.files.size,
    importableCredentials:
      snapshot.expected.importableActive.length + snapshot.expected.importableDeleted.length,
    blockedRecords: snapshot.expected.blockedSourceKeys.length
  };
}
