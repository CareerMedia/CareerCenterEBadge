import { hashCanonical, isPlainObject } from './canonical.js';
import { MigrationError } from './errors.js';
import {
  readVerifiedFile,
  resolveSnapshotRoot,
  type ManifestEntry,
  type SourceManifest
} from './snapshot.js';
import type { JsonRecord, MigrationIssue } from './types.js';
import { normalizeBadgeTemplate, pickEmailKeys, stripEmailKeys } from './v1-port.js';

type Origin = 'app_state' | 'file' | 'v1_default' | 'absent';

export type NdjsonFile = {
  path: string;
  present: boolean;
  records: unknown[];
  /** Line numbers (1-based) that were not valid JSON; preserved verbatim in archives. */
  unparseableLines: Array<{ line: number; text: string }>;
};

export type LoadedSource = {
  root: string;
  manifest: SourceManifest;
  entries: Map<string, ManifestEntry>;
  /** Effective V1 state exactly as V1 would hydrate it on startup. */
  badges: unknown[];
  badgesOrigin: Origin;
  deletedBadges: unknown[];
  deletedOrigin: Origin;
  templatesRaw: unknown[];
  templates: JsonRecord[];
  templatesOrigin: Origin;
  certificateTemplateRaw: JsonRecord;
  certificateOrigin: Origin;
  siteBlob: JsonRecord;
  siteOrigin: Origin;
  /** Email settings as V1 merges them (site-file email keys overlaid by email-config.json). */
  emailConfigRaw: JsonRecord;
  bulkIssueJobs: unknown[];
  analyticsSummary: unknown;
  rawJson: Map<string, unknown>;
  logs: Map<string, NdjsonFile>;
  issues: MigrationIssue[];
};

export function readText(
  source: Pick<LoadedSource, 'root' | 'entries'>,
  rel: string
): string | null {
  const entry = source.entries.get(rel);
  if (!entry) return null;
  return readVerifiedFile(source.root, entry).toString('utf8');
}

export function readBytes(
  source: Pick<LoadedSource, 'root' | 'entries'>,
  rel: string
): Buffer | null {
  const entry = source.entries.get(rel);
  if (!entry) return null;
  return readVerifiedFile(source.root, entry);
}

function parseJsonFile(
  ctx: Pick<LoadedSource, 'root' | 'entries'>,
  rel: string,
  issues: MigrationIssue[]
): { present: boolean; value: unknown; ok: boolean } {
  const text = readText(ctx, rel);
  if (text == null) return { present: false, value: undefined, ok: false };
  try {
    return { present: true, value: JSON.parse(text.replace(/^\uFEFF/, '')), ok: true };
  } catch {
    issues.push({
      code: 'source_file_unparseable',
      severity: 'blocking',
      subject: rel,
      detail: 'File is not valid JSON; V1 would not load it as stored.'
    });
    return { present: true, value: undefined, ok: false };
  }
}

function parseNdjson(ctx: Pick<LoadedSource, 'root' | 'entries'>, rel: string): NdjsonFile {
  const text = readText(ctx, rel);
  const file: NdjsonFile = { path: rel, present: text != null, records: [], unparseableLines: [] };
  if (text == null) return file;
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    try {
      file.records.push(JSON.parse(line));
    } catch {
      file.unparseableLines.push({ line: index + 1, text: raw });
    }
  });
  return file;
}

