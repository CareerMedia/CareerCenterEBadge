import { createHash } from 'node:crypto';

/**
 * Deterministic JSON serialization: object keys sorted (UTF-16 code unit order),
 * arrays kept in order, `undefined` members dropped exactly like JSON.stringify.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => (entry === undefined ? null : sortValue(entry)));
  }
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry === undefined || typeof entry === 'function') continue;
      output[key] = sortValue(entry);
    }
    return output;
  }
  return value;
}

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function hashCanonical(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/**
 * Name-based UUID (RFC 9562 version 8 layout) derived from SHA-256.
 * Same namespace + name always yields the same identifier, which is what makes
 * reruns and resumed runs idempotent without a lookup table.
 */
export function deterministicUuid(namespace: string, name: string): string {
  const bytes = createHash('sha256').update(`${namespace}\u0000${name}`).digest();
  const b = Buffer.from(bytes.subarray(0, 16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x80;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** V1 artifact byte format (`writeJson` in lib/store.js for non-compact files). */
export function v1PrettyJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
