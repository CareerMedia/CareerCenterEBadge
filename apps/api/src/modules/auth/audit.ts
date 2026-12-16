import type { AppConfig } from '../../../../../shared/src/index.js';
import { createServiceSupabaseClient } from '../../infra/supabase/clients.js';

export async function writeAuditLog(
  config: AppConfig,
  entry: {
    actorStaffId?: string | null;
    action: string;
    entityType?: string | null;
    entityId?: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  const admin = createServiceSupabaseClient(config);
  const metadata = { ...(entry.metadata ?? {}) };
  // Defense: never persist obvious secret-shaped keys or auth URL material.
  for (const key of Object.keys(metadata)) {
    if (/(password|token|secret|authorization|cookie|link|code|hash)/i.test(key)) {
      delete metadata[key];
      continue;
    }
    const value = metadata[key];
    if (
      typeof value === 'string' &&
      /(token_hash|access_token|refresh_token|[?&]code=)/i.test(value)
    ) {
      delete metadata[key];
    }
  }

  await admin.from('audit_logs').insert({
    actor_staff_id: entry.actorStaffId ?? null,
    action: entry.action,
    entity_type: entry.entityType ?? null,
    entity_id: entry.entityId ?? null,
    metadata
  });
}
