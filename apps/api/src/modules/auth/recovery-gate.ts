import type { User } from '@supabase/supabase-js';
import type { AppConfig } from '../../../../../shared/src/index.js';
import { createServiceSupabaseClient } from '../../infra/supabase/clients.js';

/** Server-side recovery lock stored in Supabase Auth app_metadata (not client-controlled). */
export const RECOVERY_REQUIRED_META_KEY = 'password_recovery_required';

export function userRequiresPasswordRecovery(user: User | null | undefined): boolean {
  if (!user) return false;
  const meta = user.app_metadata as Record<string, unknown> | undefined;
  return meta?.[RECOVERY_REQUIRED_META_KEY] === true;
}

export async function markPasswordRecoveryRequired(
  config: AppConfig,
  userId: string
): Promise<void> {
  const admin = createServiceSupabaseClient(config);
  const existing = await admin.auth.admin.getUserById(userId);
  const current = (existing.data.user?.app_metadata || {}) as Record<string, unknown>;
  const { error } = await admin.auth.admin.updateUserById(userId, {
    app_metadata: {
      ...current,
      [RECOVERY_REQUIRED_META_KEY]: true
    }
  });
  if (error) {
    throw error;
  }
}

export async function clearPasswordRecoveryRequired(
  config: AppConfig,
  userId: string
): Promise<void> {
  const admin = createServiceSupabaseClient(config);
  const existing = await admin.auth.admin.getUserById(userId);
  const current = { ...(existing.data.user?.app_metadata || {}) } as Record<string, unknown>;
  if (current[RECOVERY_REQUIRED_META_KEY] !== true) return;
  current[RECOVERY_REQUIRED_META_KEY] = false;
  const { error } = await admin.auth.admin.updateUserById(userId, {
    app_metadata: current
  });
  if (error) {
    throw error;
  }
}