function compareRecordCollections(
  label: string,
  fromState: unknown[],
  fromFile: unknown[],
  issues: MigrationIssue[]
): void {
  const keyOf = (entry: unknown, index: number): string => {
    if (isPlainObject(entry)) {
      const nested = isPlainObject(entry.badge) ? entry.badge : entry;
      if (typeof nested.id === 'string') return nested.id;
    }
    return `#${index}`;
  };
  const toMap = (list: unknown[]) =>
    new Map(list.map((entry, index) => [keyOf(entry, index), hashCanonical(entry)]));
  const a = toMap(fromState);
  const b = toMap(fromFile);
  let onlyState = 0;
  let onlyFile = 0;
  let differing = 0;
  for (const [key, hash] of a) {
    if (!b.has(key)) onlyState += 1;
    else if (b.get(key) !== hash) differing += 1;
  }
  for (const key of b.keys()) if (!a.has(key)) onlyFile += 1;
  if (onlyState || onlyFile || differing) {
    issues.push({
      code: `source_divergence_${label}`,
      severity: 'blocking',
      subject: `data/app-state.json:${label}`,
      detail: `app-state.json and the individual ${label} file disagree (only-in-app-state=${onlyState}, only-in-file=${onlyFile}, differing=${differing}). V1 would keep the app-state copy on its next restart; owner review required.`
    });
  }
}

/**
 * Loads the snapshot into the effective V1 state. Precedence mirrors V1 startup:
 * GitHub pull → hydrateFilesFromAppState() (app-state.json fields overwrite the
 * individual files when present) → normal file loaders with V1 defaults.
 */
