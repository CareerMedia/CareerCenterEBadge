import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, sha256Hex } from './canonical.js';
import { MigrationError } from './errors.js';

/**
 * Source snapshot layout = an export of the V1 `badge-data` branch (repository
 * paths `data/**` and `docs/assets/uploads/**`) plus the built-in artwork under
 * `docs/assets/**` from the deployed V1 code commit. The engine reads it only.
 */
export type SnapshotCategory =
  | 'data_core'
  | 'data_log'
  | 'data_derived'
  | 'data_backup'
  | 'uploaded_asset'
  | 'builtin_asset'
  | 'v1_static_code'
  | 'generated_artifact'
  | 'generated_site'
  | 'provenance'
  | 'unrecognized';

export type ManifestEntry = {
  path: string;
  size: number;
  sha256: string;
  category: SnapshotCategory;
};

export type SnapshotProvenance = {
  sourceRepository: string | null;
  dataBranch: string | null;
  dataCommit: string | null;
  codeCommit: string | null;
  capturedAt: string | null;
  capturedBy: string | null;
  sourceKind: 'synthetic' | 'authorized_snapshot' | null;
  syntheticNamespace: string | null;
};

export type SourceManifest = {
  formatVersion: 1;
  manifestHash: string;
  entries: ManifestEntry[];
  totals: {
    files: number;
    bytes: number;
    byCategory: Record<string, { files: number; bytes: number }>;
  };
  provenance: SnapshotProvenance;
  provenanceWarnings: string[];
  ignoredGitMetadata: boolean;
};

export const CORE_DATA_FILES = [
  'data/badges.json',
  'data/deleted-badges.json',
  'data/badge-catalog.json',
  'data/certificate-template.json',
  'data/site-config.json',
  'data/email-config.json',
  'data/app-state.json',
  'data/bulk-issue-jobs.json',
  'data/analytics-summary.json'
] as const;

export const LOG_DATA_FILES = [
  'data/audit-log.ndjson',
  'data/analytics-events.ndjson',
  'data/email-log.ndjson',
  'data/app-error-log.ndjson'
] as const;

export const DERIVED_DATA_FILES = ['data/badge-links.csv'] as const;

const IMAGE_EXT = /\.(png|jpe?g|webp|svg)$/i;
const SENSITIVE_BASENAME =
  /^(\.env(\..*)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|id_rsa.*|id_ed25519.*|\.npmrc|\.netrc|\.git-credentials)$/i;
const SAFE_RELATIVE_PATH =
  /^[A-Za-z0-9@_][A-Za-z0-9@._ +()-]*(\/[A-Za-z0-9@_][A-Za-z0-9@._ +()-]*)*$/;

export function classifySnapshotPath(rel: string): SnapshotCategory {
  if (rel === 'snapshot-provenance.json') return 'provenance';
  if ((CORE_DATA_FILES as readonly string[]).includes(rel)) return 'data_core';
  if ((LOG_DATA_FILES as readonly string[]).includes(rel)) return 'data_log';
  if ((DERIVED_DATA_FILES as readonly string[]).includes(rel)) return 'data_derived';
  if (rel === 'data/backups/manifest.json') return 'data_backup';
  if (
    /^data\/backups\/[A-Za-z0-9._-]+\/(app-state\.json|badge-links\.csv|metadata\.json)$/.test(rel)
  ) {
    return 'data_backup';
  }
  if (/^docs\/assets\/uploads\/(badge-icons|certificate-backgrounds)\/[^/]+$/.test(rel)) {
    return IMAGE_EXT.test(rel) ? 'uploaded_asset' : 'unrecognized';
  }
  if (/^docs\/badges\/[a-z0-9][a-z0-9-]*\/(details|open-badge|credential)\.json$/i.test(rel)) {
    return 'generated_artifact';
  }
  if (rel.startsWith('docs/assets/')) {
    return IMAGE_EXT.test(rel) ? 'builtin_asset' : 'v1_static_code';
  }
  if (rel.startsWith('docs/')) return 'generated_site';
  return 'unrecognized';
}

export function assertSafeRelativePath(rel: string): void {
  if (
    !SAFE_RELATIVE_PATH.test(rel) ||
    rel.split('/').some((segment) => segment === '.' || segment === '..') ||
    rel.includes('\\')
  ) {
    throw new MigrationError(
      'snapshot_path_unsafe',
      'Snapshot contains a path that failed validation.'
    );
  }
}

async function hashFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve());
    stream.on('error', reject);
  });
  return hash.digest('hex');
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export type DiscoverOptions = {
  snapshotDir: string;
  /** When set, a snapshot inside this repository must live under an ignored work directory. */
  repoRoot?: string;
};

export const IGNORED_SNAPSHOT_DIRS = ['migration-snapshots', '.migration-work'] as const;

export function resolveSnapshotRoot(options: DiscoverOptions): string {
  const resolved = path.resolve(options.snapshotDir);
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat) throw new MigrationError('snapshot_missing', 'Snapshot directory does not exist.');
  if (stat.isSymbolicLink()) {
    throw new MigrationError('snapshot_symlink', 'Snapshot root must not be a symbolic link.');
  }
  if (!stat.isDirectory()) {
    throw new MigrationError('snapshot_not_directory', 'Snapshot path is not a directory.');
  }
  const real = fs.realpathSync(resolved);
  if (options.repoRoot) {
    const repo = fs.realpathSync(path.resolve(options.repoRoot));
    if (isInside(real, repo)) {
      const allowed = IGNORED_SNAPSHOT_DIRS.some((dir) => isInside(real, path.join(repo, dir)));
      if (!allowed || real === path.join(repo, 'migration-snapshots')) {
        throw new MigrationError(
          'snapshot_inside_repository',
          'Snapshots inside the repository must live under migration-snapshots/<name>/ (git-ignored).'
        );
      }
    }
  }
  return real;
}

