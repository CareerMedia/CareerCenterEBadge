import { deterministicUuid, isPlainObject, sha256Hex } from './canonical.js';
import { readText, type LoadedSource } from './source.js';
import type { MigrationIssue, PlannedArchive } from './types.js';

/** Stay under the 10 MiB private-assets bucket limit with headroom. */
export const ARCHIVE_PART_MAX_BYTES = 9 * 1024 * 1024;

const SECRET_KEY =
  /(password|passwd|secret|token|api[_-]?key|authorization|private[_-]?key|cookie|smtp[_-]?pass)/i;
const NON_SECRET_KEYS = new Set(['apiKeySource']);
const SECRET_VALUE =
  /(xkeysib-[A-Za-z0-9-]{10,}|xsmtpsib-[A-Za-z0-9-]{10,}|sb_secret_[A-Za-z0-9_-]+|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|postgres(?:ql)?:\/\/\S+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g;

export type Redaction = { file: string; keyPath: string; kind: 'secret_key' | 'secret_value' };

/**
 * Deep copy with secret-bearing keys/values replaced. Records where redaction
 * happened (paths only, never values) so reports can prove exclusion.
 */
export function redactForArchive(
  value: unknown,
  file: string,
  redactions: Redaction[],
  keyPath = '$'
): unknown {
  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      redactForArchive(entry, file, redactions, `${keyPath}[${index}]`)
    );
  }
  if (isPlainObject(value)) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const childPath = `${keyPath}.${key}`;
      if (!NON_SECRET_KEYS.has(key) && SECRET_KEY.test(key)) {
        const present = entry !== '' && entry != null && entry !== false;
        if (present) redactions.push({ file, keyPath: childPath, kind: 'secret_key' });
        output[key] = present ? '[REDACTED_SECRET]' : entry;
        continue;
      }
      output[key] = redactForArchive(entry, file, redactions, childPath);
    }
    return output;
  }
  if (typeof value === 'string') {
    SECRET_VALUE.lastIndex = 0;
    if (SECRET_VALUE.test(value)) {
      redactions.push({ file, keyPath, kind: 'secret_value' });
      SECRET_VALUE.lastIndex = 0;
      return value.replace(SECRET_VALUE, '[REDACTED_SECRET]');
    }
  }
  return value;
}

type ArchiveSourceFile = { path: string; sha256: string; size: number };

type ArchiveDraft = {
  category: string;
  sourceFiles: ArchiveSourceFile[];
  payload: unknown;
};

export type MaterializedArchive = PlannedArchive & { bytes: Buffer };

function sourceFile(source: LoadedSource, rel: string): ArchiveSourceFile[] {
  const entry = source.entries.get(rel);
  return entry ? [{ path: entry.path, sha256: entry.sha256, size: entry.size }] : [];
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'unnamed';
}

