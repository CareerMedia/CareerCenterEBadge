import { planAssets, resolveAssetReference } from './assets.js';
import {
  materializeArchives,
  redactForArchive,
  stripArchiveBytes,
  type MaterializedArchive,
  type Redaction
} from './archives.js';
import {
  deterministicUuid,
  hashCanonical,
  isPlainObject,
  sha256Hex,
  v1PrettyJson
} from './canonical.js';
import {
  DEFAULT_ORGANIZATION_TIMEZONE,
  LEGACY_EXPIRY_KEYS,
  NEVER_EXPIRES,
  typeLegacyExpiration,
  type CredentialExpiration
} from '../credentials/expiration.js';
import type { LoadedSource } from './source.js';
import {
  ENGINE_VERSION,
  type BlockedRecord,
  type JsonRecord,
  type MigrationIssue,
  type MigrationPlan,
  type PlannedArtifact,
  type PlannedCredential,
  type PlannedLayout,
  type PlannedRecipient,
  type PlannedSetting,
  type PlannedTemplate,
  type PlannedVersion,
  type SourceLabel
} from './types.js';
import {
  badgeToOpenBadge,
  badgeToVcJson,
  buildBadgeSlug,
  buildVerificationHash,
  certificateLayoutForTemplate,
  effectiveSiteConfig,
  getPublicBadgeUrl,
  normalizeCertificateConfig,
  toPublicBadge
} from './v1-port.js';

export const RECIPIENT_FIELDS = ['awardeeName', 'awardeeEmail'] as const;

/** Issue-time fields V1 copies from the template/site config into each credential. */
export const TEMPLATE_SNAPSHOT_FIELDS = [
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
  'verificationSections'
] as const;

const RECIPIENT_SET = new Set<string>(RECIPIENT_FIELDS);
const TEMPLATE_SET = new Set<string>(TEMPLATE_SNAPSHOT_FIELDS);

export const CREDENTIAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const TEMPLATE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/**
 * Timezone used to type V1 date-only expiration values. V1 never recorded a
 * timezone; Render runs UTC but the Career Center operates in Pacific time, and
 * the value is recorded per credential (`expiration_timezone`).
 */
export const MIGRATION_EXPIRATION_TIMEZONE = DEFAULT_ORGANIZATION_TIMEZONE;

const SOURCE_MAP: Record<string, 'admin' | 'public' | 'bulk'> = {
  admin: 'admin',
  'admin-bulk-issue': 'bulk',
  'public-generator': 'public'
};

export type PlanOptions = {
  sourceLabel: SourceLabel;
  syntheticNamespace: string | null;
};

export type PlanResult = {
  plan: MigrationPlan;
  archives: MaterializedArchive[];
};

type CandidateRecord = {
  collection: 'active' | 'deleted';
  index: number;
  record: JsonRecord;
  original: unknown;
  wrapper: JsonRecord | null;
  deletedAtRaw: unknown;
  errors: string[];
  expiration?: CredentialExpiration;
};

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function parseTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value.trim())) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function pick(record: JsonRecord, keys: Set<string>, include: boolean): JsonRecord {
  const output: JsonRecord = {};
  for (const [key, value] of Object.entries(record)) {
    if (keys.has(key) === include) output[key] = value;
  }
  return output;
}