function readProvenance(root: string, warnings: string[]): SnapshotProvenance {
  const empty: SnapshotProvenance = {
    sourceRepository: null,
    dataBranch: null,
    dataCommit: null,
    codeCommit: null,
    capturedAt: null,
    capturedBy: null,
    sourceKind: null,
    syntheticNamespace: null
  };
  const file = path.join(root, 'snapshot-provenance.json');
  if (!fs.existsSync(file)) {
    warnings.push('provenance_missing');
    return empty;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    warnings.push('provenance_unparseable');
    return empty;
  }
  const str = (key: string): string | null =>
    typeof parsed[key] === 'string' && String(parsed[key]).trim()
      ? String(parsed[key]).trim().slice(0, 200)
      : null;
  const sourceKind = str('sourceKind');
  const provenance: SnapshotProvenance = {
    sourceRepository: str('sourceRepository'),
    dataBranch: str('dataBranch'),
    dataCommit: str('dataCommit'),
    codeCommit: str('codeCommit'),
    capturedAt: str('capturedAt'),
    capturedBy: str('capturedBy'),
    sourceKind:
      sourceKind === 'synthetic' || sourceKind === 'authorized_snapshot' ? sourceKind : null,
    syntheticNamespace: str('syntheticNamespace')
  };
  if (!provenance.sourceKind) warnings.push('provenance_source_kind_missing');
  if (provenance.sourceKind === 'authorized_snapshot') {
    if (!provenance.dataCommit || !/^[a-f0-9]{40}$/.test(provenance.dataCommit)) {
      warnings.push('provenance_data_commit_missing');
    }
    if (!provenance.codeCommit || !/^[a-f0-9]{40}$/.test(provenance.codeCommit)) {
      warnings.push('provenance_code_commit_missing');
    }
  }
  if (
    provenance.sourceKind === 'synthetic' &&
    !/^ZZ[A-Z0-9]{1,24}$/.test(provenance.syntheticNamespace ?? '')
  ) {
    warnings.push('provenance_synthetic_namespace_invalid');
  }
  return provenance;
}

/**
 * Walks the snapshot, rejecting symlinks, unsafe names, and secret-bearing
 * files, and hashes every file. The manifest hash covers paths, sizes, and
 * content hashes only (no timestamps), so an unchanged snapshot always yields
 * the same manifest hash.
 */
export async function buildSourceManifest(options: DiscoverOptions): Promise<SourceManifest> {
  const root = resolveSnapshotRoot(options);
  const entries: ManifestEntry[] = [];
  let ignoredGitMetadata = false;

  const walk = async (dir: string): Promise<void> => {
    const dirents = fs.readdirSync(dir, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of dirents) {
      const abs = path.join(dir, dirent.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (rel === '.git') {
        ignoredGitMetadata = true;
        continue;
      }
      if (dirent.name === '.DS_Store') continue;
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) {
        throw new MigrationError(
          'snapshot_symlink',
          'Snapshot contains a symbolic link; symbolic links are rejected.'
        );
      }
      if (SENSITIVE_BASENAME.test(dirent.name)) {
        throw new MigrationError(
          'snapshot_sensitive_file',
          'Snapshot contains a secret-bearing file (.env, key, or credential store). Remove it before migration.'
        );
      }
      assertSafeRelativePath(rel);
      if (stat.isDirectory()) {
        await walk(abs);
        continue;
      }
      if (!stat.isFile()) {
        throw new MigrationError('snapshot_special_file', 'Snapshot contains a non-regular file.');
      }
      entries.push({
        path: rel,
        size: stat.size,
        sha256: await hashFile(abs),
        category: classifySnapshotPath(rel)
      });
    }
  };

  await walk(root);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const byCategory: Record<string, { files: number; bytes: number }> = {};
  let bytes = 0;
  for (const entry of entries) {
    bytes += entry.size;
    const bucket = (byCategory[entry.category] ??= { files: 0, bytes: 0 });
    bucket.files += 1;
    bucket.bytes += entry.size;
  }

  const provenanceWarnings: string[] = [];
  const provenance = readProvenance(root, provenanceWarnings);

  return {
    formatVersion: 1,
    manifestHash: sha256Hex(
      canonicalJson(entries.map(({ path: p, size, sha256 }) => ({ path: p, size, sha256 })))
    ),
    entries,
    totals: { files: entries.length, bytes, byCategory },
    provenance,
    provenanceWarnings,
    ignoredGitMetadata
  };
}

/** Reads a manifest-listed file and confirms it still matches its recorded hash. */
export function readVerifiedFile(root: string, entry: ManifestEntry): Buffer {
  const abs = path.join(root, ...entry.path.split('/'));
  const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    throw new MigrationError('snapshot_changed', 'Snapshot changed after the manifest was built.');
  }
  const bytes = fs.readFileSync(abs);
  if (bytes.byteLength !== entry.size || sha256Hex(bytes) !== entry.sha256) {
    throw new MigrationError('snapshot_changed', 'Snapshot changed after the manifest was built.');
  }
  return bytes;
}

export async function assertManifestUnchanged(
  options: DiscoverOptions,
  expectedHash: string
): Promise<void> {
  const current = await buildSourceManifest(options);
  if (current.manifestHash !== expectedHash) {
    throw new MigrationError(
      'snapshot_changed',
      'Source snapshot no longer matches the planned manifest hash.'
    );
  }
}
