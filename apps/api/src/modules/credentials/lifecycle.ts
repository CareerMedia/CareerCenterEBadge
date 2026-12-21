import type { PgPool } from '../../infra/supabase/pool.js';
import { appendCredentialEvent, writeAudit, type CredentialEventType } from './audit.js';
import { conflict, inTransaction, invalid, notFound, type Q } from './db.js';
import { loadCredential, type CredentialEntity } from './repository.js';

export type LifecycleAction = 'revoke' | 'delete' | 'restore';

/**
 * Persisted-status transition matrix (also enforced by the
 * `credentials_guard_update` trigger):
 *
 *   valid               -> revoked               (revoke; terminal, never reinstated)
 *   valid|revoked|invalid -> identifier_reserved (delete; id/slug stay reserved, pre_deletion_status kept)
 *   identifier_reserved -> pre_deletion_status   (restore; returns exactly the prior status,
 *                                                 so restoring never undoes a revocation)
 *
 * Everything else is rejected. Expiration is computed at read time and is not a status.
 */
export const TRANSITIONS: Record<LifecycleAction, { from: string[]; to: string | 'pre_deletion' }> =
  {
    revoke: { from: ['valid'], to: 'revoked' },
    delete: { from: ['valid', 'revoked', 'invalid'], to: 'identifier_reserved' },
    restore: { from: ['identifier_reserved'], to: 'pre_deletion' }
  };

export function assertReason(reason: unknown): string {
  const value = typeof reason === 'string' ? reason.trim() : '';
  if (value.length < 3 || value.length > 1000) {
    throw invalid('reason_required', 'A reason (3-1000 characters) is required.');
  }
  return value;
}

export function restoreTarget(c: Pick<CredentialEntity, 'preDeletionStatus' | 'legacyRecord'>) {
  if (c.preDeletionStatus) return c.preDeletionStatus;
  const legacy = c.legacyRecord?.status;
  return legacy === 'valid' || legacy === 'revoked' || legacy === 'invalid' ? legacy : null;
}

export type LifecycleOptions = {
  actorStaffId: string;
  reason: string;
  expectedVersion: number;
  requestId: string;
  source?: 'staff_api' | 'legacy_conflict_resolution';
  /** Required for deletion: must equal the credential id. */
  confirmId?: string;
  /** Migration conflict resolution supplies the V1 deletion instant. */
  deletedAt?: string;
};

/** Performs one lifecycle transition on a row-locked credential inside the caller's transaction. */
export async function transitionInTransaction(
  q: Q,
  id: string,
  action: LifecycleAction,
  options: LifecycleOptions
): Promise<{ credential: CredentialEntity; eventId: string }> {
  const reason = assertReason(options.reason);
  const current = await loadCredential(q, id, 'update');
  if (!current) throw notFound('Credential not found.');
  if (current.rowVersion !== options.expectedVersion) {
    throw conflict(
      'stale_credential',
      'The credential changed since it was loaded. Reload and retry.',
      {
        currentVersion: current.rowVersion
      }
    );
  }
  const rule = TRANSITIONS[action];
  if (!rule.from.includes(current.status)) {
    const reasonCode =
      action === 'revoke' && current.status === 'revoked'
        ? 'already_revoked'
        : action === 'delete' && current.status === 'identifier_reserved'
          ? 'already_deleted'
          : action === 'restore'
            ? 'not_deleted'
            : current.status === 'identifier_reserved'
              ? 'credential_deleted'
              : 'transition_not_allowed';
    throw conflict(reasonCode, `Cannot ${action} a credential whose status is ${current.status}.`);
  }

  let toStatus: string;
  let eventType: CredentialEventType;
  if (action === 'revoke') {
    toStatus = 'revoked';
    eventType = 'revoked';
    await q.query(
      `update public.credentials set status = 'revoked', revoked_at = now() where id = $1`,
      [id]
    );
  } else if (action === 'delete') {
    if (options.source !== 'legacy_conflict_resolution' && options.confirmId !== id) {
      throw invalid('confirmation_mismatch', 'confirmId must equal the credential id.');
    }
    toStatus = 'identifier_reserved';
    eventType = 'deleted';
    await q.query(
      `update public.credentials set status = 'identifier_reserved', deleted_at = coalesce($2::timestamptz, now())
        where id = $1`,
      [id, options.deletedAt ?? null]
    );
  } else {
    const target = restoreTarget(current);
    if (!target) {
      throw conflict(
        'restore_target_unknown',
        'The status before deletion is unknown; the credential cannot be restored automatically.'
      );
    }
    toStatus = target;
    eventType = 'restored';
    await q.query('update public.credentials set status = $2, deleted_at = null where id = $1', [
      id,
      target
    ]);
  }

  const source = options.source ?? 'staff_api';
  const eventId = await appendCredentialEvent(q, {
    credentialId: id,
    type: eventType,
    actorStaffId: options.actorStaffId,
    source,
    fromStatus: current.status,
    toStatus,
    reason,
    requestId: options.requestId
  });
  await writeAudit(q, {
    actorStaffId: options.actorStaffId,
    action: `credential.${action}`,
    entityType: 'credential',
    entityId: id,
    metadata: { requestId: options.requestId, fromStatus: current.status, toStatus, source }
  });
  const credential = await loadCredential(q, id);
  return { credential: credential!, eventId };
}

export function transitionCredential(
  pool: PgPool,
  id: string,
  action: LifecycleAction,
  options: LifecycleOptions
) {
  return inTransaction(pool, (client) => transitionInTransaction(client, id, action, options));
}

/** Credential history (events and revisions) for staff. */
export async function loadHistory(q: Q, id: string) {
  const events = await q.query(
    `select id, event_type, from_status, to_status, revision_number, actor_staff_id, source, reason, request_id,
            metadata, to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as occurred_at
       from public.credential_events where credential_id = $1 order by occurred_at, id`,
    [id]
  );
  const revisions = await q.query(
    `select revision_number, source, changed_fields, previous_state, effective_state, reason, actor_staff_id,
            request_id, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at
       from public.credential_revisions where credential_id = $1 order by revision_number`,
    [id]
  );
  return {
    events: events.rows.map((row) => ({
      id: row.id,
      type: row.event_type,
      fromStatus: row.from_status,
      toStatus: row.to_status,
      revision: row.revision_number,
      actorStaffId: row.actor_staff_id,
      source: row.source,
      reason: row.reason,
      requestId: row.request_id,
      metadata: row.metadata,
      occurredAt: row.occurred_at
    })),
    revisions: revisions.rows.map((row) => ({
      revision: row.revision_number,
      source: row.source,
      changedFields: row.changed_fields,
      previous: row.previous_state,
      effective: row.effective_state,
      reason: row.reason,
      actorStaffId: row.actor_staff_id,
      requestId: row.request_id,
      createdAt: row.created_at
    }))
  };
}
