/**
 * Shared credential API contracts (Phase 5). Request schemas are enforced by
 * the API with `.strict()` objects: unknown keys (including attempts to supply
 * an id, slug, status, template content, or staff attribution) are rejected.
 */
import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD.');
const zonedTimestamp = z
  .string()
  .max(40)
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/,
    'Expected ISO-8601 with an explicit offset or Z.'
  );
const reason = z.string().trim().min(3).max(1000);
const templateId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]*$/)
  .max(120);

export const expirationInputSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('template_default') }).strict(),
  z.object({ mode: z.literal('never') }).strict(),
  z.object({ mode: z.literal('date'), expiresOn: isoDate }).strict(),
  z.object({ mode: z.literal('timestamp'), expiresAt: zonedTimestamp }).strict()
]);

export const recipientResolutionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('existing'), recipientId: z.string().uuid() }).strict(),
  z.object({ mode: z.literal('create_new') }).strict(),
  z.object({ mode: z.literal('auto') }).strict()
]);

export const issueCredentialRequestSchema = z
  .object({
    templateId,
    recipientName: z.string().trim().min(1).max(200),
    recipientEmail: z.string().trim().min(3).max(320),
    recipient: recipientResolutionSchema.default({ mode: 'auto' }),
    issueDate: isoDate.optional(),
    expiration: expirationInputSchema.default({ mode: 'template_default' }),
    evidenceUrl: z.string().trim().max(2000).optional(),
    evidenceText: z.string().trim().max(5000).optional()
  })
  .strict();
export type IssueCredentialRequest = z.infer<typeof issueCredentialRequestSchema>;

export const correctionRequestSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    reason,
    changes: z
      .object({
        recipientName: z.string().trim().min(1).max(200).optional(),
        recipientEmail: z.string().trim().min(3).max(320).optional(),
        issueDate: isoDate.optional(),
        expiration: expirationInputSchema.optional(),
        evidenceUrl: z.string().trim().max(2000).optional(),
        evidenceText: z.string().trim().max(5000).optional()
      })
      .strict()
      .refine((c) => Object.keys(c).length > 0, 'At least one change is required.')
  })
  .strict();
export type CorrectionRequest = z.infer<typeof correctionRequestSchema>;

export const lifecycleRequestSchema = z
  .object({ expectedVersion: z.number().int().min(1), reason })
  .strict();

export const deleteRequestSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    reason,
    confirmId: z.string().min(1).max(128)
  })
  .strict();

export const credentialValiditySchema = z.enum([
  'valid',
  'expired',
  'revoked',
  'deleted',
  'invalid',
  'inconsistent'
]);

const csv = <T extends z.ZodType<unknown, string>>(item: T) =>
  z
    .string()
    .max(200)
    .transform((value) =>
      value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
    )
    .pipe(z.array(item).max(10));

export const registryQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(200).optional(),
    email: z.string().trim().min(3).max(320).optional(),
    templateId: templateId.optional(),
    recipientId: z.string().uuid().optional(),
    status: csv(z.enum(['valid', 'revoked', 'invalid', 'identifier_reserved'])).optional(),
    validity: csv(credentialValiditySchema).optional(),
    origin: z.enum(['legacy_v1', 'v2']).optional(),
    issuedFrom: isoDate.optional(),
    issuedTo: isoDate.optional(),
    includeDeleted: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    includeTotal: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    sort: z
      .enum(['issued_desc', 'issued_asc', 'id_asc', 'id_desc', 'name_asc', 'expires_asc'])
      .default('issued_desc'),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(600).optional()
  })
  .strict();
export type RegistryQueryInput = z.infer<typeof registryQuerySchema>;

export const verificationQuerySchema = z
  .object({
    id: z.string().max(128).optional(),
    slug: z.string().max(320).optional(),
    hash: z.string().max(64).optional()
  })
  .strict()
  .refine(
    (v) => [v.id, v.slug, v.hash].filter((x) => x !== undefined).length === 1,
    'Provide exactly one of id, slug, or hash.'
  );

export const createRecipientRequestSchema = z
  .object({
    displayName: z.string().trim().min(1).max(200),
    email: z.string().trim().min(3).max(320)
  })
  .strict();

export const updateRecipientRequestSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    displayName: z.string().trim().min(1).max(200).optional(),
    email: z.string().trim().min(3).max(320).optional()
  })
  .strict();

export const recipientListQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(200).optional(),
    email: z.string().trim().min(3).max(320).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(600).optional()
  })
  .strict();

export const credentialSettingsRequestSchema = z
  .object({
    expectedUpdatedAt: z.string().datetime().nullable(),
    settings: z
      .object({
        credentialPrefix: z.string(),
        publicSiteUrl: z.string(),
        organizationName: z.string(),
        supportEmail: z.string(),
        defaultCareerCenterUrl: z.string(),
        footerNote: z.string(),
        timezone: z.string(),
        defaultCertificateLayoutId: z.string().nullable().optional()
      })
      .strict()
  })
  .strict();

export const activateLegacySettingsRequestSchema = z
  .object({
    expectedUpdatedAt: z.string().datetime().nullable(),
    sourceSettingKey: z.string().max(80).default('legacy_v1_site_config')
  })
  .strict();

export type CredentialValidityValue = z.infer<typeof credentialValiditySchema>;
