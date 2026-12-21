import { describe, expect, it } from 'vitest';
import {
  correctionRequestSchema,
  deleteRequestSchema,
  issueCredentialRequestSchema,
  registryQuerySchema,
  verificationQuerySchema
} from '../../../shared/src/credentials.js';
import {
  dateExpiration,
  dateExpirationInstant,
  expirationFromPolicy,
  isValidIsoDate,
  NEVER_EXPIRES,
  parseZonedTimestamp,
  startOfZonedDay,
  timestampExpiration,
  todayInTimeZone,
  typeLegacyExpiration,
  validateExpiration
} from '../src/modules/credentials/expiration.js';
import {
  buildCredentialSlug,
  credentialStem,
  formatCredentialId
} from '../src/modules/credentials/identifiers.js';
import {
  assembleRecord,
  buildIssueRecord,
  displayIssueDate,
  effectiveRecord,
  generateArtifacts,
  buildTemplateSnapshot,
  missingTemplateFields,
  type CredentialRecordSource
} from '../src/modules/credentials/records.js';
import { resolveCertificateLayout } from '../src/modules/credentials/issuance.js';
import {
  evaluateTemplate,
  NATIVE_VERSION_SCHEMA,
  type TemplateJoinRow
} from '../src/modules/credentials/templates.js';
import { correlationId, safeAuditMetadata, writeAudit } from '../src/modules/credentials/audit.js';
import { inReadTransaction, inTransaction, mapDbError } from '../src/modules/credentials/db.js';
import {
  boundedTotal,
  listCredentials,
  REGISTRY_TOTAL_CAP
} from '../src/modules/credentials/registry.js';
import { credentialSettingsSchema } from '../src/modules/credentials/settings.js';
import { computeValidity } from '../src/modules/credentials/validity.js';
import { toPublicVerification } from '../src/modules/credentials/verification.js';
import { buildVerificationHash } from '../src/modules/migration/v1-port.js';

const LA = 'America/Los_Angeles';

