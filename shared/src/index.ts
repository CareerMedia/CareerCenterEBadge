export {
  APP_ENVIRONMENTS,
  AUTHORITATIVE_SUPABASE_PROJECTS,
  parseAppConfig,
  publicConfigView,
  redactSecrets,
  type AppConfig,
  type AppEnvironment,
  type EnvSource
} from './env.js';

export {
  AUTHORITATIVE_SUPABASE_API_URLS,
  assertAuthoritativeIdentityDistinct,
  extractSupabaseProjectRefFromApiUrl,
  extractSupabaseProjectRefFromDatabaseUrl,
  getAuthoritativeSupabaseIdentity,
  loadAuthoritativeSupabaseIdentity,
  normalizeProjectRef,
  resolveExpectedProjectRefForEnv,
  type AuthoritativeSupabaseIdentityMap,
  type SupabaseIdentityMap
} from './supabase-identity.js';

export { AppError, toApiErrorBody, type ApiErrorCode } from './errors.js';
