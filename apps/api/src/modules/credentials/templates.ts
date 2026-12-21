import { z } from 'zod';
import { hashCanonical } from '../migration/canonical.js';
import { normalizeBadgeTemplate } from '../migration/v1-port.js';
import { writeAudit } from './audit.js';
import { conflict, notFound, type Q } from './db.js';
import { isValidIsoDate, type ExpirationPolicy } from './expiration.js';

export const LEGACY_VERSION_SCHEMA = 'legacy-v1-template-version/1';
export const NATIVE_VERSION_SCHEMA = 'ebadges-template-version/1';

export const expirationPolicySchema: z.ZodType<ExpirationPolicy> = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('never') }).strict(),
  z
    .object({
      mode: z.literal('relative'),
      unit: z.enum(['days', 'months', 'years']),
      amount: z.number().int().min(1).max(36500)
    })
    .strict(),
  z.object({ mode: z.literal('fixed_date'), date: z.string().refine(isValidIsoDate) }).strict()
]);

export type IssuableTemplate = {
  templateId: string;
  title: string;
  versionId: string;
  versionNumber: number;
  /** V1-shaped template definition (normalized by V1 `normalizeBadgeTemplate`). */
  definition: Record<string, unknown>;
  /**
   * The version's own certificate layout, or null when the version inherits
   * the organization's default certificate layout at issuance (V1 global
   * certificate template).
   */
  layoutId: string | null;
  layoutConfig: Record<string, unknown> | null;
  expirationPolicy: ExpirationPolicy;
  provenance: 'legacy_catalog' | 'v2_published';
};

export type CertificateLayoutSource = 'template_version' | 'organization_default';

export type TemplateEligibility =
  { issuable: true; template: IssuableTemplate } | { issuable: false; reason: string };

export type TemplateJoinRow = {
  id: string;
  title: string;
  status: string;
  version_id: string | null;
  version_number: number | null;
  is_published: boolean | null;
  snapshot: Record<string, unknown> | null;
  layout_id: string | null;
  layout_config: Record<string, unknown> | null;
};

const TEMPLATE_JOIN = `
  select t.id, t.title, t.status, v.id as version_id, v.version_number, v.is_published, v.snapshot,
         l.id as layout_id, l.config as layout_config
    from public.badge_templates t
    left join public.badge_template_versions v on v.id = t.current_published_version_id
    left join public.certificate_layouts l on l.id = v.certificate_layout_id`;

export function evaluateTemplate(row: TemplateJoinRow): TemplateEligibility {
  if (row.status === 'archived') return { issuable: false, reason: 'template_archived' };
  if (row.status !== 'published') return { issuable: false, reason: 'template_not_published' };
  if (!row.version_id || !row.is_published || !row.snapshot)
    return { issuable: false, reason: 'template_version_unpublished' };
  const snapshot = row.snapshot;
  let definition: Record<string, unknown> | null = null;
  let expirationPolicy: ExpirationPolicy = { mode: 'never' };
  let provenance: IssuableTemplate['provenance'];
  if (snapshot.schema === LEGACY_VERSION_SCHEMA && snapshot.provenance === 'catalog_definition') {
    definition = snapshot.definition as Record<string, unknown>;
    provenance = 'legacy_catalog';
  } else if (snapshot.schema === NATIVE_VERSION_SCHEMA) {
    definition = snapshot.definition as Record<string, unknown>;
    const policy = expirationPolicySchema.safeParse(snapshot.expirationPolicy);
    if (!policy.success) return { issuable: false, reason: 'template_expiration_policy_invalid' };
    expirationPolicy = policy.data;
    provenance = 'v2_published';
  } else {
    // Versions reconstructed from issued credentials record what was issued, not a complete template.
    return { issuable: false, reason: 'template_version_not_issuable' };
  }
  if (!definition || typeof definition !== 'object')
    return { issuable: false, reason: 'template_version_not_issuable' };
  return {
    issuable: true,
    template: {
      templateId: row.id,
      title: row.title,
      versionId: row.version_id,
      versionNumber: Number(row.version_number),
      definition,
      layoutId: row.layout_id && row.layout_config ? row.layout_id : null,
      layoutConfig: row.layout_id && row.layout_config ? row.layout_config : null,
      expirationPolicy,
      provenance
    }
  };
}

/** Resolves the server-side template for issuance. Clients never supply template content. */
export async function resolveIssuableTemplate(q: Q, templateId: string): Promise<IssuableTemplate> {
  const r = await q.query<TemplateJoinRow>(`${TEMPLATE_JOIN} where t.id = $1 for share of t`, [
    templateId
  ]);
  if (!r.rows[0]) throw notFound('Badge template not found.');
  const result = evaluateTemplate(r.rows[0]);
  if (!result.issuable) {
    throw conflict(result.reason, 'This badge template cannot be used for issuance.');
  }
  return result.template;
}

