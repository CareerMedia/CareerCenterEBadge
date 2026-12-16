import { AppError, type AppConfig } from '../../../../../shared/src/index.js';
import { createServiceSupabaseClient } from '../../infra/supabase/clients.js';
import { createPgPool } from '../../infra/supabase/pool.js';
import { writeAuditLog } from '../auth/audit.js';
import {
  countActiveStaff,
  type StaffActor,
  type StaffProfileRecord,
  type StaffStatus
} from '../auth/staff.js';
import { createAndDeliverStaffInvitation } from '../email/auth-mail.js';

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function listStaffProfiles(
  config: AppConfig,
  options: { q?: string; status?: StaffStatus | 'all' }
): Promise<StaffProfileRecord[]> {
  const pool = createPgPool({ config, ephemeral: true, max: 1 });
  try {
    const params: unknown[] = [];
    const clauses: string[] = [];
    if (options.status && options.status !== 'all') {
      params.push(options.status);
      clauses.push(`status = $${params.length}`);
    }
    if (options.q?.trim()) {
      params.push(`%${options.q.trim().toLowerCase()}%`);
      clauses.push(
        `(lower(email) like $${params.length} or lower(display_name) like $${params.length})`
      );
    }
    const where = clauses.length ? `where ${clauses.join(' and ')}` : '';
    const result = await pool.query<StaffProfileRecord>(
      `select id, email, display_name, status, is_active, invited_at, invited_by,
              activated_at, disabled_at, last_sign_in_at, created_at, updated_at
       from public.staff_profiles
       ${where}
       order by lower(display_name) asc, email asc`,
      params
    );
    return result.rows;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

export async function inviteStaff(
  config: AppConfig,
  actor: StaffActor,
  input: { email: string; displayName: string }
): Promise<{ profile: StaffProfileRecord; invitationSent: boolean; deliveryMode: string }> {
  const email = normalizeEmail(input.email);
  const displayName = input.displayName.trim();
  if (!email || !email.includes('@')) {
    throw new AppError({
      message: 'A valid email address is required.',
      statusCode: 400,
      code: 'validation_error',
      expose: true
    });
  }
  if (!displayName) {
    throw new AppError({
      message: 'Display name is required.',
      statusCode: 400,
      code: 'validation_error',
      expose: true
    });
  }

  const admin = createServiceSupabaseClient(config);

  const existing = await admin.from('staff_profiles').select('*').eq('email', email).maybeSingle();
  if (existing.data && existing.data.status === 'active') {
    throw new AppError({
      message: 'A staff account with this email already exists.',
      statusCode: 409,
      code: 'conflict',
      expose: true
    });
  }

  // Supabase generateLink for authz; Brevo REST for delivery (never inviteUserByEmail / SMTP).
  const invited = await createAndDeliverStaffInvitation(config, {
    email,
    displayName,
    invitedByName: actor.displayName,
    purpose: 'staff_invite',
    existingUserId: existing.data?.id
  });
  const authUserId = invited.authUserId;
  const invitationSent = invited.delivery.delivered;
  const deliveryMode = invited.deliveryMode;

  const upsert = await admin
    .from('staff_profiles')
    .upsert(
      {
        id: authUserId,
        email,
        display_name: displayName,
        status: 'invited',
        invited_at: new Date().toISOString(),
        invited_by: actor.id,
        is_active: false
      },
      { onConflict: 'id' }
    )
    .select('*')
    .single();

  if (upsert.error || !upsert.data) {
    throw new AppError({
      message: 'Invitation auth user was created but the staff profile could not be saved.',
      statusCode: 500,
      code: 'internal_error',
      expose: true
    });
  }

  await writeAuditLog(config, {
    actorStaffId: actor.id,
    action: 'staff.invite',
    entityType: 'staff_profiles',
    entityId: authUserId,
    metadata: { email, deliveryMode, invitationSent }
  });

  return {
    profile: upsert.data as StaffProfileRecord,
    invitationSent,
    deliveryMode
  };
}

export async function cancelInvitation(
  config: AppConfig,
  actor: StaffActor,
  staffId: string
): Promise<void> {
  const admin = createServiceSupabaseClient(config);
  const current = await admin.from('staff_profiles').select('*').eq('id', staffId).maybeSingle();
  if (!current.data || current.data.status !== 'invited') {
    throw new AppError({
      message: 'Invitation not found or already completed.',
      statusCode: 404,
      code: 'not_found',
      expose: true
    });
  }

  await admin.from('staff_profiles').update({ status: 'disabled' }).eq('id', staffId);
  await admin.auth.admin
    .updateUserById(staffId, { ban_duration: '876000h' })
    .catch(() => undefined);

  await writeAuditLog(config, {
    actorStaffId: actor.id,
    action: 'staff.invite_cancel',
    entityType: 'staff_profiles',
    entityId: staffId,
    metadata: { email: current.data.email }
  });
}

export async function resendInvitation(
  config: AppConfig,
  actor: StaffActor,
  staffId: string
): Promise<{ invitationSent: boolean; deliveryMode: string }> {
  const admin = createServiceSupabaseClient(config);
  const current = await admin.from('staff_profiles').select('*').eq('id', staffId).maybeSingle();
  if (!current.data || current.data.status !== 'invited') {
    throw new AppError({
      message: 'Invitation not found or already completed.',
      statusCode: 404,
      code: 'not_found',
      expose: true
    });
  }

  const resent = await createAndDeliverStaffInvitation(config, {
    email: current.data.email,
    displayName: current.data.display_name,
    invitedByName: actor.displayName,
    purpose: 'staff_invite_resend',
    existingUserId: staffId
  });

  await writeAuditLog(config, {
    actorStaffId: actor.id,
    action: 'staff.invite_resend',
    entityType: 'staff_profiles',
    entityId: staffId,
    metadata: {
      deliveryMode: resent.deliveryMode,
      invitationSent: resent.delivery.delivered
    }
  });
  return {
    invitationSent: resent.delivery.delivered,
    deliveryMode: resent.deliveryMode
  };
}

export async function setStaffStatus(
  config: AppConfig,
  actor: StaffActor,
  staffId: string,
  next: 'active' | 'disabled'
): Promise<StaffProfileRecord> {
  if (staffId === actor.id && next === 'disabled') {
    throw new AppError({
      message: 'You cannot disable your own staff account.',
      statusCode: 400,
      code: 'validation_error',
      expose: true
    });
  }

  if (next === 'disabled') {
    const activeCount = await countActiveStaff(config);
    const target = await loadOne(config, staffId);
    if (target?.status === 'active' && activeCount <= 1) {
      throw new AppError({
        message: 'Cannot deactivate the last active staff account.',
        statusCode: 409,
        code: 'conflict',
        expose: true
      });
    }
  }

  const admin = createServiceSupabaseClient(config);
  const updated = await admin
    .from('staff_profiles')
    .update({
      status: next,
      is_active: next === 'active',
      disabled_at: next === 'disabled' ? new Date().toISOString() : null
    })
    .eq('id', staffId)
    .select('*')
    .single();

  if (updated.error || !updated.data) {
    const message = updated.error?.message?.includes('last active')
      ? 'Cannot deactivate the last active staff account.'
      : 'Unable to update the staff account.';
    throw new AppError({
      message,
      statusCode: 409,
      code: 'conflict',
      expose: true
    });
  }

  if (next === 'disabled') {
    await admin.auth.admin
      .updateUserById(staffId, { ban_duration: '876000h' })
      .catch(() => undefined);
  } else {
    await admin.auth.admin.updateUserById(staffId, { ban_duration: 'none' }).catch(() => undefined);
  }

  await writeAuditLog(config, {
    actorStaffId: actor.id,
    action: next === 'active' ? 'staff.reactivate' : 'staff.deactivate',
    entityType: 'staff_profiles',
    entityId: staffId,
    metadata: { email: updated.data.email }
  });

  return updated.data as StaffProfileRecord;
}

async function loadOne(config: AppConfig, id: string): Promise<StaffProfileRecord | null> {
  const admin = createServiceSupabaseClient(config);
  const result = await admin.from('staff_profiles').select('*').eq('id', id).maybeSingle();
  return (result.data as StaffProfileRecord | null) ?? null;
}

export async function activateInvitedStaff(
  config: AppConfig,
  userId: string,
  password: string
): Promise<StaffProfileRecord> {
  if (password.length < 12) {
    throw new AppError({
      message: 'Password must be at least 12 characters.',
      statusCode: 400,
      code: 'validation_error',
      expose: true
    });
  }

  const admin = createServiceSupabaseClient(config);
  const profile = await loadOne(config, userId);
  if (!profile || (profile.status !== 'invited' && profile.status !== 'active')) {
    throw new AppError({
      message: 'This invitation is invalid or has been revoked.',
      statusCode: 400,
      code: 'validation_error',
      expose: true
    });
  }

  const updatedAuth = await admin.auth.admin.updateUserById(userId, {
    password,
    email_confirm: true,
    ban_duration: 'none'
  });
  if (updatedAuth.error) {
    throw new AppError({
      message: 'Unable to set the account password.',
      statusCode: 502,
      code: 'dependency_unavailable',
      expose: true
    });
  }

  const updated = await admin
    .from('staff_profiles')
    .update({
      status: 'active',
      is_active: true,
      activated_at: new Date().toISOString()
    })
    .eq('id', userId)
    .select('*')
    .single();

  if (updated.error || !updated.data) {
    throw new AppError({
      message: 'Password was set but the staff profile could not be activated.',
      statusCode: 500,
      code: 'internal_error',
      expose: true
    });
  }

  await writeAuditLog(config, {
    actorStaffId: userId,
    action: 'staff.invite_activate',
    entityType: 'staff_profiles',
    entityId: userId,
    metadata: { email: updated.data.email }
  });

  return updated.data as StaffProfileRecord;
}
