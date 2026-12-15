import { createHash } from 'node:crypto';
import type { AppConfig } from '../../../../../shared/src/index.js';
import { createServiceSupabaseClient } from './clients.js';
import { sanitizeDbError, SupabaseInfraError } from './errors.js';
import type { AssetBucket } from './types.js';

const ALLOWED_MIME: Record<AssetBucket, ReadonlySet<string>> = {
  'public-assets': new Set(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml']),
  'private-assets': new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/svg+xml',
    'application/json',
    'text/csv',
    'text/plain'
  ])
};

const MAX_BYTES: Record<AssetBucket, number> = {
  'public-assets': 5 * 1024 * 1024,
  'private-assets': 10 * 1024 * 1024
};

const OBJECT_PATH_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/;

export function assertSafeObjectPath(objectPath: string): void {
  if (!OBJECT_PATH_PATTERN.test(objectPath) || objectPath.includes('..')) {
    throw new SupabaseInfraError('storage_path_invalid', 'Object path failed validation.');
  }
}

export function assertAllowedUpload(input: {
  bucket: AssetBucket;
  mimeType: string;
  byteSize: number;
}): void {
  if (!ALLOWED_MIME[input.bucket].has(input.mimeType)) {
    throw new SupabaseInfraError(
      'storage_mime_rejected',
      `MIME type is not allowed for bucket ${input.bucket}.`
    );
  }
  if (input.byteSize < 0 || input.byteSize > MAX_BYTES[input.bucket]) {
    throw new SupabaseInfraError(
      'storage_size_rejected',
      `Object exceeds size limit for bucket ${input.bucket}.`
    );
  }
}

export function hashContent(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export type UploadSyntheticAssetInput = {
  config: AppConfig;
  bucket: AssetBucket;
  objectPath: string;
  mimeType: string;
  bytes: Buffer;
  originalFilename?: string;
};

/**
 * Privileged server adapter for Storage uploads. Phase 2 uses this for
 * synthetic certification assets only — no public upload HTTP endpoint.
 */
export async function uploadAssetViaServiceRole(input: UploadSyntheticAssetInput): Promise<{
  bucket: AssetBucket;
  objectPath: string;
  contentHash: string;
  byteSize: number;
}> {
  assertSafeObjectPath(input.objectPath);
  assertAllowedUpload({
    bucket: input.bucket,
    mimeType: input.mimeType,
    byteSize: input.bytes.byteLength
  });

  const client = createServiceSupabaseClient(input.config);
  const contentHash = hashContent(input.bytes);

  const { error } = await client.storage.from(input.bucket).upload(input.objectPath, input.bytes, {
    contentType: input.mimeType,
    upsert: false
  });

  if (error) {
    throw new SupabaseInfraError('storage_upload_failed', sanitizeDbError(error.message));
  }

  return {
    bucket: input.bucket,
    objectPath: input.objectPath,
    contentHash,
    byteSize: input.bytes.byteLength
  };
}

export async function removeAssetViaServiceRole(input: {
  config: AppConfig;
  bucket: AssetBucket;
  objectPath: string;
}): Promise<void> {
  assertSafeObjectPath(input.objectPath);
  const client = createServiceSupabaseClient(input.config);
  const { error } = await client.storage.from(input.bucket).remove([input.objectPath]);
  if (error) {
    throw new SupabaseInfraError('storage_remove_failed', sanitizeDbError(error.message));
  }
}

export async function probeStorageBuckets(config: AppConfig): Promise<{
  ok: boolean;
  detail: string;
}> {
  try {
    const client = createServiceSupabaseClient(config);
    const { data, error } = await client.storage.listBuckets();
    if (error) {
      return { ok: false, detail: sanitizeDbError(error.message) };
    }
    const ids = new Set((data ?? []).map((bucket) => bucket.id));
    if (!ids.has('public-assets') || !ids.has('private-assets')) {
      return {
        ok: false,
        detail: 'Required storage buckets public-assets and private-assets are not both present.'
      };
    }
    return { ok: true, detail: 'Storage buckets reachable.' };
  } catch (error) {
    return { ok: false, detail: sanitizeDbError(error) };
  }
}