function buildDrafts(
  source: LoadedSource,
  redactions: Redaction[],
  discrepantArtifactPaths: readonly string[]
): ArchiveDraft[] {
  const drafts: ArchiveDraft[] = [];
  const redact = (value: unknown, file: string) => redactForArchive(value, file, redactions);

  const configFiles = [
    'data/site-config.json',
    'data/email-config.json',
    'data/badge-catalog.json',
    'data/certificate-template.json'
  ];
  const rawConfig: Record<string, unknown> = {};
  for (const rel of configFiles) {
    if (source.rawJson.has(rel)) rawConfig[rel] = redact(source.rawJson.get(rel), rel);
  }
  const appState = source.rawJson.get('data/app-state.json');
  const appStateNonCredential: Record<string, unknown> = {};
  if (isPlainObject(appState)) {
    for (const [key, value] of Object.entries(appState)) {
      if (key === 'badges' || key === 'deletedBadges' || key === 'bulkIssueJobs') continue;
      appStateNonCredential[key] = redact(value, `data/app-state.json:${key}`);
    }
  }
  drafts.push({
    category: 'configuration',
    sourceFiles: [...configFiles, 'data/app-state.json'].flatMap((rel) => sourceFile(source, rel)),
    payload: {
      note: 'Raw V1 configuration (secrets redacted). Credentials are migrated to tables, not archived here.',
      files: rawConfig,
      appStateNonCredentialKeys: appStateNonCredential,
      effectiveOrigins: {
        templates: source.templatesOrigin,
        certificateTemplate: source.certificateOrigin,
        siteConfig: source.siteOrigin
      },
      effectiveEmailConfiguration: redact(source.emailConfigRaw, 'effective-email-config'),
      effectiveTemplates: source.templates
    }
  });

  drafts.push({
    category: 'bulk_issue_jobs',
    sourceFiles: [
      ...sourceFile(source, 'data/bulk-issue-jobs.json'),
      ...sourceFile(source, 'data/app-state.json')
    ],
    payload: { records: redact(source.bulkIssueJobs, 'bulk-issue-jobs') }
  });

  drafts.push({
    category: 'analytics_summary',
    sourceFiles: [
      ...sourceFile(source, 'data/analytics-summary.json'),
      ...sourceFile(source, 'data/app-state.json')
    ],
    payload: { summary: redact(source.analyticsSummary, 'analytics-summary') }
  });

  const logCategories: Array<[string, string]> = [
    ['data/analytics-events.ndjson', 'analytics_events'],
    ['data/audit-log.ndjson', 'audit_log'],
    ['data/email-log.ndjson', 'email_delivery_log'],
    ['data/app-error-log.ndjson', 'app_error_log']
  ];
  for (const [rel, category] of logCategories) {
    const log = source.logs.get(rel);
    if (!log?.present) continue;
    drafts.push({
      category,
      sourceFiles: sourceFile(source, rel),
      payload: {
        records: redact(log.records, rel),
        unparseableLines: log.unparseableLines.map((line) => ({
          line: line.line,
          text: redact(line.text, rel)
        }))
      }
    });
  }

  const backupFiles = source.manifest.entries.filter((entry) => entry.category === 'data_backup');
  if (backupFiles.length) {
    const metadata: Record<string, unknown> = {};
    for (const entry of backupFiles) {
      if (entry.path === 'data/backups/manifest.json' || entry.path.endsWith('/metadata.json')) {
        metadata[entry.path] = redact(source.rawJson.get(entry.path) ?? null, entry.path);
      }
    }
    drafts.push({
      category: 'backup_metadata',
      sourceFiles: backupFiles
        .filter((entry) => !/\/(app-state\.json|badge-links\.csv)$/.test(entry.path))
        .map((entry) => ({ path: entry.path, sha256: entry.sha256, size: entry.size })),
      payload: { files: metadata }
    });
    for (const entry of backupFiles) {
      const match = /^data\/backups\/([^/]+)\/(app-state\.json|badge-links\.csv)$/.exec(entry.path);
      if (!match) continue;
      const backupId = safeSegment(match[1] ?? '');
      const isCsv = match[2] === 'badge-links.csv';
      drafts.push({
        category: `backup_${backupId}_${isCsv ? 'badge_links_csv' : 'app_state'}`,
        sourceFiles: [{ path: entry.path, sha256: entry.sha256, size: entry.size }],
        payload: isCsv
          ? { text: readText(source, entry.path) ?? '' }
          : { appState: redact(source.rawJson.get(entry.path) ?? null, entry.path) }
      });
    }
  }

  // Exported V1 artifacts that differ from the reconstruction contain recipient
  // data, so the originals are kept privately for owner review.
  const discrepant = [...new Set(discrepantArtifactPaths)].sort();
  if (discrepant.length) {
    const files: Record<string, unknown> = {};
    for (const rel of discrepant) files[rel] = redact(readText(source, rel) ?? null, rel);
    drafts.push({
      category: 'exported_artifact_discrepancies',
      sourceFiles: discrepant.flatMap((rel) => sourceFile(source, rel)),
      payload: { files }
    });
  }

  return drafts;
}

