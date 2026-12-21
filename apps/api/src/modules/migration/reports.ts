import fs from 'node:fs';
import path from 'node:path';
import type { ApplyResult } from './apply.js';
import { COVERAGE_MATRIX } from './coverage.js';
import { MigrationError } from './errors.js';
import type { SourceManifest } from './snapshot.js';
import type { LoadedSource } from './source.js';
import { ENGINE_VERSION, type MigrationIssue, type MigrationPlan } from './types.js';
import type { ReconciliationReport } from './verify.js';
import { isSafeSlug, slugify } from './v1-port.js';

export type InventoryReport = ReturnType<typeof buildInventory>;

/** Counts and structure only — no record contents. */
export function buildInventory(manifest: SourceManifest, source: LoadedSource) {
  const backupIds = new Set(
    manifest.entries
      .map((e) => /^data\/backups\/([^/]+)\//.exec(e.path)?.[1])
      .filter((id): id is string => Boolean(id))
  );
  const keysSeen = new Map<string, number>();
  for (const record of source.badges) {
    if (record && typeof record === 'object') {
      for (const key of Object.keys(record)) keysSeen.set(key, (keysSeen.get(key) ?? 0) + 1);
    }
  }
  return {
    engineVersion: ENGINE_VERSION,
    manifestHash: manifest.manifestHash,
    provenance: manifest.provenance,
    provenanceWarnings: manifest.provenanceWarnings,
    files: manifest.totals,
    effectiveSources: {
      credentials: source.badgesOrigin,
      deletedCredentials: source.deletedOrigin,
      templates: source.templatesOrigin,
      certificateTemplate: source.certificateOrigin,
      siteConfig: source.siteOrigin
    },
    records: {
      activeCredentials: source.badges.length,
      deletedCredentials: source.deletedBadges.length,
      catalogTemplates: source.templates.length,
      bulkIssueJobs: source.bulkIssueJobs.length,
      auditLogLines: source.logs.get('data/audit-log.ndjson')?.records.length ?? 0,
      analyticsEvents: source.logs.get('data/analytics-events.ndjson')?.records.length ?? 0,
      emailLogEntries: source.logs.get('data/email-log.ndjson')?.records.length ?? 0,
      appErrorLogEntries: source.logs.get('data/app-error-log.ndjson')?.records.length ?? 0,
      backups: backupIds.size,
      uploadedAssets: manifest.entries.filter((e) => e.category === 'uploaded_asset').length,
      builtinAssets: manifest.entries.filter((e) => e.category === 'builtin_asset').length,
      exportedArtifacts: manifest.entries.filter((e) => e.category === 'generated_artifact').length,
      unrecognizedFiles: manifest.entries.filter((e) => e.category === 'unrecognized').length
    },
    credentialFieldVariations: Object.fromEntries(
      [...keysSeen.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
    ),
    sourceIssues: summarizeIssues(source.issues)
  };
}

export function summarizeIssues(issues: MigrationIssue[]) {
  const byCode = new Map<
    string,
    { code: string; severity: string; count: number; subjects: string[] }
  >();
  for (const issue of issues) {
    const key = `${issue.severity}|${issue.code}`;
    const entry = byCode.get(key) ?? {
      code: issue.code,
      severity: issue.severity,
      count: 0,
      subjects: []
    };
    entry.count += 1;
    if (entry.subjects.length < 25) entry.subjects.push(issue.subject);
    byCode.set(key, entry);
  }
  const order = { blocking: 0, review: 1, info: 2 } as Record<string, number>;
  return [...byCode.values()].sort(
    (a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9) || (a.code < b.code ? -1 : 1)
  );
}

export function buildPlanSummary(plan: MigrationPlan) {
  return {
    engineVersion: plan.engineVersion,
    planHash: plan.planHash,
    manifestHash: plan.manifestHash,
    sourceLabel: plan.sourceLabel,
    syntheticNamespace: plan.syntheticNamespace,
    counts: plan.counts,
    dispositions: {
      imported: {
        credentials: plan.credentials.length,
        recipients: plan.recipients.length,
        templates: plan.templates.length,
        templateVersions: plan.counts.plannedTemplateVersions,
        certificateLayouts: plan.layouts.length,
        assets: plan.assets.length,
        artifacts: plan.counts.plannedArtifacts,
        settings: plan.settings.length
      },
      preservedForLaterMigration: plan.archives.map((a) => ({
        category: a.category,
        objectPath: a.objectPath,
        byteSize: a.byteSize,
        sha256: a.contentHash
      })),
      derivedAndReproducible: [
        'docs/badges/*/index.html',
        'docs/data/*',
        'data/badge-links.csv',
        'registry/lookup/sitemap/generator/widget pages'
      ],
      excludedWithJustification: plan.issues
        .filter((i) => i.code === 'secret_excluded' || i.code === 'secrets_excluded')
        .map((i) => ({ subject: i.subject, reason: 'secret material is never migrated' })),
      blockedPendingOwnerReview: plan.blocked
    },
    templates: plan.templates.map((t) => ({
      id: t.id,
      status: t.status,
      origin: t.origin,
      versions: t.versions.map((v) => ({
        id: v.id,
        provenance: v.snapshot.provenance,
        exact: v.snapshot.exact,
        credentialCount: plan.credentials.filter((c) => c.templateVersionId === v.id).length
      }))
    })),
    issues: summarizeIssues(plan.issues)
  };
}

/**
 * Legacy URL manifest for Phase 12 route-parity tests. Slugs embed recipient
 * names (V1 `buildBadgeSlug`), so this file is classified PRIVATE and is never
 * part of default reports.
 */
export function buildLegacyUrlManifest(plan: MigrationPlan) {
  return {
    classification:
      'PRIVATE — contains slugs derived from recipient names. Keep local; do not commit or upload publicly.',
    planHash: plan.planHash,
    credentials: plan.credentials.map((c) => ({
      id: c.id,
      collection: c.collection,
      status: c.status,
      expectV1Served: c.collection === 'active' && isSafeSlug(c.slug),
      paths: {
        page: c.publicPath,
        details: `${c.publicPath}details.json`,
        openBadge: `${c.publicPath}open-badge.json`,
        credential: `${c.publicPath}credential.json`
      },
      storedPublicUrl:
        typeof c.legacyRecord.publicUrl === 'string' ? c.legacyRecord.publicUrl : null,
      artifactSha256: Object.fromEntries(c.artifacts.map((a) => [a.kind, a.contentHash]))
    })),
    templates: plan.templates
      .filter((t) => t.origin === 'catalog')
      .map((t) => ({
        id: t.id,
        generator: `/generator/${encodeURIComponent(t.id)}/`,
        widget: `/widget/${encodeURIComponent(t.id)}/`
      })),
    assets: plan.assets.map((a) => ({
      legacyPaths: a.legacyReferences.map((r) => `/${r}`),
      objectPath: a.objectPath
    })),
    staticRoutes: [
      '/',
      '/registry/',
      '/lookup/',
      '/generator/',
      '/widget/',
      '/generate',
      '/sitemap.xml',
      '/robots.txt',
      '/404.html'
    ]
  };
}

export function estimateFreeTier(plan: MigrationPlan) {
  const json = (value: unknown) => Buffer.byteLength(JSON.stringify(value ?? null), 'utf8');
  const credentialBytes = plan.credentials.reduce(
    (sum, c) =>
      sum + json(c.recipientSnapshot) + json(c.templateSnapshot) + json(c.legacyRecord) + 400,
    0
  );
  const artifactBytes = plan.credentials.reduce(
    (sum, c) => sum + c.artifacts.reduce((s, a) => s + json(a.content) + 150, 0),
    0
  );
  const versionBytes = plan.templates.reduce(
    (sum, t) => sum + t.versions.reduce((s, v) => s + json(v.snapshot) + 200, 0),
    0
  );
  const otherBytes =
    plan.recipients.length * 250 +
    plan.layouts.reduce((s, l) => s + json(l.config) + 150, 0) +
    plan.settings.reduce((s, x) => s + json(x.value), 0);
  const tableBytes = credentialBytes + artifactBytes + versionBytes + otherBytes;
  const perCredential = plan.credentials.length
    ? Math.round((credentialBytes + artifactBytes) / plan.credentials.length)
    : 0;
  const indexOverheadFactor = 1.6;
  const storageBytes = plan.counts.plannedAssetBytes! + plan.counts.plannedArchiveBytes!;
  return {
    method:
      'Estimated from serialized row payloads with a 1.6x index/tuple overhead factor; synthetic data only.',
    estimatedDatabaseBytes: Math.round(tableBytes * indexOverheadFactor),
    estimatedBytesPerCredentialIncludingArtifacts: Math.round(perCredential * indexOverheadFactor),
    objectStorageBytes: storageBytes,
    publicAssetBytes: plan.counts.plannedAssetBytes,
    privateArchiveBytes: plan.counts.plannedArchiveBytes,
    freeTierLimits: { databaseBytes: 500 * 1024 * 1024, storageBytes: 1024 * 1024 * 1024 },
    note: 'Production fit cannot be claimed until an authorized production inventory measures real sizes.'
  };
}

/** Machine-readable certification summary (spec §22). Ids, counts, and hashes only. */
export function buildCertificationSummary(input: {
  plan: MigrationPlan;
  apply?: ApplyResult;
  reconciliation?: ReconciliationReport;
  destination?: string;
}) {
  const { plan, apply, reconciliation } = input;
  const sum = (field: 'created' | 'already_present' | 'updated' | 'blocked' | 'failed') =>
    apply
      ? Object.entries(apply.outcomes)
          .filter(([kind]) => !kind.startsWith('blocked_'))
          .reduce((total, [, counts]) => total + counts[field], 0)
      : null;
  const blockedCodes = new Map<string, number>();
  for (const entry of plan.blocked) {
    for (const code of entry.codes) blockedCodes.set(code, (blockedCodes.get(code) ?? 0) + 1);
  }
  const category = (name: string) => reconciliation?.categories[name] ?? null;
  const artifacts = category('credential_artifacts');
  return {
    runIdentity: apply
      ? { runId: apply.runId, status: apply.status, attempt: apply.attempt }
      : null,
    sourceManifest: {
      manifestHash: plan.manifestHash,
      planHash: plan.planHash,
      sourceLabel: plan.sourceLabel,
      syntheticNamespace: plan.syntheticNamespace
    },
    destination: input.destination ?? null,
    sourceCounts: {
      activeCredentials: plan.counts.sourceActiveCredentials,
      deletedCredentials: plan.counts.sourceDeletedCredentials,
      catalogTemplates: plan.counts.sourceCatalogTemplates
    },
    plannedCounts: plan.counts,
    importedRecords: sum('created'),
    reusedRecords: sum('already_present'),
    updatedRecords: sum('updated'),
    deferredRecords: {
      preservationArchives: plan.archives.length,
      bytes: plan.counts.plannedArchiveBytes
    },
    invalidRecords: { total: plan.blocked.length, byCode: Object.fromEntries(blockedCodes) },
    conflicts: apply ? apply.conflicts.length : null,
    duplicates: plan.blocked.filter((b) => b.codes.some((c) => c.endsWith('_duplicate'))).length,
    missingAssets: plan.issues.filter((i) => i.code === 'asset_missing').length,
    assetHashVerification: {
      publicAssets: category('assets'),
      preservationArchives: category('preservation_archives')
    },
    credentialFieldMismatches: reconciliation?.credentialFieldMismatches ?? null,
    missingCredentials: reconciliation
      ? (category('credentials_active')?.missing ?? 0) +
        (category('credentials_deleted')?.missing ?? 0)
      : null,
    portableArtifactDiscrepancies: artifacts ? artifacts.missing + artifacts.mismatched : null,
    migrationFailures: sum('failed'),
    unintendedEmails: 0,
    overallResult: reconciliation?.status ?? null,
    liveUrlVerification:
      'NOT PERFORMED — public routes are delivered in Phase 12 (use the legacy URL manifest).'
  };
}

function table(rows: string[][]): string {
  if (!rows.length) return '';
  const [head, ...body] = rows;
  return [
    `| ${head!.join(' | ')} |`,
    `| ${head!.map(() => '---').join(' | ')} |`,
    ...body.map((r) => `| ${r.map((c) => String(c).replace(/\|/g, '\\|')).join(' | ')} |`)
  ].join('\n');
}

export function renderMarkdownReport(input: {
  title: string;
  inventory?: InventoryReport;
  plan: MigrationPlan;
  apply?: ApplyResult;
  reconciliation?: ReconciliationReport;
  destination?: string;
  timings?: Record<string, number>;
  peakRssBytes?: number;
}): string {
  const { plan } = input;
  const lines: string[] = [];
  lines.push(`# ${input.title}`, '');
  lines.push('Classification: internal. Contains no recipient names, emails, or slugs.', '');
  lines.push(
    table([
      ['Field', 'Value'],
      ['Engine', plan.engineVersion],
      ['Source label', plan.sourceLabel],
      ['Synthetic namespace', plan.syntheticNamespace ?? '—'],
      ['Manifest hash', plan.manifestHash],
      ['Plan hash', plan.planHash],
      ['Destination', input.destination ?? '— (offline)'],
      ['Run id', input.apply?.runId ?? '—'],
      ['Run status', input.apply?.status ?? '—'],
      ['Reconciliation', input.reconciliation?.status ?? '—'],
      ['Unintended emails sent', '0 (the engine has no email capability)']
    ]),
    ''
  );
  if (input.apply || input.reconciliation) {
    const s = buildCertificationSummary(input);
    const show = (value: unknown) => (value === null || value === undefined ? '—' : String(value));
    lines.push(
      '## Certification summary',
      '',
      table([
        ['Metric', 'Value'],
        ['Imported records', show(s.importedRecords)],
        ['Reused (already present) records', show(s.reusedRecords)],
        ['Updated records', show(s.updatedRecords)],
        ['Deferred (preserved) archives', show(s.deferredRecords.preservationArchives)],
        ['Invalid / blocked source records', show(s.invalidRecords.total)],
        ['Destination conflicts', show(s.conflicts)],
        ['Duplicates (blocked)', show(s.duplicates)],
        ['Missing asset references', show(s.missingAssets)],
        ['Missing credentials', show(s.missingCredentials)],
        ['Portable artifact discrepancies', show(s.portableArtifactDiscrepancies)],
        ['Migration failures', show(s.migrationFailures)],
        ['Unintended emails', '0'],
        ['Overall reconciliation', show(s.overallResult)],
        ['Live URL verification', s.liveUrlVerification]
      ]),
      ''
    );
    if (s.credentialFieldMismatches) {
      lines.push(
        '### Credential field mismatches',
        '',
        table([
          ['Field', 'Mismatches'],
          ...Object.entries(s.credentialFieldMismatches).map(([k, v]) => [k, String(v)])
        ]),
        ''
      );
    }
  }
  lines.push(
    '## Counts',
    '',
    table([['Metric', 'Count'], ...Object.entries(plan.counts).map(([k, v]) => [k, String(v)])]),
    ''
  );
  if (input.apply) {
    lines.push(
      '## Apply outcomes',
      '',
      table([
        ['Kind', 'created', 'already_present', 'updated', 'blocked', 'failed'],
        ...Object.entries(input.apply.outcomes).map(([k, v]) => [
          k,
          String(v.created),
          String(v.already_present),
          String(v.updated),
          String(v.blocked),
          String(v.failed)
        ])
      ]),
      ''
    );
    lines.push(
      `Bytes uploaded: ${input.apply.bytesUploaded}; objects uploaded: ${input.apply.objectsUploaded}; duration: ${input.apply.durationMs} ms.`,
      ''
    );
  }
  if (input.reconciliation) {
    const r = input.reconciliation;
    lines.push(
      '## Reconciliation',
      '',
      table([
        ['Category', 'planned', 'verified', 'missing', 'mismatched'],
        ...Object.entries(r.categories).map(([k, v]) => [
          k,
          String(v.planned),
          String(v.verified),
          String(v.missing),
          String(v.mismatched)
        ])
      ]),
      ''
    );
    lines.push(
      table([
        ['Check', 'Pass', 'Detail'],
        ...r.checks.map((c) => [c.name, c.pass ? 'yes' : 'NO', c.detail])
      ]),
      ''
    );
    if (r.discrepancies.length) {
      lines.push(
        '### Discrepancies',
        '',
        table([
          ['Category', 'Key', 'Code'],
          ...r.discrepancies.map((d) => [d.category, d.key, d.code])
        ]),
        ''
      );
    }
  }
  lines.push(
    '## Issues',
    '',
    table([
      ['Severity', 'Code', 'Count', 'Example subjects'],
      ...summarizeIssues(plan.issues).map((i) => [
        i.severity,
        i.code,
        String(i.count),
        i.subjects.slice(0, 5).join(', ')
      ])
    ]),
    ''
  );
  if (plan.blocked.length) {
    lines.push(
      '## Blocked pending owner review',
      '',
      table([
        ['Kind', 'Source key', 'Codes'],
        ...plan.blocked.map((b) => [b.kind, b.sourceKey, b.codes.join(', ')])
      ]),
      ''
    );
  }
  lines.push(
    '## Preserved for later migration (private-assets)',
    '',
    table([
      ['Category', 'Object', 'Bytes', 'SHA-256'],
      ...plan.archives.map((a) => [
        a.category,
        a.objectPath,
        String(a.byteSize),
        a.contentHash.slice(0, 16)
      ])
    ]),
    ''
  );
  const tier = estimateFreeTier(plan);
  lines.push(
    '## Resource usage',
    '',
    table([
      ['Metric', 'Value'],
      ...Object.entries(input.timings ?? {}).map(([k, v]) => [k, `${v} ms`]),
      [
        'Peak RSS',
        input.peakRssBytes ? `${Math.round(input.peakRssBytes / 1024 / 1024)} MiB` : '—'
      ],
      ['Estimated DB bytes', String(tier.estimatedDatabaseBytes)],
      [
        'Estimated bytes per credential',
        String(tier.estimatedBytesPerCredentialIncludingArtifacts)
      ],
      ['Object storage bytes', String(tier.objectStorageBytes)]
    ]),
    '',
    tier.note,
    ''
  );
  lines.push(
    'Record-level verification only. Live public URL compatibility is not certified in Phase 4.',
    ''
  );
  return `${lines.join('\n')}\n`;
}

export function renderCoverageMatrixMarkdown(): string {
  return table([
    [
      'Category',
      'V1 source',
      'Disposition',
      'V2 destination',
      'Status',
      'Responsible phase',
      'Outstanding requirement'
    ],
    ...COVERAGE_MATRIX.map((r) => [
      r.category,
      r.v1Source,
      r.disposition,
      r.destination,
      r.status,
      r.phase,
      r.outstanding
    ])
  ]);
}

/** Refuses to write report text that contains any planned recipient email or full name. */
export function assertNoRecipientData(text: string, plan: MigrationPlan): void {
  const haystack = text.toLowerCase();
  for (const recipient of plan.recipients) {
    const email = recipient.emailNormalized ?? recipient.emailOriginal?.toLowerCase();
    if (email && haystack.includes(email)) {
      throw new MigrationError(
        'report_contains_recipient_data',
        'Report output contains a recipient email; refusing to write.'
      );
    }
    const name = recipient.displayName.toLowerCase();
    if (name.length >= 6 && /\s/.test(name) && haystack.includes(name)) {
      throw new MigrationError(
        'report_contains_recipient_data',
        'Report output contains a recipient name; refusing to write.'
      );
    }
    const nameSlug = slugify(recipient.displayName);
    if (nameSlug.length >= 6 && nameSlug.includes('-') && haystack.includes(nameSlug)) {
      throw new MigrationError(
        'report_contains_recipient_data',
        'Report output contains a name-derived slug; refusing to write.'
      );
    }
  }
}

export function writeReportFile(
  outDir: string,
  name: string,
  content: string,
  plan?: MigrationPlan,
  sensitive = false
): string {
  if (!/^[A-Za-z0-9._-]+$/.test(name))
    throw new MigrationError('report_name_invalid', 'Invalid report file name.');
  if (plan && !sensitive) assertNoRecipientData(content, plan);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const file = path.join(outDir, name);
  fs.writeFileSync(file, content, { mode: 0o600 });
  return file;
}