export function loadLegacySource(manifest: SourceManifest, snapshotDir: string): LoadedSource {
  const root = resolveSnapshotRoot({ snapshotDir });
  const entries = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  const issues: MigrationIssue[] = [];
  const ctx = { root, entries };
  const rawJson = new Map<string, unknown>();

  const json = (rel: string) => {
    const parsed = parseJsonFile(ctx, rel, issues);
    if (parsed.ok) rawJson.set(rel, parsed.value);
    return parsed;
  };

  const appState = json('data/app-state.json');
  const state = appState.ok && isPlainObject(appState.value) ? appState.value : null;
  if (appState.ok && !state) {
    issues.push({
      code: 'source_app_state_not_object',
      severity: 'blocking',
      subject: 'data/app-state.json',
      detail: 'app-state.json is not a JSON object.'
    });
  }

  const arrayFrom = (
    key: string,
    rel: string,
    label: string
  ): { value: unknown[]; origin: Origin } => {
    const file = json(rel);
    const fileArray = file.ok && Array.isArray(file.value) ? file.value : null;
    if (file.ok && !fileArray) {
      issues.push({
        code: 'source_file_not_array',
        severity: 'blocking',
        subject: rel,
        detail: 'Expected a JSON array.'
      });
    }
    const stateValue = state && Array.isArray(state[key]) ? (state[key] as unknown[]) : null;
    if (stateValue && fileArray) compareRecordCollections(label, stateValue, fileArray, issues);
    if (stateValue) return { value: stateValue, origin: 'app_state' };
    if (fileArray) return { value: fileArray, origin: 'file' };
    return { value: [], origin: 'absent' };
  };

  const badges = arrayFrom('badges', 'data/badges.json', 'badges');
  const deleted = arrayFrom('deletedBadges', 'data/deleted-badges.json', 'deleted_badges');
  const bulk = arrayFrom('bulkIssueJobs', 'data/bulk-issue-jobs.json', 'bulk_issue_jobs');

  if (badges.origin === 'absent') {
    issues.push({
      code: 'source_credentials_absent',
      severity: 'blocking',
      subject: 'data/badges.json',
      detail: 'Neither app-state.json nor badges.json provides a credential array.'
    });
  }

  const catalogFile = json('data/badge-catalog.json');
  let templatesRaw: unknown[];
  let templatesOrigin: Origin;
  if (state && Array.isArray(state.templates)) {
    templatesRaw = state.templates;
    templatesOrigin = 'app_state';
    if (catalogFile.ok && Array.isArray(catalogFile.value)) {
      const normalizedState = hashCanonical(state.templates.map(normalizeBadgeTemplate));
      const normalizedFile = hashCanonical(catalogFile.value.map(normalizeBadgeTemplate));
      if (normalizedState !== normalizedFile) {
        issues.push({
          code: 'source_divergence_templates',
          severity: 'review',
          subject: 'data/app-state.json:templates',
          detail:
            'app-state.json templates differ from badge-catalog.json; the app-state copy is used (V1 precedence). Both are preserved in the configuration archive.'
        });
      }
    }
  } else if (catalogFile.ok && Array.isArray(catalogFile.value)) {
    templatesRaw = catalogFile.value;
    templatesOrigin = 'file';
  } else {
    templatesRaw = [];
    templatesOrigin = 'v1_default';
    issues.push({
      code: 'source_templates_defaulted',
      severity: 'review',
      subject: 'data/badge-catalog.json',
      detail:
        'No stored template catalog; V1 would serve its built-in default catalog. No catalog templates are migrated.'
    });
  }

  const certFile = json('data/certificate-template.json');
  let certificateTemplateRaw: JsonRecord = {};
  let certificateOrigin: Origin = 'v1_default';
  if (state && isPlainObject(state.certificateTemplate)) {
    certificateTemplateRaw = state.certificateTemplate;
    certificateOrigin = 'app_state';
  } else if (certFile.ok && isPlainObject(certFile.value)) {
    certificateTemplateRaw = certFile.value;
    certificateOrigin = 'file';
  }

  const siteFile = json('data/site-config.json');
  const emailFile = json('data/email-config.json');
  let siteBlob: JsonRecord = {};
  let siteOrigin: Origin = 'v1_default';
  if (state && isPlainObject(state.siteConfig)) {
    siteBlob = state.siteConfig;
    siteOrigin = 'app_state';
  } else if (siteFile.ok && isPlainObject(siteFile.value)) {
    siteBlob = siteFile.value;
    siteOrigin = 'file';
  }
  const emailConfigRaw: JsonRecord = {
    ...pickEmailKeys(siteBlob),
    ...(emailFile.ok && isPlainObject(emailFile.value) ? emailFile.value : {})
  };

  const summaryFile = json('data/analytics-summary.json');
  const analyticsSummary =
    state && isPlainObject(state.analyticsSummary)
      ? state.analyticsSummary
      : summaryFile.ok
        ? summaryFile.value
        : null;

  json('data/backups/manifest.json');
  for (const rel of entries.keys()) {
    if (/^data\/backups\/[^/]+\/(app-state|metadata)\.json$/.test(rel)) json(rel);
  }

  const logs = new Map<string, NdjsonFile>();
  for (const rel of [
    'data/audit-log.ndjson',
    'data/analytics-events.ndjson',
    'data/email-log.ndjson',
    'data/app-error-log.ndjson'
  ]) {
    const parsed = parseNdjson(ctx, rel);
    logs.set(rel, parsed);
    if (parsed.unparseableLines.length) {
      issues.push({
        code: 'log_lines_unparseable',
        severity: 'review',
        subject: rel,
        detail: `${parsed.unparseableLines.length} line(s) are not valid JSON; preserved verbatim in the archive.`
      });
    }
  }

  if (!state) {
    issues.push({
      code: 'source_app_state_missing',
      severity: 'info',
      subject: 'data/app-state.json',
      detail: 'No app-state.json; individual data files are authoritative.'
    });
  }

  const templates = templatesRaw.map((template, index) => {
    if (!isPlainObject(template)) {
      issues.push({
        code: 'template_not_object',
        severity: 'blocking',
        subject: `templates[${index}]`
      });
      return {};
    }
    return normalizeBadgeTemplate(template);
  });

  if (!manifest.entries.length) {
    throw new MigrationError('snapshot_empty', 'Snapshot contains no files.');
  }

  return {
    root,
    manifest,
    entries,
    badges: badges.value,
    badgesOrigin: badges.origin,
    deletedBadges: deleted.value,
    deletedOrigin: deleted.origin,
    templatesRaw,
    templates,
    templatesOrigin,
    certificateTemplateRaw,
    certificateOrigin,
    siteBlob: stripEmailKeys(siteBlob),
    siteOrigin,
    emailConfigRaw,
    bulkIssueJobs: bulk.value,
    analyticsSummary,
    rawJson,
    logs,
    issues
  };
}