export async function listTemplatesForIssuance(q: Q) {
  const r = await q.query<TemplateJoinRow>(`${TEMPLATE_JOIN} order by t.title, t.id limit 500`);
  return r.rows.map((row) => {
    const result = evaluateTemplate(row);
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      issuable: result.issuable,
      reason: result.issuable ? null : result.reason,
      versionId: result.issuable ? result.template.versionId : null,
      versionNumber: result.issuable ? result.template.versionNumber : null,
      expirationPolicy: result.issuable ? result.template.expirationPolicy : null,
      provenance: result.issuable ? result.template.provenance : null,
      certificateLayout: result.issuable
        ? ((result.template.layoutId
            ? 'template_version'
            : 'organization_default') as CertificateLayoutSource)
        : null,
      certificateSection: result.issuable
        ? (result.template.definition.verificationSections as { certificate?: unknown } | undefined)
            ?.certificate !== false
        : null
    };
  });
}

/**
 * Minimal publication primitive (service only; the template editor is Phase 9).
 * Publishes an immutable version with an expiration policy and makes it
 * current. `certificateLayoutId` null means the version inherits the
 * organization's default certificate layout at issuance. Idempotent by content hash.
 */
export async function publishTemplateVersion(
  q: Q,
  actorStaffId: string,
  input: {
    templateId: string;
    title: string;
    definition: Record<string, unknown>;
    expirationPolicy: ExpirationPolicy;
    certificateLayoutId: string | null;
    requestId: string;
  }
) {
  const policy = expirationPolicySchema.parse(input.expirationPolicy);
  const definition = normalizeBadgeTemplate({ ...input.definition, id: input.templateId });
  if (input.certificateLayoutId) {
    const layout = await q.query('select 1 from public.certificate_layouts where id = $1', [
      input.certificateLayoutId
    ]);
    if (!layout.rows.length) throw notFound('Certificate layout not found.');
  }
  const contentHash = hashCanonical({
    templateId: input.templateId,
    definition,
    expirationPolicy: policy,
    certificateLayoutId: input.certificateLayoutId
  });
  await q.query(
    `insert into public.badge_templates (id, title, status) values ($1, $2, 'draft')
     on conflict (id) do nothing`,
    [input.templateId, input.title]
  );
  const template = await q.query<{ status: string; current_published_version_id: string | null }>(
    'select status, current_published_version_id from public.badge_templates where id = $1 for update',
    [input.templateId]
  );
  if (template.rows[0]!.status === 'archived') {
    throw conflict('template_archived', 'Archived templates cannot publish new versions.');
  }
  const current = template.rows[0]!.current_published_version_id;
  if (current) {
    const existing = await q.query<{ snapshot: Record<string, unknown> }>(
      'select snapshot from public.badge_template_versions where id = $1',
      [current]
    );
    if (existing.rows[0]?.snapshot.contentHash === contentHash) {
      return { versionId: current, created: false };
    }
  }
  const next = await q.query<{ n: number }>(
    'select coalesce(max(version_number), 0) + 1 as n from public.badge_template_versions where template_id = $1',
    [input.templateId]
  );
  const version = await q.query<{ id: string }>(
    `insert into public.badge_template_versions
       (template_id, version_number, is_published, snapshot, certificate_layout_id, published_at)
     values ($1, $2, true, $3::jsonb, $4, now()) returning id`,
    [
      input.templateId,
      next.rows[0]!.n,
      JSON.stringify({
        schema: NATIVE_VERSION_SCHEMA,
        contentHash,
        definition,
        expirationPolicy: policy
      }),
      input.certificateLayoutId
    ]
  );
  const versionId = version.rows[0]!.id;
  await q.query(
    `update public.badge_templates set title = $2, status = 'published', current_published_version_id = $3
      where id = $1`,
    [input.templateId, input.title, versionId]
  );
  await writeAudit(q, {
    actorStaffId,
    action: 'template.publish_version',
    entityType: 'badge_template',
    entityId: input.templateId,
    metadata: { requestId: input.requestId, versionId, versionNumber: next.rows[0]!.n }
  });
  return { versionId, created: true };
}

/** Archives a template: existing credentials are unaffected; new issuance is rejected. */
export async function archiveTemplate(
  q: Q,
  actorStaffId: string,
  templateId: string,
  requestId: string
) {
  const r = await q.query(
    `update public.badge_templates set status = 'archived' where id = $1 and status <> 'archived'`,
    [templateId]
  );
  if (r.rowCount) {
    await writeAudit(q, {
      actorStaffId,
      action: 'template.archive',
      entityType: 'badge_template',
      entityId: templateId,
      metadata: { requestId }
    });
  }
  return { archived: Boolean(r.rowCount) };
}