describe('expiration semantics', () => {
  it('rejects calendar-invalid dates instead of rolling them over', () => {
    expect(isValidIsoDate('2028-02-29')).toBe(true);
    expect(isValidIsoDate('2027-02-29')).toBe(false);
    expect(isValidIsoDate('2026-02-30')).toBe(false);
    expect(isValidIsoDate('2026-13-01')).toBe(false);
    expect(isValidIsoDate('2026-1-01')).toBe(false);
    expect(parseZonedTimestamp('2026-02-30T00:00:00Z')).toBeNull();
    expect(parseZonedTimestamp('2026-06-30T24:00:00Z')).toBeNull();
    expect(parseZonedTimestamp('2026-06-30T10:00:00')).toBeNull();
    expect(parseZonedTimestamp('2026-06-30T10:00:00-07:00')).toBe('2026-06-30T17:00:00.000Z');
  });

  it('expires date credentials at the start of the next local day across DST', () => {
    // PDT (UTC-7) and PST (UTC-8).
    expect(dateExpirationInstant('2027-06-30', LA)).toBe('2027-07-01T07:00:00.000Z');
    expect(dateExpirationInstant('2027-12-31', LA)).toBe('2028-01-01T08:00:00.000Z');
    // Day before spring-forward and fall-back transitions.
    expect(dateExpirationInstant('2027-03-13', LA)).toBe('2027-03-14T08:00:00.000Z');
    expect(dateExpirationInstant('2027-11-06', LA)).toBe('2027-11-07T07:00:00.000Z');
    expect(dateExpirationInstant('2027-06-30', 'UTC')).toBe('2027-07-01T00:00:00.000Z');
    expect(startOfZonedDay('2027-11-07', LA).toISOString()).toBe('2027-11-07T07:00:00.000Z');
  });

  it('computes the organization-local calendar date', () => {
    const lateUtc = new Date('2027-07-01T03:00:00Z');
    expect(todayInTimeZone(LA, lateUtc)).toBe('2027-06-30');
    expect(todayInTimeZone('UTC', lateUtc)).toBe('2027-07-01');
  });

  it('applies template policies with month-end clamping and leap years', () => {
    expect(expirationFromPolicy({ mode: 'never' }, '2026-01-31', LA)).toEqual(NEVER_EXPIRES);
    expect(
      expirationFromPolicy({ mode: 'relative', unit: 'months', amount: 1 }, '2026-01-31', LA)
        .expiresOn
    ).toBe('2026-02-28');
    expect(
      expirationFromPolicy({ mode: 'relative', unit: 'months', amount: 1 }, '2028-01-31', LA)
        .expiresOn
    ).toBe('2028-02-29');
    expect(
      expirationFromPolicy({ mode: 'relative', unit: 'years', amount: 1 }, '2028-02-29', LA)
        .expiresOn
    ).toBe('2029-02-28');
    expect(
      expirationFromPolicy({ mode: 'relative', unit: 'days', amount: 365 }, '2027-12-31', LA)
        .expiresOn
    ).toBe('2028-12-30');
    expect(
      expirationFromPolicy({ mode: 'relative', unit: 'months', amount: 14 }, '2026-11-15', LA)
        .expiresOn
    ).toBe('2028-01-15');
    expect(
      expirationFromPolicy({ mode: 'fixed_date', date: '2030-05-01' }, '2026-01-01', LA)
    ).toEqual(dateExpiration('2030-05-01', LA));
  });

  it('rejects expirations before issuance and bad timezones', () => {
    expect(validateExpiration(dateExpiration('2026-06-29', LA), '2026-06-30', LA)).toBe(
      'expiration_before_issue'
    );
    // Same-day date expiration is valid through the end of the issue day.
    expect(validateExpiration(dateExpiration('2026-06-30', LA), '2026-06-30', LA)).toBeNull();
    expect(
      validateExpiration(timestampExpiration('2026-06-30T07:00:00.000Z'), '2026-06-30', LA)
    ).toBe('expiration_before_issue');
    expect(
      validateExpiration(timestampExpiration('2026-06-30T07:00:01.000Z'), '2026-06-30', LA)
    ).toBeNull();
    expect(
      validateExpiration(
        { ...dateExpiration('2027-01-01', LA), timezone: 'Mars/Base' },
        '2026-01-01',
        LA
      )
    ).toBe('expiration_timezone_invalid');
    expect(
      validateExpiration(
        { kind: 'unresolved', expiresOn: null, expiresAt: null, timezone: null },
        '2026-01-01',
        LA
      )
    ).toBe('expiration_date_invalid');
  });

  it('types legacy V1 expiration values without inferring favorable answers', () => {
    const issue = '2025-09-01';
    expect(typeLegacyExpiration({ neverExpires: true }, issue, LA)).toEqual({
      ok: true,
      expiration: NEVER_EXPIRES,
      typed: false
    });
    expect(typeLegacyExpiration({}, issue, LA)).toMatchObject({ ok: true, typed: false });
    expect(
      typeLegacyExpiration({ neverExpires: false, expiresAt: '2027-06-30' }, issue, LA)
    ).toEqual({
      ok: true,
      expiration: dateExpiration('2027-06-30', LA),
      typed: true
    });
    expect(typeLegacyExpiration({ validUntil: '2027-06-30T12:00:00+00:00' }, issue, LA)).toEqual({
      ok: true,
      expiration: timestampExpiration('2027-06-30T12:00:00.000Z'),
      typed: true
    });
    const codes = [
      [{ neverExpires: 'no' }, 'expiration_value_unsupported'],
      [{ neverExpires: true, expiresAt: '2027-01-01' }, 'expiration_semantics_conflicting'],
      [{ expiresAt: '2027-01-01', validUntil: '2027-02-01' }, 'expiration_semantics_conflicting'],
      [{ expiresAt: '2027-02-30' }, 'expiration_date_invalid'],
      [{ expiresAt: 12345 }, 'expiration_date_invalid'],
      [{ expiresAt: '2027-01-01T10:00:00' }, 'expiration_timestamp_zone_missing'],
      [{ neverExpires: false }, 'expiration_date_missing'],
      [{ expiresAt: '' }, 'expiration_date_missing'],
      [{ expiresAt: '2025-08-01' }, 'expiration_before_issue']
    ] as const;
    for (const [record, code] of codes) {
      expect({ record, result: typeLegacyExpiration(record, issue, LA) }).toEqual({
        record,
        result: { ok: false, code }
      });
    }
    // Duplicate but equal values agree.
    expect(
      typeLegacyExpiration({ expiresAt: '2027-06-30', expirationDate: '2027-06-30' }, issue, LA)
    ).toMatchObject({ ok: true, typed: true });
  });
});

