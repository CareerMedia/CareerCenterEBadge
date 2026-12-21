import type { ExpirationKind } from './expiration.js';

/** Persisted lifecycle status (column `credentials.status`). */
export type CredentialStatus = 'valid' | 'revoked' | 'invalid' | 'identifier_reserved';

/**
 * Computed validity. Never persisted: expiration is evaluated at read time, so
 * no background worker flips rows.
 *
 * Precedence: deleted > revoked > invalid > inconsistent > expired > valid.
 */
export type CredentialValidity =
  'valid' | 'expired' | 'revoked' | 'deleted' | 'invalid' | 'inconsistent';

export const CREDENTIAL_VALIDITIES: readonly CredentialValidity[] = [
  'valid',
  'expired',
  'revoked',
  'deleted',
  'invalid',
  'inconsistent'
];

export type ValidityInput = {
  status: string;
  deletedAt: string | null;
  expirationKind: ExpirationKind;
  expiresAt: string | null;
};

/** Mirrors SQL `public.credential_effective_validity` (parity-tested). */
export function computeValidity(input: ValidityInput, at: Date): CredentialValidity {
  if (input.deletedAt !== null || input.status === 'identifier_reserved') return 'deleted';
  if (input.status === 'revoked') return 'revoked';
  if (input.status === 'invalid') return 'invalid';
  if (input.status !== 'valid') return 'inconsistent';
  if (input.expirationKind === 'unresolved') return 'inconsistent';
  if (input.expirationKind === 'none') return 'valid';
  if (!input.expiresAt) return 'inconsistent';
  return at.getTime() >= new Date(input.expiresAt).getTime() ? 'expired' : 'valid';
}
