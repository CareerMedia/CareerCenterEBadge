import { redactSecrets } from '../../../../../shared/src/index.js';

export class SupabaseInfraError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SupabaseInfraError';
    this.code = code;
  }
}

export function sanitizeDbError(error: unknown): string {
  if (!error) return 'Unknown database error';
  if (error instanceof Error) {
    return String(redactSecrets(error.message));
  }
  return String(redactSecrets(String(error)));
}