describe('validity', () => {
  const base = {
    status: 'valid',
    deletedAt: null,
    expirationKind: 'none' as const,
    expiresAt: null
  };
  const at = new Date('2027-07-01T06:59:59.999Z');

  it('follows the documented precedence', () => {
    expect(computeValidity(base, at)).toBe('valid');
    expect(
      computeValidity({ ...base, status: 'revoked', deletedAt: '2027-01-01T00:00:00Z' }, at)
    ).toBe('deleted');
    expect(computeValidity({ ...base, status: 'identifier_reserved' }, at)).toBe('deleted');
    expect(
      computeValidity(
        { ...base, status: 'revoked', expirationKind: 'date', expiresAt: '2000-01-01T00:00:00Z' },
        at
      )
    ).toBe('revoked');
    expect(computeValidity({ ...base, status: 'invalid' }, at)).toBe('invalid');
    expect(computeValidity({ ...base, status: 'mystery' }, at)).toBe('inconsistent');
    expect(computeValidity({ ...base, expirationKind: 'unresolved' }, at)).toBe('inconsistent');
    expect(computeValidity({ ...base, expirationKind: 'date' }, at)).toBe('inconsistent');
  });

  it('treats the expiration instant as exclusive', () => {
    const exp = { ...base, expirationKind: 'date' as const, expiresAt: '2027-07-01T07:00:00.000Z' };
    expect(computeValidity(exp, at)).toBe('valid');
    expect(computeValidity(exp, new Date('2027-07-01T07:00:00.000Z'))).toBe('expired');
  });
});

describe('identifiers', () => {
  it('matches the V1 id and slug formats', () => {
    expect(credentialStem('CCE', '2026-12-21')).toBe('CCE-20261221-');
    expect(credentialStem('', '2026-12-21')).toBe('CCE-20261221-');
    expect(credentialStem('csun cc', '2026-12-21')).toBe('CSUN-CC-20261221-');
    expect(formatCredentialId('CCE-20261221-', 7)).toBe('CCE-20261221-0007');
    expect(formatCredentialId('CCE-20261221-', 12345)).toBe('CCE-20261221-12345');
    expect(buildCredentialSlug('Ada Lovelace', 'Résumé Ready', 'CCE-20261221-0007')).toBe(
      'ada-lovelace-resume-ready-cce-20261221-0007'
    );
    expect(buildCredentialSlug('', '', 'CCE-20261221-0007')).toBe(
      'cce-20261221-0007-cce-20261221-0007'
    );
  });
});

const settings = credentialSettingsSchema.parse({
  credentialPrefix: 'ZZP5',
  publicSiteUrl: 'https://example.invalid/ebadges',
  organizationName: 'Synthetic Career Center',
  supportEmail: 'support@example.invalid',
  defaultCareerCenterUrl: 'https://example.invalid/career',
  footerNote: 'Synthetic footer.',
  timezone: LA
});

const templateSnapshot = {
  badgeTemplateId: 'zz-synthetic-p5-template',
  badgeTitle: 'Synthetic Badge',
  publicSummary: 'Summary',
  meaning: 'Meaning',
  criteria: 'Criteria',
  issuerName: 'Synthetic Career Center',
  issuerOrganization: 'Synthetic University',
  issuerWebsite: 'https://example.invalid/career',
  careerCenterUrl: 'https://example.invalid/career',
  badgeImage: 'assets/badges/synthetic.png',
  certificateBackground: 'assets/certificates/synthetic.png',
  skills: ['Synthesis'],
  verificationSections: { recipient: true }
};

