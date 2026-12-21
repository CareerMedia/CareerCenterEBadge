import { hashCanonical } from './canonical.js';
import type { CredentialRow, DestinationTx, RecipientRow, TemplateRow } from './destination.js';
import type { PlannedRecipient } from './types.js';

/**
 * Hashes that identify the two sides of a legacy migration conflict.
 *
 * - The source hash covers the planned (V1-derived) values.
 * - The destination hash covers the live row including its optimistic
 *   concurrency token, so any later V2 change (correction, lifecycle
 *   transition, profile edit) invalidates an earlier review.
 *
 * A recorded resolution only applies while both hashes still match.
 */

const ts = (value: string | null) => (value ? new Date(value).toISOString() : null);

function normalizedCredential(row: CredentialRow) {
  return { ...row, issuedAt: ts(row.issuedAt), deletedAt: ts(row.deletedAt) };
}

export function credentialSourceHash(planned: CredentialRow): string {
  const { rowVersion: _v, currentRevision: _r, ...rest } = normalizedCredential(planned);
  void _v;
  void _r;
  return hashCanonical(rest);
}

export function credentialDestinationHash(existing: CredentialRow): string {
  return hashCanonical(normalizedCredential(existing));
}

export function recipientSourceHash(planned: PlannedRecipient): string {
  return hashCanonical({
    displayName: planned.displayName,
    emailOriginal: planned.emailOriginal,
    emailNormalized: planned.emailNormalized
  });
}

export function recipientDestinationHash(row: RecipientRow): string {
  return hashCanonical(row);
}

export function valueHash(value: unknown): string {
  return hashCanonical(value ?? null);
}

export function templateDestinationHash(row: TemplateRow): string {
  return hashCanonical(row);
}

/** True when an audited resolution covers exactly this source/destination pair. */
export async function isConflictResolved(
  tx: DestinationTx,
  recordKind: 'credential' | 'recipient' | 'setting' | 'template',
  destinationKey: string,
  sourceHash: string,
  destinationHash: string
): Promise<boolean> {
  const resolution = await tx.getConflictResolution(recordKind, destinationKey);
  return Boolean(
    resolution &&
    resolution.sourceHash === sourceHash &&
    resolution.destinationHashAfter === destinationHash
  );
}
