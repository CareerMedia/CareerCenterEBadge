export type ApiErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'validation_error'
  | 'rate_limited'
  | 'not_ready'
  | 'dependency_unavailable'
  | 'internal_error';

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly details?: unknown;
  readonly expose: boolean;

  constructor(options: {
    message: string;
    statusCode?: number;
    code?: ApiErrorCode;
    details?: unknown;
    expose?: boolean;
    cause?: unknown;
  }) {
    super(options.message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.statusCode = options.statusCode ?? 500;
    this.code = options.code ?? 'internal_error';
    this.details = options.details;
    this.expose = options.expose ?? this.statusCode < 500;
  }
}

export function toApiErrorBody(error: AppError, requestId: string) {
  return {
    ok: false as const,
    error: {
      code: error.code,
      message: error.expose ? error.message : 'An unexpected error occurred.',
      requestId,
      ...(error.expose && error.details !== undefined ? { details: error.details } : {})
    }
  };
}
