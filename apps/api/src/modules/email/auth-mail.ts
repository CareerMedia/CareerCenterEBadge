import { AppError, type AppConfig } from '../../../../../shared/src/index.js';
import { createServiceSupabaseClient } from '../../infra/supabase/clients.js';
import { buildAuthActionUrl } from './links.js';
import { renderPasswordRecoveryEmail, renderStaffInvitationEmail } from './render.js';
import { sendTransactionalEmail, type SendEmailOptions } from './send.js';
import type { EmailDeliveryResult } from './types.js';

function redirectBase(config: AppConfig): string {
  return config.APP_BASE_URL.replace(/\/$/, '');
}

type GenerateLinkResult = {
  userId: string | null;
  actionUrl: string | null;
  errorMessage?: string;
};

async function generateInviteLink(
  config: AppConfig,
  email: string,
  displayName: string
): Promise<GenerateLinkResult> {
  const admin = createServiceSupabaseClient(config);
  const redirectTo = `${redirectBase(config)}/auth/accept-invite`;
  const listed = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
  const found = listed.data.users.find((u) => (u.email || '').toLowerCase() === email);

  if (found) {
    const link = await admin.auth.admin.generateLink({
      type: 'magiclink',
      email,
      options: { redirectTo }
    });
    if (link.error) {
      return { userId: found.id, actionUrl: null, errorMessage: link.error.message };
    }
    return {
      userId: found.id,
      actionUrl: buildAuthActionUrl(config, 'invite', link.data.properties)
    };
  }

  const link = await admin.auth.admin.generateLink({
    type: 'invite',
    email,
    options: {
      redirectTo,
      data: { display_name: displayName }
    }
  });
  if (link.error || !link.data.user) {
    return {
      userId: null,
      actionUrl: null,
      errorMessage: link.error?.message || 'invite_link_failed'
    };
  }
  return {
    userId: link.data.user.id,
    actionUrl: buildAuthActionUrl(config, 'invite', link.data.properties)
  };
}

async function regenerateInviteLink(config: AppConfig, email: string): Promise<GenerateLinkResult> {
  const admin = createServiceSupabaseClient(config);
  const redirectTo = `${redirectBase(config)}/auth/accept-invite`;
  let link = await admin.auth.admin.generateLink({
    type: 'invite',
    email,
    options: { redirectTo }
  });
  if (link.error) {
    link = await admin.auth.admin.generateLink({
      type: 'magiclink',
      email,
      options: { redirectTo }
    });
  }
  if (link.error) {
    return { userId: null, actionUrl: null, errorMessage: link.error.message };
  }
  return {
    userId: link.data.user?.id ?? null,
    actionUrl: buildAuthActionUrl(config, 'invite', link.data.properties)
  };
}

export async function createAndDeliverStaffInvitation(
  config: AppConfig,
  input: {
    email: string;
    displayName: string;
    invitedByName?: string;
    purpose: 'staff_invite' | 'staff_invite_resend';
    existingUserId?: string;
  },
  options: SendEmailOptions = {}
): Promise<{
  authUserId: string;
  delivery: EmailDeliveryResult;
  deliveryMode: string;
}> {
  const email = input.email.trim().toLowerCase();
  const generated =
    input.purpose === 'staff_invite_resend'
      ? await regenerateInviteLink(config, email)
      : await generateInviteLink(config, email, input.displayName);

  const authUserId = input.existingUserId || generated.userId;
  if (!authUserId) {
    throw new AppError({
      message: 'Unable to generate an invitation link.',
      statusCode: 502,
      code: 'dependency_unavailable',
      expose: true
    });
  }

  if (!generated.actionUrl) {
    throw new AppError({
      message: 'Unable to generate an invitation link.',
      statusCode: 502,
      code: 'dependency_unavailable',
      expose: true
    });
  }

  const rendered = renderStaffInvitationEmail(config, {
    displayName: input.displayName,
    actionUrl: generated.actionUrl,
    invitedByName: input.invitedByName
  });

  const delivery = await sendTransactionalEmail(
    config,
    {
      to: email,
      purpose: input.purpose,
      dedupeKey: `${input.purpose}:${email}`,
      ...rendered
    },
    options
  );

  // Never return or persist actionUrl.
  const deliveryMode = delivery.delivered
    ? delivery.transport === 'brevo'
      ? 'brevo_rest'
      : 'test_transport'
    : delivery.reason === 'duplicate_send_suppressed'
      ? 'duplicate_suppressed'
      : 'link_generated_email_skipped';

  if (delivery.ok === false) {
    throw new AppError({
      message: 'Unable to send the invitation email. Try again shortly.',
      statusCode: 502,
      code: 'dependency_unavailable',
      expose: true
    });
  }

  return { authUserId, delivery, deliveryMode };
}

/**
 * Password recovery: always uses generateLink (never Supabase resetPasswordForEmail).
 * Non-enumerating: callers must ignore missing-user failures and return a generic response.
 */
export async function generateAndDeliverPasswordRecovery(
  config: AppConfig,
  emailRaw: string,
  options: SendEmailOptions = {}
): Promise<{ attempted: boolean; delivery: EmailDeliveryResult | null }> {
  const email = emailRaw.trim().toLowerCase();
  const admin = createServiceSupabaseClient(config);
  const redirectTo = `${redirectBase(config)}/auth/reset-password`;

  const link = await admin.auth.admin.generateLink({
    type: 'recovery',
    email,
    options: { redirectTo }
  });

  if (link.error || !link.data.properties) {
    return { attempted: false, delivery: null };
  }

  const actionUrl = buildAuthActionUrl(config, 'recovery', link.data.properties);
  if (!actionUrl) {
    return { attempted: false, delivery: null };
  }

  const rendered = renderPasswordRecoveryEmail(config, { actionUrl });
  const delivery = await sendTransactionalEmail(
    config,
    {
      to: email,
      purpose: 'password_recovery',
      dedupeKey: `password_recovery:${email}`,
      ...rendered
    },
    options
  );

  return { attempted: true, delivery };
}
