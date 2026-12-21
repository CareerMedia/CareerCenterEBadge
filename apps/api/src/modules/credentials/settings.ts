import { z } from 'zod';
import {
  effectiveSiteConfig,
  hasConfiguredPublicUrl,
  normalizeUrl,
  slugify
} from '../migration/v1-port.js';
import { writeAudit } from './audit.js';
import { conflict, notFound, type Q } from './db.js';
import { DEFAULT_ORGANIZATION_TIMEZONE, isValidTimeZone } from './expiration.js';

export const CREDENTIAL_SETTINGS_KEY = 'credential_engine_settings';

/** Migrated V1 site configuration keys that may seed the engine settings. */
export const LEGACY_SITE_CONFIG_KEY = /^(zz_synthetic_[a-z0-9]{1,24}_)?legacy_v1_site_config$/;

async function assertLayoutExists(q: Q, layoutId: string | null) {
  if (!layoutId) return;
  const r = await q.query('select 1 from public.certificate_layouts where id = $1', [layoutId]);
  if (!r.rows.length) {
    throw conflict(
      'certificate_layout_not_found',
      'The default certificate layout does not exist.'
    );
  }
}

const httpsUrl = z
  .string()
  .trim()
  .max(300)
  .regex(/^https:\/\/[^\s/$.?#][^\s]*$/i, 'Must be an https URL.')
  .transform(normalizeUrl);

export const credentialSettingsSchema = z
  .object({
    /** V1 credentialPrefix. IDs are `${slugify(prefix).toUpperCase()}-YYYYMMDD-NNNN`. */
    credentialPrefix: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .refine((value) => /^[A-Z0-9][A-Z0-9-]*$/.test(slugify(value).toUpperCase()), {
        message: 'Prefix must contain letters or digits.'
      }),
    /** Empty string keeps V1's relative public URLs (`/badges/<slug>/`). */
    publicSiteUrl: z.union([z.literal(''), httpsUrl]),
    organizationName: z.string().trim().min(1).max(200),
    supportEmail: z
      .string()
      .trim()
      .max(320)
      .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/),
    defaultCareerCenterUrl: httpsUrl,
    footerNote: z.string().trim().max(1000),
    timezone: z.string().refine(isValidTimeZone, { message: 'Unknown IANA timezone.' }),
    /**
     * V1 global certificate template: inherited by template versions that have
     * no certificate layout of their own (V1 `getCertificateTemplateForTemplate`).
     */
    defaultCertificateLayoutId: z.string().uuid().nullable().default(null)
  })
  .strict();

export type CredentialSettings = z.infer<typeof credentialSettingsSchema>;

export type StoredCredentialSettings = {
  settings: CredentialSettings;
  updatedAt: string;
};

export async function getCredentialSettings(q: Q): Promise<StoredCredentialSettings | null> {
  const r = await q.query<{ value: unknown; updated_at: Date }>(
    'select value, updated_at from public.app_settings where key = $1',
    [CREDENTIAL_SETTINGS_KEY]
  );
  const row = r.rows[0];
  if (!row) return null;
  const parsed = credentialSettingsSchema.safeParse(row.value);
  if (!parsed.success) return null;
  return { settings: parsed.data, updatedAt: new Date(row.updated_at).toISOString() };
}

/** Issuance fails closed until settings are explicitly configured or activated. */
export async function requireCredentialSettings(q: Q): Promise<CredentialSettings> {
  const stored = await getCredentialSettings(q);
  if (!stored) {
    throw conflict(
      'credential_settings_missing',
      'Credential issuance settings are not configured. Activate the migrated V1 settings or save settings first.'
    );
  }
  return stored.settings;
}

function changedFields(before: Record<string, unknown> | null, after: Record<string, unknown>) {
  return Object.keys(after).filter((key) => !before || before[key] !== after[key]);
}

async function writeSettings(
  q: Q,
  actorStaffId: string,
  value: CredentialSettings,
  expectedUpdatedAt: string | null,
  action: 'credential_settings.update' | 'credential_settings.activate',
  metadata: { requestId: string } & Record<string, unknown>
): Promise<StoredCredentialSettings> {
  await assertLayoutExists(q, value.defaultCertificateLayoutId);
  const current = await q.query<{ value: Record<string, unknown>; updated_at: Date }>(
    'select value, updated_at from public.app_settings where key = $1 for update',
    [CREDENTIAL_SETTINGS_KEY]
  );
  const existing = current.rows[0] ?? null;
  const existingUpdatedAt = existing ? new Date(existing.updated_at).toISOString() : null;
  if (existingUpdatedAt !== expectedUpdatedAt) {
    throw conflict(
      'stale_settings',
      'Credential settings changed since they were loaded. Reload and retry.'
    );
  }
  const r = await q.query<{ updated_at: Date }>(
    `insert into public.app_settings (key, value) values ($1, $2::jsonb)
     on conflict (key) do update set value = excluded.value
     returning updated_at`,
    [CREDENTIAL_SETTINGS_KEY, JSON.stringify(value)]
  );
  await writeAudit(q, {
    actorStaffId,
    action,
    entityType: 'app_setting',
    entityId: CREDENTIAL_SETTINGS_KEY,
    metadata: { ...metadata, changedFields: changedFields(existing?.value ?? null, value) }
  });
  return { settings: value, updatedAt: new Date(r.rows[0]!.updated_at).toISOString() };
}

export async function updateCredentialSettings(
  q: Q,
  actorStaffId: string,
  value: CredentialSettings,
  expectedUpdatedAt: string | null,
  requestId: string
) {
  return writeSettings(q, actorStaffId, value, expectedUpdatedAt, 'credential_settings.update', {
    requestId
  });
}

/** Maps a migrated V1 site configuration to engine settings exactly as V1 resolves it. */
export function settingsFromLegacySiteConfig(
  blob: unknown,
  defaultCertificateLayoutId: string | null = null
): CredentialSettings {
  const site = effectiveSiteConfig(blob);
  return credentialSettingsSchema.parse({
    credentialPrefix: String(site.credentialPrefix || 'CCE'),
    publicSiteUrl: hasConfiguredPublicUrl(site) ? normalizeUrl(site.publicSiteUrl) : '',
    organizationName: String(site.organizationName ?? ''),
    supportEmail: String(site.supportEmail ?? ''),
    defaultCareerCenterUrl: String(site.defaultCareerCenterUrl ?? ''),
    footerNote: String(site.footerNote ?? ''),
    timezone: DEFAULT_ORGANIZATION_TIMEZONE,
    defaultCertificateLayoutId
  });
}

/**
 * Activates the migrated V1 settings (credential prefix, public URL, issuer
 * fallbacks) for V2 issuance. Explicit and audited; never automatic.
 */
export async function activateLegacySettings(
  q: Q,
  actorStaffId: string,
  options: { sourceSettingKey: string; expectedUpdatedAt: string | null; requestId: string }
) {
  if (!LEGACY_SITE_CONFIG_KEY.test(options.sourceSettingKey)) {
    throw conflict('legacy_settings_key_invalid', 'Unsupported legacy settings key.');
  }
  const r = await q.query<{ value: unknown }>(
    'select value from public.app_settings where key = $1',
    [options.sourceSettingKey]
  );
  if (!r.rows[0]) throw notFound('Migrated V1 site configuration was not found.');
  // The migrated V1 global certificate template (same namespace) becomes the inherited default.
  const certificateKey = options.sourceSettingKey.replace(
    /legacy_v1_site_config$/,
    'legacy_v1_certificate_default'
  );
  const certificate = await q.query<{ value: { layoutId?: unknown } }>(
    'select value from public.app_settings where key = $1',
    [certificateKey]
  );
  const legacyLayoutId = certificate.rows[0]?.value?.layoutId;
  let value: CredentialSettings;
  try {
    value = settingsFromLegacySiteConfig(
      r.rows[0].value,
      typeof legacyLayoutId === 'string' ? legacyLayoutId : null
    );
  } catch {
    throw conflict(
      'legacy_settings_invalid',
      'The migrated V1 site configuration cannot be used for issuance; save settings explicitly.'
    );
  }
  return writeSettings(
    q,
    actorStaffId,
    value,
    options.expectedUpdatedAt,
    'credential_settings.activate',
    { requestId: options.requestId, sourceSettingKey: options.sourceSettingKey }
  );
}
