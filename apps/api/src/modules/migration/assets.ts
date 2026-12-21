import { deterministicUuid, sha256Hex } from './canonical.js';
import { readBytes, type LoadedSource } from './source.js';
import type { MigrationIssue, PlannedAsset } from './types.js';
import { normalizeUrl } from './v1-port.js';

export const PUBLIC_ASSET_MAX_BYTES = 5 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml'
};

export type AssetReferenceResolution =
  | { kind: 'empty' }
  | { kind: 'snapshot'; path: string }
  | { kind: 'external'; reference: string }
  | { kind: 'inline' }
  | { kind: 'missing'; path: string };

/**
 * Resolves a V1 artwork reference (e.g. `assets/badges/x.svg`,
 * `/assets/uploads/badge-icons/y.png`, or an absolute URL on the V1 public
 * site) to a snapshot path under `docs/`.
 */
export function resolveAssetReference(
  reference: unknown,
  source: Pick<LoadedSource, 'entries'>,
  publicSiteUrl: string
): AssetReferenceResolution {
  let ref = String(reference ?? '').trim();
  if (!ref) return { kind: 'empty' };
  if (/^data:/i.test(ref)) return { kind: 'inline' };
  const base = normalizeUrl(publicSiteUrl);
  if (/^https?:\/\//i.test(ref)) {
    if (base && /^https?:\/\//i.test(base) && ref.startsWith(`${base}/`)) {
      ref = ref.slice(base.length + 1);
    } else {
      return { kind: 'external', reference: ref };
    }
  }
  ref = ref.replace(/[?#].*$/, '');
  while (ref.startsWith('../')) ref = ref.slice(3);
  ref = ref.replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  if (ref.startsWith('docs/')) ref = ref.slice(5);
  let decoded = ref;
  try {
    decoded = decodeURIComponent(ref);
  } catch {
    decoded = ref;
  }
  const candidate = `docs/${decoded}`;
  const entry = source.entries.get(candidate);
  if (entry && (entry.category === 'builtin_asset' || entry.category === 'uploaded_asset')) {
    return { kind: 'snapshot', path: candidate };
  }
  return { kind: 'missing', path: candidate };
}

function sniffMatches(ext: string, bytes: Buffer): boolean {
  if (ext === 'png') {
    return bytes
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (ext === 'jpg' || ext === 'jpeg') {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (ext === 'webp') {
    return (
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (ext === 'svg') {
    const head = bytes
      .subarray(0, 4096)
      .toString('utf8')
      .replace(/^\uFEFF/, '');
    return /<svg[\s>]/i.test(head);
  }
  return false;
}

export type AssetPlanResult = {
  assets: PlannedAsset[];
  /** Snapshot path → asset id (only for assets that will be uploaded). */
  byPath: Map<string, string>;
  issues: MigrationIssue[];
};

/**
 * Plans every image in the snapshot (built-in artwork and uploads), including
 * unreferenced ones, so nothing is silently discarded. Storage paths are
 * content-addressed, which makes uploads idempotent and never overwrites.
 */
export function planAssets(source: LoadedSource, objectPrefix: string): AssetPlanResult {
  const issues: MigrationIssue[] = [];
  const byHash = new Map<string, PlannedAsset>();
  const byPath = new Map<string, string>();

  const imageEntries = source.manifest.entries.filter(
    (entry) => entry.category === 'builtin_asset' || entry.category === 'uploaded_asset'
  );

  for (const entry of imageEntries) {
    const ext = (entry.path.split('.').pop() ?? '').toLowerCase();
    const mimeType = MIME_BY_EXT[ext];
    const bytes = readBytes(source, entry.path);
    if (!mimeType || !bytes) continue;
    if (!sniffMatches(ext, bytes)) {
      issues.push({
        code: 'asset_content_type_mismatch',
        severity: 'review',
        subject: entry.path,
        detail: 'File content does not match its extension; not uploaded.'
      });
      continue;
    }
    if (ext === 'svg' && /<script|\son[a-z]+\s*=|javascript:/i.test(bytes.toString('utf8'))) {
      issues.push({
        code: 'asset_svg_active_content',
        severity: 'review',
        subject: entry.path,
        detail: 'SVG contains script or event-handler content; not uploaded to the public bucket.'
      });
      continue;
    }
    if (bytes.byteLength > PUBLIC_ASSET_MAX_BYTES) {
      issues.push({
        code: 'asset_too_large_for_public_bucket',
        severity: 'review',
        subject: entry.path,
        detail: `Asset is ${bytes.byteLength} bytes; public-assets accepts at most ${PUBLIC_ASSET_MAX_BYTES}. Owner decision required (resize or raise the bucket limit).`
      });
      continue;
    }
    const contentHash = sha256Hex(bytes);
    const legacyRef = entry.path.slice('docs/'.length);
    const existing = byHash.get(contentHash);
    if (existing) {
      existing.legacyReferences.push(legacyRef);
      byPath.set(entry.path, existing.id);
      continue;
    }
    const objectPath = `${objectPrefix}/${contentHash}.${ext === 'jpeg' ? 'jpg' : ext}`;
    const asset: PlannedAsset = {
      id: deterministicUuid('ebadges-legacy-asset', `public-assets/${objectPath}`),
      bucket: 'public-assets',
      objectPath,
      mimeType,
      byteSize: bytes.byteLength,
      contentHash,
      sourcePath: entry.path,
      legacyReferences: [legacyRef],
      originalFilename: legacyRef.slice(0, 500)
    };
    byHash.set(contentHash, asset);
    byPath.set(entry.path, asset.id);
  }

  const assets = [...byHash.values()].sort((a, b) =>
    a.objectPath < b.objectPath ? -1 : a.objectPath > b.objectPath ? 1 : 0
  );
  for (const asset of assets) asset.legacyReferences.sort();
  return { assets, byPath, issues };
}