function sampleSource(expiration = dateExpiration('2027-06-30', LA)): CredentialRecordSource {
  const recipientSnapshot = {
    awardeeName: 'Synthetic Person',
    awardeeEmail: 'person@example.invalid'
  };
  const issueRecord = buildIssueRecord({
    id: 'ZZP5-20261221-0001',
    slug: 'synthetic-person-synthetic-badge-zzp5-20261221-0001',
    issueDate: '2026-12-21',
    createdAt: '2026-12-21T18:00:00.000Z',
    evidenceUrl: '',
    evidenceText: '',
    expiration,
    settings,
    recipientSnapshot,
    templateSnapshot,
    certificateLayout: { id: '00000000-0000-4000-8000-000000000001', source: 'template_version' }
  });
  return {
    id: 'ZZP5-20261221-0001',
    status: 'valid',
    deletedAt: null,
    recipientSnapshot,
    templateSnapshot,
    issueRecord,
    legacyRecord: null,
    effectiveRecipientName: 'Synthetic Person',
    effectiveRecipientEmail: 'person@example.invalid',
    effectiveIssueDate: '2026-12-21',
    effectiveDetails: {},
    expiration,
    currentRevision: 0
  };
}

describe('V1-compatible records and portable artifacts', () => {
  it('builds V1-shaped records whose verificationHash matches the V1 algorithm', () => {
    const source = sampleSource();
    const record = effectiveRecord(source);
    expect(record.issueDate).toBe('December 21, 2026');
    expect(record.neverExpires).toBe(false);
    expect(record.expiresOn).toBe('2027-06-30');
    expect(record.expiresAt).toBe('2027-07-01T07:00:00.000Z');
    expect(record.publicUrl).toBe(
      'https://example.invalid/ebadges/badges/synthetic-person-synthetic-badge-zzp5-20261221-0001/'
    );
    expect(record).not.toHaveProperty('_v2');
    expect(record.verificationHash).toBe(buildVerificationHash(record));
    expect(Object.keys(record).slice(0, 3)).toEqual(['id', 'awardeeName', 'awardeeEmail']);
    expect(displayIssueDate('2024-02-29')).toBe('February 29, 2024');
  });

  it('generates deterministic artifacts without recipient email and with validUntil', () => {
    const source = sampleSource();
    const site = source.issueRecord!._v2 as { siteConfig: Record<string, unknown> };
    const first = generateArtifacts(effectiveRecord(source), site.siteConfig);
    const second = generateArtifacts(effectiveRecord(sampleSource()), site.siteConfig);
    expect(first.map((a) => a.contentHash)).toEqual(second.map((a) => a.contentHash));
    expect(first.map((a) => a.kind)).toEqual([
      'details_json',
      'open_badge_json',
      'credential_json'
    ]);
    for (const artifact of first) {
      expect(JSON.stringify(artifact.content)).not.toContain('person@example.invalid');
      expect(artifact.contentHash).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(first[1]!.content.validUntil).toBe('2027-07-01T07:00:00.000Z');
    expect(first[2]!.content.validUntil).toBe('2027-07-01T07:00:00.000Z');
    const never = generateArtifacts(
      effectiveRecord(sampleSource({ ...NEVER_EXPIRES })),
      site.siteConfig
    );
    expect(never[1]!.content).not.toHaveProperty('validUntil');
  });

  it('applies corrections to the effective record and re-digests it, keeping id and slug', () => {
    const source = sampleSource();
    const original = effectiveRecord(source);
    const corrected = effectiveRecord({
      ...source,
      currentRevision: 1,
      effectiveRecipientName: 'Synthetic Person Corrected',
      expiration: { ...NEVER_EXPIRES }
    });
    expect(corrected.id).toBe(original.id);
    expect(corrected.slug).toBe(original.slug);
    expect(corrected.awardeeName).toBe('Synthetic Person Corrected');
    expect(corrected.neverExpires).toBe(true);
    expect(corrected).not.toHaveProperty('expiresAt');
    expect(corrected.verificationHash).not.toBe(original.verificationHash);
    expect(corrected.verificationHash).toBe(buildVerificationHash(corrected));
  });

  it('reports missing template fields required by V1 issuance', () => {
    expect(missingTemplateFields(templateSnapshot)).toEqual([]);
    expect(missingTemplateFields({ ...templateSnapshot, badgeImage: ' ' })).toEqual(['badgeImage']);
    expect(
      Object.keys(
        assembleRecord({
          issueRecord: { _v2: {}, id: 'x' },
          recipientSnapshot: {},
          templateSnapshot: {}
        })
      )
    ).toEqual(['id']);
  });
});

describe('audit metadata', () => {
  it('drops personal and secret-bearing keys and free text', () => {
    expect(
      safeAuditMetadata({
        requestId: 'req-1',
        recipientEmail: 'person@example.invalid',
        recipientName: 'Synthetic Person',
        syntheticNamespace: 'ZZP5',
        syntheticRun: 'ZZP5',
        verificationHash: 'a'.repeat(64),
        changedFields: ['recipientName', 'expiration'],
        reason: 'Contains\nnewlines and <markup>',
        count: 2
      })
    ).toEqual({
      requestId: 'req-1',
      syntheticRun: 'ZZP5',
      changedFields: ['recipientName', 'expiration'],
      count: 2
    });
  });

  it('never silently drops correlation ids; unsafe values are normalized', () => {
    const longId = 'r'.repeat(300);
    const out = safeAuditMetadata({
      requestId: 'client supplied <id> person@example.invalid',
      credentialId: 'ZZP5-20261221-0001',
      templateVersionId: '00000000-0000-4000-8000-000000000001',
      conflictId: longId,
      certificateLayoutId: '00000000-0000-4000-8000-000000000002',
      recipientId: ''
    });
    expect(out).toEqual({
      requestId: 'client_supplied__id__person_example.invalid',
      credentialId: 'ZZP5-20261221-0001',
      templateVersionId: '00000000-0000-4000-8000-000000000001',
      conflictId: 'r'.repeat(128),
      certificateLayoutId: '00000000-0000-4000-8000-000000000002',
      recipientId: 'unavailable'
    });
    expect(JSON.stringify(out)).not.toContain('@');
    expect(correlationId(undefined)).toBe('unavailable');
  });

  it('refuses to write an audit row without a requestId', async () => {
    const q = { query: async () => ({ rows: [] }) };
    await expect(
      writeAudit(q as never, {
        actorStaffId: 's',
        action: 'credential.issue',
        entityType: 'credential',
        entityId: 'x',
        metadata: { requestId: ' ' }
      })
    ).rejects.toThrow(/requestId/);
  });
});

describe('public-safe verification representation', () => {
  const internalCredential = {
    id: 'ZZP5-20261221-0001',
    publicPath: '/badges/synthetic-person-synthetic-badge-zzp5-20261221-0001/',
    recipient: { id: 'r', name: 'Synthetic Person', email: 'person@example.invalid' },
    template: { id: 't', versionId: 'v', title: 'Synthetic Badge' },
    issuer: { name: 'Synthetic Career Center', organization: 'Synthetic University' },
    issueDate: '2026-12-21',
    issuedByStaffId: '9cd1060a-29b9-40b4-b205-5ec2fb288206',
    expiration: { ...dateExpiration('2027-06-30', LA), source: 'template_default' },
    evidence: { url: 'https://example.invalid/evidence', text: 'private evidence' }
  };

  it('collapses deleted to missing even when the credential was found', () => {
    const view = toPublicVerification({
      outcome: 'deleted',
      lookup: 'id',
      digestMatch: null,
      digest: null,
      currentStatus: 'identifier_reserved',
      currentValidity: 'deleted',
      checks: [],
      credential: internalCredential as never,
      evaluatedAt: '2026-12-21T00:00:00.000Z'
    });
    expect(view).toEqual({ outcome: 'missing', evaluatedAt: '2026-12-21T00:00:00.000Z' });
  });

  it('never exposes email, staff, or evidence data', () => {
    const view = toPublicVerification({
      outcome: 'valid',
      lookup: 'hash',
      digestMatch: 'current',
      digest: {
        matched: true,
        representation: 'current',
        isCurrentRepresentation: true,
        matchedRevision: 0,
        currentRevision: 0
      },
      currentStatus: 'valid',
      currentValidity: 'valid',
      checks: [{ name: 'x', pass: true }],
      credential: internalCredential as never,
      evaluatedAt: '2026-12-21T00:00:00.000Z'
    });
    expect(view.outcome).toBe('valid');
    expect(view).toMatchObject({
      currentValidity: 'valid',
      integrity: { digestMatch: 'current', isCurrentRepresentation: true }
    });
    const text = JSON.stringify(view);
    expect(text).not.toMatch(/person@example\.invalid|9cd1060a|private evidence|evidence\.invalid/);
    expect(text).toContain('not a cryptographic digital signature');
  });
});

describe('credential API contracts', () => {
  it('rejects mass assignment of server-controlled fields', () => {
    const ok = {
      templateId: 'zz-synthetic-p5-template',
      recipientName: 'Synthetic Person',
      recipientEmail: 'person@example.invalid'
    };
    expect(issueCredentialRequestSchema.parse(ok)).toMatchObject({
      recipient: { mode: 'auto' },
      expiration: { mode: 'template_default' }
    });
    for (const extra of [
      { id: 'CCE-20261221-0001' },
      { slug: 'x' },
      { status: 'revoked' },
      { issuedByStaffId: '9cd1060a-29b9-40b4-b205-5ec2fb288206' },
      { templateVersionId: 'v1' },
      { badgeTitle: 'Spoofed' },
      { verificationHash: 'a'.repeat(64) }
    ]) {
      expect(issueCredentialRequestSchema.safeParse({ ...ok, ...extra }).success).toBe(false);
    }
    expect(
      issueCredentialRequestSchema.safeParse({
        ...ok,
        expiration: { mode: 'timestamp', expiresAt: '2027-01-01T00:00:00' }
      }).success
    ).toBe(false);
    expect(
      correctionRequestSchema.safeParse({
        expectedVersion: 1,
        reason: 'Fix',
        changes: { status: 'valid' }
      }).success
    ).toBe(false);
    expect(
      correctionRequestSchema.safeParse({ expectedVersion: 1, reason: 'Fix', changes: {} }).success
    ).toBe(false);
    expect(deleteRequestSchema.safeParse({ expectedVersion: 1, reason: 'Duplicate' }).success).toBe(
      false
    );
  });

  it('validates registry and verification queries', () => {
    expect(registryQuerySchema.parse({ validity: 'valid,expired', limit: '50' })).toMatchObject({
      validity: ['valid', 'expired'],
      limit: 50,
      sort: 'issued_desc'
    });
    expect(registryQuerySchema.safeParse({ validity: 'bogus' }).success).toBe(false);
    expect(registryQuerySchema.safeParse({ limit: '1000' }).success).toBe(false);
    expect(registryQuerySchema.safeParse({ sort: 'id; drop table' }).success).toBe(false);
    expect(verificationQuerySchema.safeParse({}).success).toBe(false);
    expect(verificationQuerySchema.safeParse({ id: 'a', slug: 'b' }).success).toBe(false);
    expect(verificationQuerySchema.safeParse({ hash: 'a'.repeat(64) }).success).toBe(true);
  });

  it('validates credential settings strictly', () => {
    expect(() => credentialSettingsSchema.parse({ ...settings, timezone: 'Not/AZone' })).toThrow();
    expect(() =>
      credentialSettingsSchema.parse({ ...settings, publicSiteUrl: 'http://insecure.example' })
    ).toThrow();
    expect(() => credentialSettingsSchema.parse({ ...settings, extra: true })).toThrow();
    expect(credentialSettingsSchema.parse({ ...settings, publicSiteUrl: '' }).publicSiteUrl).toBe(
      ''
    );
  });
});

describe('historical digest representation', () => {
  it('reports a historical match as superseded, never valid, while exposing current validity', () => {
    const view = toPublicVerification({
      outcome: 'superseded',
      lookup: 'hash',
      digestMatch: 'original',
      digest: {
        matched: true,
        representation: 'original',
        isCurrentRepresentation: false,
        matchedRevision: 0,
        currentRevision: 2
      },
      currentStatus: 'valid',
      currentValidity: 'valid',
      checks: [],
      credential: {
        id: 'ZZP5-20261221-0001',
        publicPath: '/badges/x/',
        recipient: { id: 'r', name: 'Synthetic Person', email: 'person@example.invalid' },
        template: { id: 't', versionId: 'v', title: 'Synthetic Badge' },
        issuer: { name: 'Synthetic Career Center', organization: 'Synthetic University' },
        issueDate: '2026-12-21',
        expiration: { kind: 'none', expiresOn: null, expiresAt: null, timezone: null }
      } as never,
      evaluatedAt: '2026-12-21T00:00:00.000Z'
    });
    expect(view).toMatchObject({
      outcome: 'superseded',
      currentValidity: 'valid',
      integrity: { digestMatch: 'original', isCurrentRepresentation: false }
    });
  });
});

describe('certificate layout semantics (V1 global inheritance)', () => {
  const row = (overrides: Partial<TemplateJoinRow> = {}): TemplateJoinRow =>
    ({
      id: 'zz-synthetic-p5-template',
      title: 'Synthetic',
      status: 'published',
      version_id: '00000000-0000-4000-8000-0000000000a1',
      version_number: 1,
      is_published: true,
      snapshot: {
        schema: NATIVE_VERSION_SCHEMA,
        definition: { title: 'Synthetic', verificationSections: { certificate: false } },
        expirationPolicy: { mode: 'never' }
      },
      layout_id: null,
      layout_config: null,
      ...overrides
    }) as TemplateJoinRow;

  it('treats a version without its own layout as issuable via the organization default', () => {
    const result = evaluateTemplate(row());
    expect(result.issuable).toBe(true);
    if (result.issuable) {
      expect(result.template.layoutId).toBeNull();
      expect(result.template.layoutConfig).toBeNull();
    }
  });

  it('keeps the version layout when present (template-specific override)', () => {
    const result = evaluateTemplate(
      row({ layout_id: '00000000-0000-4000-8000-0000000000b1', layout_config: { a: 1 } })
    );
    expect(result.issuable && result.template.layoutId).toBe(
      '00000000-0000-4000-8000-0000000000b1'
    );
  });

  const fakeQ = (rows: unknown[]) =>
    ({ query: async () => ({ rows }) }) as unknown as Parameters<
      typeof resolveCertificateLayout
    >[0];

  it('resolves template, organization default, and fails closed without either', async () => {
    await expect(
      resolveCertificateLayout(
        fakeQ([]),
        { layoutId: 'L1', layoutConfig: { x: 1 } },
        { defaultCertificateLayoutId: 'L2' }
      )
    ).resolves.toEqual({ id: 'L1', source: 'template_version', config: { x: 1 } });
    await expect(
      resolveCertificateLayout(
        fakeQ([{ config: { y: 2 } }]),
        { layoutId: null, layoutConfig: null },
        { defaultCertificateLayoutId: 'L2' }
      )
    ).resolves.toEqual({ id: 'L2', source: 'organization_default', config: { y: 2 } });
    await expect(
      resolveCertificateLayout(
        fakeQ([]),
        { layoutId: null, layoutConfig: null },
        { defaultCertificateLayoutId: null }
      )
    ).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'certificate_layout_unavailable' }
    });
  });

  it('snapshots the resolved layout and the badge-only presentation toggle', () => {
    const snapshot = buildTemplateSnapshot(
      {
        templateId: 't',
        versionId: 'v',
        definition: {
          title: 'Synthetic',
          certificateBackground: 'assets/certificates/own.png',
          verificationSections: { certificate: false }
        }
      } as never,
      settings,
      { backgroundImage: 'assets/certificates/default.png', titleText: 'Default' }
    );
    expect(snapshot.verificationSections).toMatchObject({ certificate: false, recipient: true });
    expect(snapshot.certificateBackground).toBe('assets/certificates/own.png');
    expect(snapshot.certificateTemplateApplied).toMatchObject({
      backgroundImage: 'assets/certificates/own.png',
      titleText: 'Default'
    });
  });
});

