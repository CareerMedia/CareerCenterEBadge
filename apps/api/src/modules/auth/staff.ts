import type { AppConfig } from '../../../../../shared/src/index.js';
import { AppError } from '../../../../../shared/src/index.js';
import { createServiceSupabaseClient } from '../../infra/supabase/clients.js';
import { createPgPool } from '../../infra/supabase/pool.js';

export type StaffStatus = 'invited' | 'active' | 'disabled';

export type StaffActor = {
  id: string;
  email: string;
  displayName: string;
  status: StaffStatus;
  isActive: boolean;
  authUserId: string;
};

export type StaffProfileRecord = {
  id: string;
  email: string;
  display_name: string;
  status: StaffStatus;
  is_active: boolean;
  invited_at: string | null;
  invited_by: string | null;
  activated_at: string | null;
  disabled_at: string | null;
  last_sign_in_at: string | null;
  created_at: string;
  updated_at: string;
};

export async function loadStaffProfileById(
  config: AppConfig,
  userId: string
): Promise<StaffProfileRecord | null> {
  const pool = createPgPool({ config, ephemeral: true, max: 1 });
  try {
    const result = await pool.query<StaffProfileRecord>(
      `select id, email, display_name, status, is_active, invited_at, invited_by,
              activated_at, disabled_at, last_sign_in_at, created_at, updated_at
       from public.staff_profiles
       where id = $1`,
      [userId]
    );
    return result.rows[0] ?? null;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

export function toStaffActor(profile: StaffProfileRecord): StaffActor {
  return {
    id: profile.id,
    email: profile.email,
    displayName: profile.display_name,
    status: profile.status,
    isActive: profile.is_active && profile.status === 'active',
    authUserId: profile.id
  };
}

export function assertActiveStaff(profile: StaffProfileRecord | null): StaffActor {
  if (!profile) {
    throw new AppError({
      message: 'Your account is not authorized for staff access.',
      statusCode: 403,
      code: 'forbidden',
      expose: true
    });
  }
  if (profile.status === 'invited') {
    throw new AppError({
      message: 'Your invitation has not been completed. Check your email for the setup link.',
      statusCode: 403,
      code: 'forbidden',
      expose: true
    });
  }
  if (profile.status !== 'active' || !profile.is_active) {
    throw new AppError({
      message: 'Your staff account is disabled. Contact an administrator.',
      statusCode: 403,
      code: 'forbidden',
      expose: true
    });
  }
  return toStaffActor(profile);
}

export async function touchLastSignIn(config: AppConfig, staffId: string): Promise<void> {
  const admin = createServiceSupabaseClient(config);
  await admin
    .from('staff_profiles')
    .update({ last_sign_in_at: new Date().toISOString() })
    .eq('id', staffId);
}

export async function countActiveStaff(config: AppConfig): Promise<number> {
  const pool = createPgPool({ config, ephemeral: true, max: 1 });
  try {
    const result = await pool.query<{ count: string }>(
      `select count(*)::text as count from public.staff_profiles where status = 'active'`
    );
    return Number(result.rows[0]?.count ?? 0);
  } finally {
    await pool.end().catch(() => undefined);
  }
}