function partition(text: string): string[] {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength <= ARCHIVE_PART_MAX_BYTES) return [text];
  const parts: string[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    let end = Math.min(offset + ARCHIVE_PART_MAX_BYTES, bytes.byteLength);
    // Avoid splitting a multi-byte UTF-8 sequence.
    while (end < bytes.byteLength && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
    parts.push(bytes.subarray(offset, end).toString('utf8'));
    offset = end;
  }
  return parts;
}

/**
 * Builds the access-restricted preservation archive for deferred V1 data.
 * Deterministic: identical snapshots produce byte-identical archives.
 */
export function materializeArchives(
  source: LoadedSource,
  objectPrefix: string,
  discrepantArtifactPaths: readonly string[] = []
): { archives: MaterializedArchive[]; redactions: Redaction[]; issues: MigrationIssue[] } {
  const redactions: Redaction[] = [];
  const drafts = buildDrafts(source, redactions, discrepantArtifactPaths);
  const base = `${objectPrefix}/${source.manifest.manifestHash.slice(0, 16)}`;
  const archives: MaterializedArchive[] = [];
  const indexEntries: unknown[] = [];

  for (const draft of drafts) {
    const document = {
      schema: 'ebadges-legacy-v1-preservation/1',
      category: draft.category,
      manifestHash: source.manifest.manifestHash,
      sourceFiles: draft.sourceFiles,
      payload: draft.payload
    };
    const text = `${JSON.stringify(document)}\n`;
    const parts = partition(text);
    parts.forEach((partText, index) => {
      const bytes = Buffer.from(partText, 'utf8');
      const single = parts.length === 1;
      const objectPath = single
        ? `${base}/${draft.category}.json`
        : `${base}/${draft.category}.part-${String(index + 1).padStart(3, '0')}-of-${String(parts.length).padStart(3, '0')}.txt`;
      const archive: MaterializedArchive = {
        category: draft.category,
        objectPath,
        mimeType: single ? 'application/json' : 'text/plain',
        byteSize: bytes.byteLength,
        contentHash: sha256Hex(bytes),
        part: index + 1,
        totalParts: parts.length,
        assetId: deterministicUuid('ebadges-legacy-asset', `private-assets/${objectPath}`),
        bytes
      };
      archives.push(archive);
      indexEntries.push({
        category: archive.category,
        objectPath: archive.objectPath,
        part: archive.part,
        totalParts: archive.totalParts,
        byteSize: archive.byteSize,
        sha256: archive.contentHash,
        sourceFiles: draft.sourceFiles
      });
    });
  }

  const indexDoc = {
    schema: 'ebadges-legacy-v1-preservation-index/1',
    manifestHash: source.manifest.manifestHash,
    provenance: source.manifest.provenance,
    redactions,
    archives: indexEntries
  };
  const indexBytes = Buffer.from(`${JSON.stringify(indexDoc, null, 2)}\n`, 'utf8');
  const indexPath = `${base}/index.json`;
  archives.push({
    category: 'index',
    objectPath: indexPath,
    mimeType: 'application/json',
    byteSize: indexBytes.byteLength,
    contentHash: sha256Hex(indexBytes),
    part: 1,
    totalParts: 1,
    assetId: deterministicUuid('ebadges-legacy-asset', `private-assets/${indexPath}`),
    bytes: indexBytes
  });

  const issues: MigrationIssue[] = [];
  if (redactions.length) {
    issues.push({
      code: 'secrets_excluded',
      severity: 'info',
      subject: 'preservation_archive',
      detail: `${redactions.length} secret-bearing value(s) were redacted and not migrated (see redaction paths in the private archive index).`
    });
  }
  return { archives, redactions, issues };
}

export function stripArchiveBytes(archive: MaterializedArchive): PlannedArchive {
  const { bytes: _bytes, ...rest } = archive;
  void _bytes;
  return rest;
}