describe('runtime transactions', () => {
  function fakePool(options: { failConnect?: Error; failRollback?: boolean } = {}) {
    const log: string[] = [];
    const releases: unknown[] = [];
    const client = {
      query: async (sql: string) => {
        log.push(sql);
        if (sql === 'rollback' && options.failRollback) throw new Error('socket closed');
        if (sql === 'select fail') throw Object.assign(new Error('x'), { code: '23514' });
        return { rows: [] };
      },
      release: (arg?: unknown) => releases.push(arg)
    };
    const pool = {
      connect: async () => {
        if (options.failConnect) throw options.failConnect;
        return client;
      }
    };
    return { pool: pool as never, log, releases };
  }

  it('bounds lock and statement time and releases the client on success', async () => {
    const { pool, log, releases } = fakePool();
    await expect(inTransaction(pool, async () => 'ok')).resolves.toBe('ok');
    expect(log).toEqual([
      'begin',
      "set local lock_timeout = '5s'",
      "set local statement_timeout = '20s'",
      'commit'
    ]);
    expect(releases).toEqual([undefined]);
    const read = fakePool();
    await inReadTransaction(read.pool, async () => null);
    expect(read.log).toEqual([
      'begin transaction read only',
      "set local statement_timeout = '15s'",
      'commit'
    ]);
    expect(read.releases).toEqual([undefined]);
  });

  it('rolls back and releases on failure, destroying a client whose rollback failed', async () => {
    const failed = fakePool();
    await expect(
      inTransaction(failed.pool, async (c) => c.query('select fail'))
    ).rejects.toMatchObject({ statusCode: 409, details: { reason: 'integrity_rule' } });
    expect(failed.log.at(-1)).toBe('rollback');
    expect(failed.releases).toEqual([undefined]);

    const broken = fakePool({ failRollback: true });
    await expect(inTransaction(broken.pool, async (c) => c.query('select fail'))).rejects.toThrow();
    expect(broken.releases).toEqual([true]);
  });

  it('maps pool exhaustion to a retryable 503 without leaking details', async () => {
    const { pool, releases } = fakePool({
      failConnect: new Error('timeout exceeded when trying to connect')
    });
    const error = await inTransaction(pool, async () => null).catch((e: unknown) => e);
    expect(error).toMatchObject({
      statusCode: 503,
      code: 'dependency_unavailable',
      details: { reason: 'database_unavailable', retryable: true }
    });
    expect(releases).toEqual([]);
  });

  it('distinguishes retryable contention from validation and integrity failures', () => {
    for (const code of ['40001', '40P01', '55P03', '57014']) {
      expect(mapDbError({ code })).toMatchObject({
        statusCode: 409,
        details: { reason: 'concurrent_update', retryable: true }
      });
    }
    for (const code of ['08006', '53300', '57P01', 'ECONNRESET']) {
      expect(mapDbError({ code })).toMatchObject({
        statusCode: 503,
        details: { retryable: true }
      });
    }
    for (const code of ['23514', '23503', '42501']) {
      const mapped = mapDbError({ code });
      expect(mapped).toMatchObject({ statusCode: 409, details: { reason: 'integrity_rule' } });
      expect((mapped.details as { retryable?: boolean }).retryable).toBeUndefined();
    }
    expect(mapDbError({ code: 'XX000', message: 'postgres://user:pw@host/db' })).toMatchObject({
      statusCode: 500,
      expose: false
    });
  });
});

describe('registry total cap', () => {
  it('reports totals above the cap as capped instead of an exact count', async () => {
    expect(REGISTRY_TOTAL_CAP).toBe(10_000);
    expect(boundedTotal(0)).toEqual({ count: 0, capped: false });
    expect(boundedTotal(10_000)).toEqual({ count: 10_000, capped: false });
    expect(boundedTotal(10_001)).toEqual({ count: 10_000, capped: true });
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const q = {
      query: async (sql: string, values: unknown[]) => {
        calls.push({ sql, values });
        return sql.includes('count(*)') ? { rows: [{ n: '10001' }] } : { rows: [] };
      }
    };
    const result = await listCredentials(q as never, {
      sort: 'issued_desc',
      limit: 25,
      includeTotal: true
    });
    expect(result.total).toEqual({ count: 10_000, capped: true });
    // The count query itself is bounded at cap + 1 rows.
    expect(calls[1]!.values.at(-1)).toBe(10_001);
    expect(calls[1]!.sql).toMatch(/limit \$\d+\) bounded/);
  });
});
