/**
 * Authoritative Supabase environment → project identity mapping.
 *
 * Project references are non-secret opaque identifiers. They establish the
 * expected project identity for an APP_ENV; they are not credentials.
 *
 * Runtime environment variables must not silently override this map.
 * To change identities intentionally, update this module, review, and redeploy
 * (see engineering/ENVIRONMENT.md).
 */

export type AuthoritativeSupabaseIdentityMap = {
  readonly staging: string;
  readonly production: string;
};

/**
 * Owner-established mapping (Phase 1.1 supplemental).
 * Staging and production MUST remain distinct.
 */
export const AUTHORITATIVE_SUPABASE_PROJECTS = {
  staging: 'jyvklvmenumhirelgszb',
  production: 'zgyvplvtiqzaqvqckecu'
} as const satisfies AuthoritativeSupabaseIdentityMap;

export const AUTHORITATIVE_SUPABASE_API_URLS = {
  staging: `https://${AUTHORITATIVE_SUPABASE_PROJECTS.staging}.supabase.co`,
  production: `https://${AUTHORITATIVE_SUPABASE_PROJECTS.production}.supabase.co`
} as const;

export function getAuthoritativeSupabaseIdentity(): AuthoritativeSupabaseIdentityMap {
  return {
    staging: AUTHORITATIVE_SUPABASE_PROJECTS.staging,
    production: AUTHORITATIVE_SUPABASE_PROJECTS.production
  };
}

export function assertAuthoritativeIdentityDistinct(): void {
  const staging: string = AUTHORITATIVE_SUPABASE_PROJECTS.staging;
  const production: string = AUTHORITATIVE_SUPABASE_PROJECTS.production;
  if (staging === production) {
    throw new Error(
      'Authoritative Supabase identity map is invalid: staging and production project references must be distinct.'
    );
  }
}
