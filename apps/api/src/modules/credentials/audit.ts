import type { Q } from './db.js';

export type CredentialAuditAction =
  | 'credential.issue'
  | 'credential.correct'
  | 'credential.revoke'
  | 'credential.delete'
  | 'credential.restore'
  | 'recipient.create'
  | 'recipient.update'
  | 'credential_settings.update'
  | 'credential_settings.activate'
  | 'template.publish_version'
  | 'template.archive'
  | 'legacy_conflict.resolve';

const FORBIDDEN_METADATA_KEY = /(password|token|secret|authorization|cookie|email|name|hash)/i;
const SAFE_VALUE = /^[A-Za-z0-9 ._:/@+-]{0,200}$/;

/**
 * Correlation identifiers are normalized, never dropped: unsafe characters
 * (including `@`, so a client-supplied x-request-id cannot smuggle an email
 * address) become `_`, and the value is bounded to 128 characters.
 */
export const CORRELATION_KEYS = new Set([
  'requestId',
  'credentialId',
  'recipientId',
  'templateId',
  'templateVersionId',
  'versionId',
  'conflictId',
  'certificateLayoutId',
  'syntheticRun'
]);

export function correlationId(value: unknown): string {
  const text =
    typeof value === 'string' || typeof value === 'number'
      ? String(value)
          .trim()
          .replace(/[^A-Za-z0-9._:/+-]/g, '_')
          .slice(0, 128)
      : '';
  return text || 'unavailable';
}

/**
 * Audit metadata carries identifiers, field names, and short codes only. Never
 * recipient names, email addresses, free-text reasons copied from requests, or
 * secrets: those live in staff-only domain history tables.
 */
export function safeAuditMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (CORRELATION_KEYS.has(key)) {
      out[key] = value === null ? null : correlationId(value);
      continue;
    }
    if (FORBIDDEN_METADATA_KEY.test(key)) continue;
    if (value === null || typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string' && SAFE_VALUE.test(value)) out[key] = value;
    else if (
      Array.isArray(value) &&
      value.every((v) => typeof v === 'string' && SAFE_VALUE.test(v))
    )
      out[key] = value;
  }
  return out;
}

/**
 * Writes an audit row inside the caller's transaction, so an audit record
 * exists if and only if the audited change committed (no misleading success).
 */
export async function writeAudit(
  q: Q,
  entry: {
    actorStaffId: string;
    action: CredentialAuditAction;
    entityType: 'credential' | 'recipient' | 'app_setting' | 'badge_template' | 'legacy_conflict';
    entityId: string;
    metadata: { requestId: string } & Record<string, unknown>;
  }
) {
  if (typeof entry.metadata?.requestId !== 'string' || !entry.metadata.requestId.trim()) {
    throw new Error('Audit rows require a requestId for correlation.');
  }
  await q.query(
    `insert into public.audit_logs (actor_staff_id, action, entity_type, entity_id, metadata)
     values ($1, $2, $3, $4, $5::jsonb)`,
    [
      entry.actorStaffId,
      entry.action,
      entry.entityType,
      entry.entityId,
      JSON.stringify(safeAuditMetadata(entry.metadata))
    ]
  );
}

export type CredentialEventType =
  'issued' | 'corrected' | 'revoked' | 'deleted' | 'restored' | 'legacy_conflict_resolved';

/**
 * Appends a durable domain event (transactional outbox). Later phases (bulk
 * issuance in Phase 10, award email in Phase 13) consume committed `issued`
 * events by id; nothing is delivered in Phase 5.
 */
export async function appendCredentialEvent(
  q: Q,
  event: {
    credentialId: string;
    type: CredentialEventType;
    actorStaffId: string;
    source: 'staff_api' | 'legacy_conflict_resolution';
    fromStatus?: string | null;
    toStatus?: string | null;
    revisionNumber?: number | null;
    reason?: string | null;
    requestId?: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<string> {
  const r = await q.query<{ id: string }>(
    `insert into public.credential_events
       (credential_id, event_type, from_status, to_status, revision_number, actor_staff_id, source, reason,
        request_id, metadata)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
     returning id`,
    [
      event.credentialId,
      event.type,
      event.fromStatus ?? null,
      event.toStatus ?? null,
      event.revisionNumber ?? null,
      event.actorStaffId,
      event.source,
      event.reason ?? null,
      event.requestId ? correlationId(event.requestId) : null,
      JSON.stringify(safeAuditMetadata(event.metadata ?? {}))
    ]
  );
  return r.rows[0]!.id;
}