function nameKey(name: string): string {
  return name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Builds the deterministic migration plan. Pure function of the snapshot and
 * options: the same snapshot always yields the same plan hash.
 */
export function buildMigrationPlan(source: LoadedSource, options: PlanOptions): PlanResult {
  const issues: MigrationIssue[] = [...source.issues];
  const blocked: BlockedRecord[] = [];
  const synthetic = options.sourceLabel === 'synthetic';
  const ns = options.syntheticNamespace;
  if (synthetic && !/^ZZ[A-Z0-9]{1,24}$/.test(ns ?? '')) {
    throw new Error('Synthetic runs require a ZZ-prefixed synthetic namespace.');
  }
  if (!synthetic && ns) throw new Error('Authorized snapshots cannot carry a synthetic namespace.');

  for (const warning of source.manifest.provenanceWarnings) {
    issues.push({
      code: warning,
      severity: options.sourceLabel === 'authorized_snapshot' ? 'blocking' : 'info',
      subject: 'snapshot-provenance.json'
    });
  }
  if (
    source.manifest.provenance.sourceKind &&
    source.manifest.provenance.sourceKind !== options.sourceLabel
  ) {
    issues.push({
      code: 'provenance_source_kind_mismatch',
      severity: 'blocking',
      subject: 'snapshot-provenance.json',
      detail: 'Declared snapshot kind does not match the requested source label.'
    });
  }
  if (synthetic && source.manifest.provenance.syntheticNamespace !== ns) {
    issues.push({
      code: 'provenance_synthetic_namespace_mismatch',
      severity: 'blocking',
      subject: 'snapshot-provenance.json'
    });
  }

  const unrecognized = source.manifest.entries.filter((entry) => entry.category === 'unrecognized');
  for (const entry of unrecognized) {
    issues.push({
      code: 'snapshot_file_unrecognized',
      severity: 'review',
      subject: entry.path,
      detail:
        'File is not part of the known V1 data layout; listed in the manifest but not migrated.'
    });
  }

  const siteConfig = effectiveSiteConfig(source.siteBlob);
  const publicSiteUrl = String(siteConfig.publicSiteUrl ?? '');
  const assetPrefix = synthetic ? 'zz-synthetic/legacy-v1' : 'legacy-v1';
  const archivePrefix = synthetic
    ? `zz-synthetic/${(ns ?? '').toLowerCase()}/legacy-v1-preservation`
    : 'legacy-v1-preservation';
  const untemplatedId = synthetic ? 'zz-synthetic-untemplated' : 'legacy-untemplated';
  const settingsPrefix = synthetic ? `zz_synthetic_${(ns ?? '').toLowerCase()}_` : '';

  // ------------------------------------------------------------------ assets
  const assetPlan = planAssets(source, assetPrefix);
  issues.push(...assetPlan.issues);
  const assetIdForReference = (
    reference: unknown,
    subject: string,
    field: string
  ): string | null => {
    const resolved = resolveAssetReference(reference, source, publicSiteUrl);
    if (resolved.kind === 'empty') return null;
    if (resolved.kind === 'snapshot') {
      const id = assetPlan.byPath.get(resolved.path);
      if (!id) {
        issues.push({
          code: 'asset_reference_not_uploadable',
          severity: 'review',
          subject,
          detail: `${field} references an asset that failed validation (${resolved.path}).`
        });
      }
      return id ?? null;
    }
    if (resolved.kind === 'external') {
      issues.push({
        code: 'asset_reference_external',
        severity: 'info',
        subject,
        detail: `${field} references an external URL; preserved as text, not copied.`
      });
      return null;
    }
    if (resolved.kind === 'inline') {
      issues.push({
        code: 'asset_reference_inline_data',
        severity: 'review',
        subject,
        detail: `${field} is an inline data: URL; preserved as text.`
      });
      return null;
    }
    issues.push({
      code: 'asset_missing',
      severity: 'review',
      subject,
      detail: `${field} references ${resolved.path}, which is not in the snapshot.`
    });
    return null;
  };

  // ----------------------------------------------------------------- layouts
  const layouts = new Map<string, PlannedLayout>();
  const layoutFor = (config: JsonRecord, subject: string): string => {
    const configHash = hashCanonical(config);
    const existing = layouts.get(configHash);
    if (existing) return existing.id;
    const layout: PlannedLayout = {
      id: deterministicUuid('ebadges-legacy-layout', configHash),
      name: `Legacy V1 certificate layout ${configHash.slice(0, 12)}`,
      config,
      configHash,
      backgroundAssetId: assetIdForReference(config.backgroundImage, subject, 'backgroundImage')
    };
    layouts.set(configHash, layout);
    return layout.id;
  };
  const globalCertificate = normalizeCertificateConfig(source.certificateTemplateRaw);
  const globalLayoutId = layoutFor(globalCertificate, 'certificate-template');

  // -------------------------------------------------------------- candidates
  const candidates: CandidateRecord[] = [];
  source.badges.forEach((entry, index) => {
    const errors: string[] = [];
    if (!isPlainObject(entry)) errors.push('credential_not_object');
    candidates.push({
      collection: 'active',
      index,
      record: isPlainObject(entry) ? entry : {},
      original: entry,
      wrapper: null,
      deletedAtRaw: undefined,
      errors
    });
  });
  source.deletedBadges.forEach((entry, index) => {
    const errors: string[] = [];
    let record: JsonRecord = {};
    let wrapper: JsonRecord | null = null;
    let deletedAtRaw: unknown;
    if (!isPlainObject(entry)) {
      errors.push('credential_not_object');
    } else if (isPlainObject(entry.badge)) {
      record = entry.badge;
      const { badge: _badge, deletedAt, ...rest } = entry;
      void _badge;
      wrapper = rest;
      deletedAtRaw = deletedAt;
    } else {
      const { deletedAt, ...rest } = entry;
      record = rest;
      deletedAtRaw = deletedAt;
    }
    candidates.push({
      collection: 'deleted',
      index,
      record,
      original: entry,
      wrapper,
      deletedAtRaw,
      errors
    });
  });

  const idCounts = new Map<string, number>();
  const slugCounts = new Map<string, number>();
  for (const c of candidates) {
    if (typeof c.record.id === 'string')
      idCounts.set(c.record.id, (idCounts.get(c.record.id) ?? 0) + 1);
    if (typeof c.record.slug === 'string') {
      slugCounts.set(c.record.slug, (slugCounts.get(c.record.slug) ?? 0) + 1);
    }
  }

  const subjectOf = (c: CandidateRecord): string =>
    typeof c.record.id === 'string' && CREDENTIAL_ID_PATTERN.test(c.record.id)
      ? `credential:${c.record.id}`
      : `${c.collection === 'active' ? 'badges' : 'deletedBadges'}[${c.index}]`;
  /** Unique per source position, so duplicate ids still get distinct tracking keys. */
  const blockedKeyOf = (c: CandidateRecord): string => {
    const base = `${c.collection === 'active' ? 'badges' : 'deleted'}:${c.index}`;
    return typeof c.record.id === 'string' && CREDENTIAL_ID_PATTERN.test(c.record.id)
      ? `${base}:${c.record.id}`
      : base;
  };

  for (const c of candidates) {
    if (c.errors.length) continue;
    const r = c.record;
    const subject = subjectOf(c);
    if (Object.keys(r).some((key) => key.startsWith('_v1')))
      c.errors.push('credential_reserved_key');
    if (typeof r.id !== 'string' || !CREDENTIAL_ID_PATTERN.test(r.id))
      c.errors.push('credential_id_unsupported');
    else if ((idCounts.get(r.id) ?? 0) > 1) c.errors.push('credential_id_duplicate');
    if (typeof r.slug !== 'string' || !SLUG_PATTERN.test(r.slug))
      c.errors.push('credential_slug_invalid');
    else if ((slugCounts.get(r.slug) ?? 0) > 1) c.errors.push('credential_slug_duplicate');
    if (typeof r.awardeeName !== 'string' || !r.awardeeName.trim())
      c.errors.push('recipient_name_missing');
    if (r.awardeeEmail != null && typeof r.awardeeEmail !== 'string')
      c.errors.push('recipient_email_not_text');
    if (!isValidIsoDate(r.issueDateISO)) c.errors.push('issue_date_invalid');
    const status = r.status;
    if (status !== 'valid' && status !== 'revoked' && status !== 'invalid') {
      c.errors.push(status == null ? 'status_missing' : 'status_unsupported');
    }
    const expiration = typeLegacyExpiration(
      r,
      isValidIsoDate(r.issueDateISO) ? r.issueDateISO : '0001-01-01',
      MIGRATION_EXPIRATION_TIMEZONE
    );
    if (!expiration.ok) c.errors.push(expiration.code);
    else c.expiration = expiration.expiration;
    const templateId = typeof r.badgeTemplateId === 'string' ? r.badgeTemplateId.trim() : '';
    if (r.badgeTemplateId != null && typeof r.badgeTemplateId !== 'string') {
      c.errors.push('credential_template_id_unsupported');
    } else if (templateId && !TEMPLATE_ID_PATTERN.test(templateId)) {
      c.errors.push('credential_template_id_unsupported');
    } else if (templateId === untemplatedId) {
      c.errors.push('credential_template_id_reserved');
    }
    if (c.collection === 'deleted' && !parseTimestamp(c.deletedAtRaw))
      c.errors.push('deleted_at_invalid');
    if (r.certificateTemplateApplied != null && !isPlainObject(r.certificateTemplateApplied)) {
      c.errors.push('certificate_layout_not_object');
    }

    if (!c.errors.length) {
      if (c.expiration && c.expiration.kind !== 'none') {
        issues.push({
          code: 'expiring_credential_typed',
          severity: 'review',
          subject,
          detail:
            c.expiration.kind === 'date'
              ? `Credential expires: date-only value typed as expiration_kind=date, valid through the end of that day in ${MIGRATION_EXPIRATION_TIMEZONE}. The original value is preserved verbatim in legacy_record.`
              : 'Credential expires: zoned timestamp typed as expiration_kind=timestamp (exclusive instant). The original value is preserved verbatim in legacy_record.'
        });
      }
      if (r.neverExpires === undefined && !LEGACY_EXPIRY_KEYS.some((key) => key in r)) {
        issues.push({
          code: 'never_expires_absent',
          severity: 'info',
          subject,
          detail: 'neverExpires absent; V1 has no expiration concept, so never_expires=true.'
        });
      }
      if (
        typeof r.awardeeEmail === 'string' &&
        r.awardeeEmail.trim() &&
        !EMAIL_SHAPE.test(r.awardeeEmail.trim())
      ) {
        issues.push({ code: 'recipient_email_malformed', severity: 'review', subject });
      }
      if (
        r.awardeeEmail == null ||
        (typeof r.awardeeEmail === 'string' && !r.awardeeEmail.trim())
      ) {
        issues.push({ code: 'recipient_email_missing', severity: 'review', subject });
      }
      if (typeof r.verificationHash !== 'string' || !/^[a-f0-9]{64}$/.test(r.verificationHash)) {
        issues.push({
          code: 'verification_hash_missing',
          severity: 'review',
          subject,
          detail:
            'No stored verification hash; none is generated (V1 artifacts compute it on render).'
        });
      } else if (r.verificationHash !== buildVerificationHash(r)) {
        issues.push({
          code: 'verification_hash_not_recomputable',
          severity: 'info',
          subject,
          detail:
            'Stored hash differs from a recomputation over current fields (expected after V1 publicSiteUrl changes); stored value preserved.'
        });
      }
      if (r.slug !== buildBadgeSlug(r)) {
        issues.push({ code: 'slug_not_rederivable', severity: 'info', subject });
      }
      if (
        typeof r.publicUrl === 'string' &&
        r.publicUrl !== getPublicBadgeUrl(siteConfig, String(r.slug))
      ) {
        issues.push({
          code: 'public_url_differs_from_current_config',
          severity: 'info',
          subject,
          detail:
            'Stored publicUrl differs from the URL V1 would build with the current publicSiteUrl; stored value preserved.'
        });
      }
      if (!parseTimestamp(r.createdAt)) {
        issues.push({
          code: 'created_at_missing',
          severity: 'review',
          subject,
          detail:
            'createdAt missing/invalid; issued_at set to issue date 00:00 UTC (original preserved in legacy_record).'
        });
      }
      const sourceValue = r.source;
      if (sourceValue != null && (typeof sourceValue !== 'string' || !SOURCE_MAP[sourceValue])) {
        issues.push({
          code: 'issuance_source_unmapped',
          severity: 'review',
          subject,
          detail:
            'Unrecognized V1 source value; issuance_source left null and the original preserved.'
        });
      }
    }
  }
  for (const c of candidates) {
    if (!c.errors.length) continue;
    blocked.push({ kind: 'credential', sourceKey: blockedKeyOf(c), codes: [...c.errors] });
    for (const code of c.errors) issues.push({ code, severity: 'blocking', subject: subjectOf(c) });
  }
  const accepted = candidates.filter((c) => !c.errors.length);

  // --------------------------------------------------------------- templates
  const catalog = new Map<string, JsonRecord>();
  const blockedTemplates = new Set<string>();
  const catalogIdCounts = new Map<string, number>();
  for (const template of source.templates) {
    const id = typeof template.id === 'string' ? template.id : '';
    catalogIdCounts.set(id, (catalogIdCounts.get(id) ?? 0) + 1);
  }
  source.templates.forEach((template, index) => {
    const id = typeof template.id === 'string' ? template.id : '';
    const codes: string[] = [];
    if (!TEMPLATE_ID_PATTERN.test(id)) codes.push('template_id_unsupported');
    else if ((catalogIdCounts.get(id) ?? 0) > 1) codes.push('template_id_duplicate');
    if (id === untemplatedId) codes.push('template_id_reserved');
    if (typeof template.title !== 'string' || !template.title.trim())
      codes.push('template_title_missing');
    const subject = TEMPLATE_ID_PATTERN.test(id) ? `template:${id}` : `templates[${index}]`;
    if (codes.length) {
      blockedTemplates.add(id);
      const sourceKey = TEMPLATE_ID_PATTERN.test(id)
        ? `templates:${index}:${id}`
        : `templates:${index}`;
      blocked.push({ kind: 'template', sourceKey, codes });
      for (const code of codes) issues.push({ code, severity: 'blocking', subject });
      return;
    }
    catalog.set(id, template);
  });

  const credentialTemplateId = (c: CandidateRecord): string => {
    const id = typeof c.record.badgeTemplateId === 'string' ? c.record.badgeTemplateId.trim() : '';
    return id || untemplatedId;
  };

  // Credentials whose template is blocked cannot be linked; block them too.
  for (const c of accepted) {
    const tid = credentialTemplateId(c);
    if (blockedTemplates.has(tid)) {
      c.errors.push('credential_template_blocked');
      blocked.push({
        kind: 'credential',
        sourceKey: blockedKeyOf(c),
        codes: ['credential_template_blocked']
      });
      issues.push({
        code: 'credential_template_blocked',
        severity: 'blocking',
        subject: subjectOf(c)
      });
    }
  }
  const importable = accepted.filter((c) => !c.errors.length);

  const issuedAtOf = (c: CandidateRecord): string =>
    parseTimestamp(c.record.createdAt) ?? `${String(c.record.issueDateISO)}T00:00:00.000Z`;

  const latestIssued = importable.reduce<string | null>((max, c) => {
    const at = issuedAtOf(c);
    return !max || at > max ? at : max;
  }, null);
  const capturedAt = parseTimestamp(source.manifest.provenance.capturedAt);
  const catalogPublishedAt = capturedAt ?? latestIssued ?? '1970-01-01T00:00:00.000Z';
  if (!capturedAt) {
    issues.push({
      code: 'catalog_published_at_derived',
      severity: 'info',
      subject: 'snapshot-provenance.json',
      detail:
        'capturedAt unavailable; current catalog versions use the latest issuance timestamp as published_at.'
    });
  }

  type Group = {
    templateId: string;
    projection: JsonRecord;
    contentHash: string;
    members: CandidateRecord[];
  };
  const groups = new Map<string, Group>();
  for (const c of importable) {
    const templateId = credentialTemplateId(c);
    const projection = pick(c.record, TEMPLATE_SET, true);
    const contentHash = hashCanonical({ templateId, projection });
    const key = `${templateId}|${contentHash}`;
    const group = groups.get(key) ?? { templateId, projection, contentHash, members: [] };
    group.members.push(c);
    groups.set(key, group);
  }

  const templateIds = new Set<string>([
    ...catalog.keys(),
    ...[...groups.values()].map((g) => g.templateId)
  ]);
  const templates: PlannedTemplate[] = [];
  const versionIdForCredential = new Map<CandidateRecord, string>();

  for (const templateId of [...templateIds].sort(compareStrings)) {
    const definition = catalog.get(templateId);
    const templateGroups = [...groups.values()].filter((g) => g.templateId === templateId);
    const reconstructed = templateGroups
      .map((group) => {
        const issuedTimes = group.members.map(issuedAtOf).sort(compareStrings);
        return { group, publishedAt: issuedTimes[0] ?? catalogPublishedAt };
      })
      .sort(
        (a, b) =>
          compareStrings(a.publishedAt, b.publishedAt) ||
          compareStrings(a.group.contentHash, b.group.contentHash)
      );

    const versions: PlannedVersion[] = reconstructed.map(({ group, publishedAt }, index) => {
      const subject = `template:${templateId}`;
      const layoutConfig = group.projection.certificateTemplateApplied;
      const version: PlannedVersion = {
        id: deterministicUuid(
          'ebadges-legacy-version',
          `${templateId}|issued|${group.contentHash}`
        ),
        templateId,
        contentHash: group.contentHash,
        order: index + 1,
        snapshot: {
          schema: 'legacy-v1-template-version/1',
          provenance: 'reconstructed_from_issued_credentials',
          exact: false,
          exactnessNote:
            'Issue-time fields are exact copies from issued V1 credentials. Template-only authoring fields (catalog title, widget layout, email template association, override settings) were not recorded by V1 at issuance and are not reconstructed.',
          contentHash: group.contentHash,
          issuedFields: group.projection
        },
        artworkAssetId: assetIdForReference(group.projection.badgeImage, subject, 'badgeImage'),
        certificateLayoutId: isPlainObject(layoutConfig) ? layoutFor(layoutConfig, subject) : null,
        publishedAt
      };
      for (const member of group.members) versionIdForCredential.set(member, version.id);
      return version;
    });

    let currentVersionId: string | null = null;
    if (definition) {
      const subject = `template:${templateId}`;
      const layoutConfig = certificateLayoutForTemplate(definition, globalCertificate);
      const contentHash = hashCanonical({ templateId, definition });
      const catalogVersion: PlannedVersion = {
        id: deterministicUuid('ebadges-legacy-version', `${templateId}|catalog|${contentHash}`),
        templateId,
        contentHash,
        order: versions.length + 1,
        snapshot: {
          schema: 'legacy-v1-template-version/1',
          provenance: 'catalog_definition',
          exact: true,
          exactnessNote:
            'Exact V1 catalog definition at snapshot time, as normalized by V1 (normalizeBadgeTemplate). Raw stored form is preserved in the configuration archive.',
          contentHash,
          definition,
          effectiveCertificateLayout: layoutConfig
        },
        artworkAssetId: assetIdForReference(definition.badgeImage, subject, 'badgeImage'),
        certificateLayoutId: layoutFor(layoutConfig, subject),
        publishedAt: catalogPublishedAt
      };
      versions.push(catalogVersion);
      currentVersionId = catalogVersion.id;
    }

    const firstMember = templateGroups
      .flatMap((g) => g.members)
      .sort(
        (a, b) =>
          compareStrings(issuedAtOf(a), issuedAtOf(b)) ||
          compareStrings(String(a.record.id), String(b.record.id))
      )[0];
    const origin: PlannedTemplate['origin'] = definition
      ? 'catalog'
      : templateId === untemplatedId
        ? 'untemplated'
        : 'retired_reference';
    const title = definition
      ? String(definition.title).trim()
      : origin === 'untemplated'
        ? 'Legacy credentials issued without a template'
        : String(firstMember?.record.badgeTitle ?? '').trim() || templateId;
    if (origin === 'retired_reference') {
      issues.push({
        code: 'template_retired_reference',
        severity: 'info',
        subject: `template:${templateId}`,
        detail:
          'Credentials reference a template no longer in the V1 catalog; recreated as archived with reconstructed versions.'
      });
    }
    templates.push({
      id: templateId,
      title,
      status: definition ? 'published' : 'archived',
      origin,
      currentVersionId,
      versions
    });
  }

  // -------------------------------------------------------------- recipients
  const recipientByKey = new Map<
    string,
    PlannedRecipient & { firstAt: string; nameKeys: Set<string> }
  >();
  const recipientIdForCredential = new Map<CandidateRecord, string>();
  const emailNames = new Map<string, Set<string>>();
  const ordered = [...importable].sort(
    (a, b) =>
      compareStrings(issuedAtOf(a), issuedAtOf(b)) ||
      compareStrings(String(a.record.id), String(b.record.id))
  );
  const nsSalt = synthetic ? `synthetic:${ns}` : 'authorized';
  for (const c of ordered) {
    const name = String(c.record.awardeeName);
    const emailRaw = typeof c.record.awardeeEmail === 'string' ? c.record.awardeeEmail : null;
    const emailTrimmed = emailRaw?.trim() ?? '';
    const emailNormalized =
      emailTrimmed && EMAIL_SHAPE.test(emailTrimmed) ? emailTrimmed.toLowerCase() : null;
    const key = emailNormalized
      ? `${nsSalt}|email|${emailNormalized}|name|${nameKey(name)}`
      : `${nsSalt}|credential|${String(c.record.id)}`;
    if (emailNormalized) {
      const names = emailNames.get(emailNormalized) ?? new Set<string>();
      names.add(nameKey(name));
      emailNames.set(emailNormalized, names);
    }
    let recipient = recipientByKey.get(key);
    if (!recipient) {
      const hash = sha256Hex(key);
      recipient = {
        id: deterministicUuid('ebadges-legacy-recipient', key),
        sourceKey: `rcp:${hash.slice(0, 32)}`,
        displayName: name.trim(),
        emailOriginal: emailRaw && emailRaw.trim() ? emailRaw : null,
        emailNormalized,
        firstAt: issuedAtOf(c),
        nameKeys: new Set()
      };
      recipientByKey.set(key, recipient);
    }
    recipient.nameKeys.add(name);
    recipientIdForCredential.set(c, recipient.id);
  }
  for (const [email, names] of emailNames) {
    if (names.size > 1) {
      issues.push({
        code: 'recipient_shared_email_distinct_names',
        severity: 'review',
        subject: `email:${sha256Hex(`${nsSalt}|${email}`).slice(0, 16)}`,
        detail: `${names.size} distinct names share one email; kept as separate recipients (no silent merge).`
      });
    }
  }
  for (const recipient of recipientByKey.values()) {
    if (recipient.nameKeys.size > 1) {
      issues.push({
        code: 'recipient_name_variants_merged',
        severity: 'info',
        subject: recipient.sourceKey,
        detail: `${recipient.nameKeys.size} case/whitespace variants of one name with the same email were linked to one recipient; each credential keeps its exact issue-time name.`
      });
    }
  }
  const recipients: PlannedRecipient[] = [...recipientByKey.values()]
    .map(({ firstAt: _f, nameKeys: _n, ...rest }) => {
      void _f;
      void _n;
      return rest;
    })
    .sort((a, b) => compareStrings(a.id, b.id));

  // ------------------------------------------------------------- credentials
  const credentials: PlannedCredential[] = importable
    .map((c) => {
      const r = c.record;
      const slug = String(r.slug);
      const templateSnapshot = pick(r, TEMPLATE_SET, true);
      const recipientSnapshot = pick(r, RECIPIENT_SET, true);
      const legacyRecord = pick(r, new Set([...TEMPLATE_SET, ...RECIPIENT_SET]), false);
      let deletedAt: string | null = null;
      if (c.collection === 'deleted') {
        deletedAt = parseTimestamp(c.deletedAtRaw);
        if (c.deletedAtRaw !== deletedAt) legacyRecord._v1DeletedAtRaw = c.deletedAtRaw;
        if (c.wrapper) legacyRecord._v1DeletedWrapper = c.wrapper;
      }
      const sourceValue = typeof r.source === 'string' ? (SOURCE_MAP[r.source] ?? null) : null;
      const artifacts: PlannedArtifact[] = [];
      if (c.collection === 'active') {
        const contents: Array<[PlannedArtifact['kind'], JsonRecord]> = [
          ['details_json', toPublicBadge(r)],
          ['open_badge_json', badgeToOpenBadge(r, siteConfig)],
          ['credential_json', badgeToVcJson(r, siteConfig)]
        ];
        for (const [kind, content] of contents) {
          const normalized = JSON.parse(JSON.stringify(content)) as JsonRecord;
          artifacts.push({
            kind,
            content: normalized,
            contentHash: sha256Hex(v1PrettyJson(content))
          });
        }
      }
      const credential: PlannedCredential = {
        id: String(r.id),
        slug,
        collection: c.collection,
        recipientId: recipientIdForCredential.get(c) as string,
        recipientSnapshot,
        templateId: credentialTemplateId(c),
        templateVersionId: versionIdForCredential.get(c) as string,
        templateSnapshot,
        status:
          c.collection === 'deleted'
            ? 'identifier_reserved'
            : (r.status as 'valid' | 'revoked' | 'invalid'),
        neverExpires: (c.expiration ?? NEVER_EXPIRES).kind === 'none',
        expiration: { ...(c.expiration ?? NEVER_EXPIRES) },
        issuanceSource: sourceValue,
        verificationHash:
          typeof r.verificationHash === 'string' && /^[a-f0-9]{64}$/.test(r.verificationHash)
            ? r.verificationHash
            : null,
        issueDate: String(r.issueDateISO),
        issuedAt: issuedAtOf(c),
        publicPath: `/badges/${slug}/`,
        deletedAt,
        legacyRecord,
        sourceHash: hashCanonical(c.original),
        artifacts
      };
      return credential;
    })
    .sort((a, b) => compareStrings(a.id, b.id));

  // ---------------------------------------------- exported artifact comparison
  const discrepantArtifactPaths: string[] = [];
  for (const credential of credentials) {
    for (const artifact of credential.artifacts) {
      const file =
        artifact.kind === 'details_json'
          ? 'details'
          : artifact.kind === 'open_badge_json'
            ? 'open-badge'
            : 'credential';
      const rel = `docs/badges/${credential.slug}/${file}.json`;
      const exported = source.entries.get(rel);
      if (!exported) continue;
      if (exported.sha256 !== artifact.contentHash) {
        discrepantArtifactPaths.push(rel);
        issues.push({
          code: 'artifact_export_mismatch',
          severity: 'review',
          subject: `credential:${credential.id}`,
          detail: `Exported ${file}.json differs from the deterministic V1 reconstruction; the original is preserved in the private exported_artifact_discrepancies archive.`
        });
      }
    }
  }

  // ---------------------------------------------------------------- settings
  const settings: PlannedSetting[] = [];
  const secretKey = /(password|secret|token|api[_-]?key|authorization|private|cookie)/i;
  const cleanedSite: JsonRecord = {};
  for (const [key, value] of Object.entries(siteConfig)) {
    if (secretKey.test(key)) {
      issues.push({ code: 'secret_excluded', severity: 'info', subject: `site-config:${key}` });
      continue;
    }
    cleanedSite[key] = value;
  }
  settings.push({ key: `${settingsPrefix}legacy_v1_site_config`, value: cleanedSite });
  const email = source.emailConfigRaw;
  const apiKeyStored =
    typeof email.emailBrevoApiKey === 'string' && email.emailBrevoApiKey.trim() !== '';
  if (apiKeyStored) {
    issues.push({
      code: 'secret_excluded',
      severity: 'info',
      subject: 'email-config:emailBrevoApiKey',
      detail:
        'V1 stored a Brevo credential in its data files; it is not migrated. V2 uses host environment variables.'
    });
  }
  settings.push({
    key: `${settingsPrefix}legacy_v1_email_settings`,
    value: {
      emailBrevoEnabled: email.emailBrevoEnabled ?? false,
      emailBrevoSenderEmail: email.emailBrevoSenderEmail ?? '',
      emailBrevoSenderName: email.emailBrevoSenderName ?? '',
      emailBrevoReplyTo: email.emailBrevoReplyTo ?? '',
      emailBrevoTransport: email.emailBrevoTransport ?? 'api',
      emailAwardDefaultTemplateId: email.emailAwardDefaultTemplateId ?? 'default',
      brevoCredentialStoredInV1: apiKeyStored,
      activation: 'deferred_to_phase_13'
    }
  });
  const rawSite = source.rawJson.get('data/site-config.json');
  const legacyFlat = isPlainObject(rawSite)
    ? {
        subject: rawSite.emailAwardSubjectTemplate ?? null,
        html: rawSite.emailAwardHtmlTemplate ?? null,
        text: rawSite.emailAwardTextTemplate ?? null
      }
    : null;
  settings.push({
    key: `${settingsPrefix}legacy_v1_email_award_templates`,
    value: {
      templates: Array.isArray(email.emailAwardTemplates) ? email.emailAwardTemplates : [],
      defaultTemplateId: email.emailAwardDefaultTemplateId ?? 'default',
      legacyFlatTemplate:
        legacyFlat && (legacyFlat.subject || legacyFlat.html || legacyFlat.text)
          ? legacyFlat
          : null,
      templateAssociations: [...catalog.values()].map((template) => ({
        templateId: template.id,
        emailAwardTemplateId: template.emailAwardTemplateId ?? ''
      })),
      activation: 'deferred_to_phase_13'
    }
  });
  settings.push({
    key: `${settingsPrefix}legacy_v1_certificate_default`,
    value: { layoutId: globalLayoutId, config: globalCertificate }
  });
  settings.push({
    key: `${settingsPrefix}legacy_v1_generator_widget_config`,
    value: {
      templates: [...catalog.values()].map((template) => ({
        templateId: template.id,
        widgetLayout: template.widgetLayout ?? 'stacked',
        generatorPath: `/generator/${encodeURIComponent(String(template.id))}/`,
        widgetPath: `/widget/${encodeURIComponent(String(template.id))}/`
      })),
      activation: 'deferred_to_phase_12'
    }
  });
  const settingRedactions: Redaction[] = [];
  for (const setting of settings) {
    setting.value = redactForArchive(setting.value, `setting:${setting.key}`, settingRedactions);
  }
  for (const redaction of settingRedactions) {
    issues.push({
      code: 'secret_excluded',
      severity: 'info',
      subject: `${redaction.file}:${redaction.keyPath}`.slice(0, 200),
      detail: 'Secret-like value nested in V1 configuration was redacted before storage.'
    });
  }
  settings.sort((a, b) => compareStrings(a.key, b.key));

  // ---------------------------------------------------------------- archives
  const archiveResult = materializeArchives(source, archivePrefix, discrepantArtifactPaths);
  issues.push(...archiveResult.issues);

  // Synthetic runs must stay inside their namespace so cleanup can never reach
  // non-synthetic rows.
  if (synthetic) {
    const outside = [
      ...credentials.filter((c) => !c.id.startsWith(ns ?? '\0')).map((c) => `credential:${c.id}`),
      ...templates.filter((t) => !t.id.startsWith('zz-synthetic')).map((t) => `template:${t.id}`),
      ...recipients
        .filter((r) => {
          const email = (r.emailNormalized ?? r.emailOriginal ?? '').trim().toLowerCase();
          return email.includes('@') && !email.endsWith('.invalid');
        })
        .map((r) => `recipient:${r.sourceKey}`)
    ];
    for (const subject of outside) {
      issues.push({
        code: 'synthetic_containment_violation',
        severity: 'blocking',
        subject,
        detail:
          'Synthetic runs require ZZ-namespaced credential ids, zz-synthetic template ids, and .invalid emails.'
      });
    }
  }

  const layoutList = [...layouts.values()].sort((a, b) => compareStrings(a.id, b.id));
  const counts = {
    sourceActiveCredentials: source.badges.length,
    sourceDeletedCredentials: source.deletedBadges.length,
    sourceCatalogTemplates: source.templates.length,
    plannedCredentials: credentials.length,
    plannedActiveCredentials: credentials.filter((c) => c.collection === 'active').length,
    plannedDeletedCredentials: credentials.filter((c) => c.collection === 'deleted').length,
    blockedCredentials: blocked.filter((b) => b.kind === 'credential').length,
    blockedTemplates: blocked.filter((b) => b.kind === 'template').length,
    plannedTemplates: templates.length,
    plannedTemplateVersions: templates.reduce((sum, t) => sum + t.versions.length, 0),
    plannedLayouts: layoutList.length,
    plannedRecipients: recipients.length,
    plannedAssets: assetPlan.assets.length,
    plannedAssetBytes: assetPlan.assets.reduce((sum, a) => sum + a.byteSize, 0),
    plannedArtifacts: credentials.reduce((sum, c) => sum + c.artifacts.length, 0),
    plannedSettings: settings.length,
    plannedArchiveObjects: archiveResult.archives.length,
    plannedArchiveBytes: archiveResult.archives.reduce((sum, a) => sum + a.byteSize, 0),
    blockingIssues: issues.filter((i) => i.severity === 'blocking').length,
    reviewIssues: issues.filter((i) => i.severity === 'review').length,
    infoIssues: issues.filter((i) => i.severity === 'info').length
  };

  const planWithoutHash: Omit<MigrationPlan, 'planHash'> = {
    planFormat: 1,
    engineVersion: ENGINE_VERSION,
    manifestHash: source.manifest.manifestHash,
    sourceLabel: options.sourceLabel,
    syntheticNamespace: ns,
    assets: assetPlan.assets,
    layouts: layoutList,
    templates,
    recipients,
    credentials,
    settings,
    archives: archiveResult.archives.map(stripArchiveBytes),
    blocked: blocked.sort((a, b) =>
      compareStrings(`${a.kind}:${a.sourceKey}`, `${b.kind}:${b.sourceKey}`)
    ),
    issues,
    counts
  };
  const plan: MigrationPlan = { ...planWithoutHash, planHash: hashCanonical(planWithoutHash) };
  return { plan, archives: archiveResult.archives };
}

/** Rebuilds the original V1 record from destination columns (reconciliation target). */
export function reconstructV1Record(row: {
  recipientSnapshot: JsonRecord;
  templateSnapshot: JsonRecord;
  legacyRecord: JsonRecord;
  deletedAt: string | null;
  collection: 'active' | 'deleted';
}): unknown {
  const { _v1DeletedAtRaw, _v1DeletedWrapper, ...legacy } = row.legacyRecord;
  const record = { ...legacy, ...row.recipientSnapshot, ...row.templateSnapshot };
  if (row.collection === 'active') return record;
  const deletedAt = _v1DeletedAtRaw !== undefined ? _v1DeletedAtRaw : row.deletedAt;
  if (isPlainObject(_v1DeletedWrapper)) {
    return { ..._v1DeletedWrapper, badge: record, deletedAt };
  }
  return { ...record, deletedAt };
}
