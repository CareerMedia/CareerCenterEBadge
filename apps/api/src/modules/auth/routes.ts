import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, type AppConfig } from '../../../../../shared/src/index.js';
import { createPublishableSupabaseClient } from '../../infra/supabase/clients.js';
import { createServiceSupabaseClient } from '../../infra/supabase/clients.js';
import { writeAuditLog } from './audit.js';
import {
  clearCsrfCookie,
  clearRecoveryPendingCookie,
  clearSessionCookies,
  readSessionCookies,
  setRecoveryPendingCookie,
  setSessionCookies
} from './cookies.js';
import { assertCsrf, clearCsrf, issueCsrfToken } from './csrf.js';
import {
  clearPasswordRecoveryRequired,
  markPasswordRecoveryRequired,
  userRequiresPasswordRecovery
} from './recovery-gate.js';
import {
  establishSessionFromPassword,
  requireStaff,
  resolveRequestAuth,
  resolveVerifiedAuthUser,
  revokeSession,
  safeReturnPath
} from './session.js';
import { activateInvitedStaff } from '../staff/service.js';
import { loadStaffProfileById } from './staff.js';
import { generateAndDeliverPasswordRecovery } from '../email/auth-mail.js';

const emailPasswordSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(1).max(256),
  returnTo: z.string().max(512).optional()
});

const recoverySchema = z.object({
  email: z.string().email().max(320)
});

const resetSchema = z.object({
  password: z.string().min(12).max(256)
});

const acceptInviteSchema = z.object({
  password: z.string().min(12).max(256)
});

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new AppError({
      message: 'Invalid request.',
      statusCode: 400,
      code: 'validation_error',
      expose: true
    });
  }
  return parsed.data;
}

export async function registerAuthRoutes(app: FastifyInstance, config: AppConfig): Promise<void> {
  app.get('/api/v1/auth/csrf', async (_request, reply) => {
    const token = issueCsrfToken(reply, config);
    return { ok: true, csrfToken: token };
  });

  app.get('/api/v1/auth/session', async (request, reply) => {
    const auth = await resolveRequestAuth(config, request, reply);
    if (!auth) {
      return reply.status(401).send({
        ok: false,
        authenticated: false,
        error: {
          code: 'unauthorized',
          message: 'Not authenticated.',
          requestId: String(request.id)
        }
      });
    }
    // Ensure CSRF cookie exists for subsequent mutations
    if (!request.cookies?.eb_csrf) issueCsrfToken(reply, config);
    return {
      ok: true,
      authenticated: true,
      staff: {
        id: auth.staff.id,
        email: auth.staff.email,
        displayName: auth.staff.displayName,
        status: auth.staff.status
      }
    };
  });

  app.post(
    '/api/v1/auth/login',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } }
    },
    async (request, reply) => {
      assertCsrf(request);
      const body = parseBody(emailPasswordSchema, request.body);
      const { session, staff } = await establishSessionFromPassword(
        config,
        body.email,
        body.password
      );
      setSessionCookies(reply, config, {
        accessToken: session.access_token,
        refreshToken: session.refresh_token,
        expiresIn: session.expires_in
      });
      clearRecoveryPendingCookie(reply, config);
      issueCsrfToken(reply, config);
      // establishSessionFromPassword already clears recovery app_metadata.
      await writeAuditLog(config, {
        actorStaffId: staff.id,
        action: 'auth.login',
        entityType: 'staff_profiles',
        entityId: staff.id,
        metadata: { email: staff.email }
      }).catch(() => undefined);

      return {
        ok: true,
        staff: {
          id: staff.id,
          email: staff.email,
          displayName: staff.displayName,
          status: staff.status
        },
        returnTo: safeReturnPath(body.returnTo, '/staff')
      };
    }
  );

  app.post('/api/v1/auth/logout', async (request, reply) => {
    assertCsrf(request);
    const { accessToken } = readSessionCookies(request);
    const auth = await resolveRequestAuth(config, request, reply, { touchCookies: false });
    await revokeSession(config, accessToken);
    clearSessionCookies(reply, config);
    clearCsrf(reply, config);
    if (auth) {
      await writeAuditLog(config, {
        actorStaffId: auth.staff.id,
        action: 'auth.logout',
        entityType: 'staff_profiles',
        entityId: auth.staff.id
      }).catch(() => undefined);
    }
    return { ok: true };
  });

  app.post(
    '/api/v1/auth/forgot-password',
    {
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } }
    },
    async (request) => {
      assertCsrf(request);
      const body = parseBody(recoverySchema, request.body);

      // Always generateLink + optional Brevo REST. Never resetPasswordForEmail (Supabase SMTP bypass).
      // Non-enumerating: identical response whether the account exists or delivery runs.
      const recovery = await generateAndDeliverPasswordRecovery(config, body.email).catch(
        () => null
      );

      await writeAuditLog(config, {
        action: 'auth.password_recovery_requested',
        metadata: {
          emailDomain: body.email.split('@')[1] ?? 'unknown',
          deliveryMode: recovery?.delivery?.transport ?? 'none',
          delivered: recovery?.delivery?.delivered === true
        }
      }).catch(() => undefined);

      return {
        ok: true,
        message:
          'If an account exists for that email, password recovery instructions have been processed.'
      };
    }
  );

  app.post(
    '/api/v1/auth/exchange',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } }
    },
    async (request, reply) => {
      assertCsrf(request);
      const body = z
        .object({
          code: z.string().min(1).max(2048).optional(),
          tokenHash: z.string().min(1).max(2048).optional(),
          type: z.enum(['invite', 'recovery', 'signup', 'email']).optional()
        })
        .safeParse(request.body);

      if (!body.success) {
        throw new AppError({
          message: 'Invalid recovery or invitation parameters.',
          statusCode: 400,
          code: 'validation_error',
          expose: true
        });
      }

      const client = createPublishableSupabaseClient(config);
      let session = null as Awaited<
        ReturnType<typeof client.auth.exchangeCodeForSession>
      >['data']['session'];

      if (body.data.code) {
        const exchanged = await client.auth.exchangeCodeForSession(body.data.code);
        if (exchanged.error || !exchanged.data.session) {
          throw new AppError({
            message: 'This link is invalid or has expired.',
            statusCode: 400,
            code: 'validation_error',
            expose: true
          });
        }
        session = exchanged.data.session;
      } else if (body.data.tokenHash && body.data.type) {
        const verified = await client.auth.verifyOtp({
          token_hash: body.data.tokenHash,
          type: body.data.type
        });
        if (verified.error || !verified.data.session) {
          throw new AppError({
            message: 'This link is invalid or has expired.',
            statusCode: 400,
            code: 'validation_error',
            expose: true
          });
        }
        session = verified.data.session;
      } else {
        throw new AppError({
          message: 'Missing authorization code.',
          statusCode: 400,
          code: 'validation_error',
          expose: true
        });
      }

      setSessionCookies(reply, config, {
        accessToken: session.access_token,
        refreshToken: session.refresh_token,
        expiresIn: session.expires_in
      });
      const isRecovery = body.data.type === 'recovery';
      if (isRecovery) {
        await markPasswordRecoveryRequired(config, session.user.id);
        setRecoveryPendingCookie(reply, config);
      } else {
        clearRecoveryPendingCookie(reply, config);
      }
      issueCsrfToken(reply, config);

      const profile = await loadStaffProfileById(config, session.user.id);
      return {
        ok: true,
        userId: session.user.id,
        email: session.user.email,
        staffStatus: profile?.status ?? null,
        requiresPasswordSetup: profile?.status === 'invited',
        requiresPasswordReset: isRecovery
      };
    }
  );

  app.post('/api/v1/auth/accept-invite', async (request, reply) => {
    assertCsrf(request);
    const verified = await resolveVerifiedAuthUser(config, request, reply, {
      clearOnFailure: false
    });
    if (!verified) {
      throw new AppError({
        message: 'Invitation session required. Open the invitation link again.',
        statusCode: 401,
        code: 'unauthorized',
        expose: true
      });
    }
    const body = parseBody(acceptInviteSchema, request.body);
    const profile = await activateInvitedStaff(config, verified.user.id, body.password);

    // Re-login with new password to ensure clean session
    const established = await establishSessionFromPassword(config, profile.email, body.password);
    setSessionCookies(reply, config, {
      accessToken: established.session.access_token,
      refreshToken: established.session.refresh_token,
      expiresIn: established.session.expires_in
    });
    issueCsrfToken(reply, config);

    return {
      ok: true,
      staff: {
        id: established.staff.id,
        email: established.staff.email,
        displayName: established.staff.displayName,
        status: established.staff.status
      }
    };
  });

  app.post('/api/v1/auth/reset-password', async (request, reply) => {
    assertCsrf(request);
    const verified = await resolveVerifiedAuthUser(config, request, reply, {
      clearOnFailure: false
    });
    if (!verified || !userRequiresPasswordRecovery(verified.user)) {
      throw new AppError({
        message: 'Recovery session required. Request a new password reset link.',
        statusCode: 401,
        code: 'unauthorized',
        expose: true
      });
    }
    const body = parseBody(resetSchema, request.body);
    const admin = createServiceSupabaseClient(config);
    const existingMeta = {
      ...((verified.user.app_metadata || {}) as Record<string, unknown>),
      password_recovery_required: false
    };
    const updated = await admin.auth.admin.updateUserById(verified.user.id, {
      password: body.password,
      app_metadata: existingMeta
    });
    if (updated.error) {
      throw new AppError({
        message: 'Unable to update password.',
        statusCode: 502,
        code: 'dependency_unavailable',
        expose: true
      });
    }

    const profile = await loadStaffProfileById(config, verified.user.id);
    if (!profile || profile.status !== 'active') {
      throw new AppError({
        message: 'Password updated, but this account is not an active staff member.',
        statusCode: 403,
        code: 'forbidden',
        expose: true
      });
    }

    const email = verified.user.email || profile.email;
    const established = await establishSessionFromPassword(config, email, body.password);
    setSessionCookies(reply, config, {
      accessToken: established.session.access_token,
      refreshToken: established.session.refresh_token,
      expiresIn: established.session.expires_in
    });
    clearRecoveryPendingCookie(reply, config);
    await clearPasswordRecoveryRequired(config, established.staff.id).catch(() => undefined);
    issueCsrfToken(reply, config);

    await writeAuditLog(config, {
      actorStaffId: established.staff.id,
      action: 'auth.password_reset',
      entityType: 'staff_profiles',
      entityId: established.staff.id
    }).catch(() => undefined);

    return { ok: true };
  });

  app.get('/api/v1/auth/me', async (request, reply) => {
    const auth = await requireStaff(config, request, reply);
    return {
      ok: true,
      staff: {
        id: auth.staff.id,
        email: auth.staff.email,
        displayName: auth.staff.displayName,
        status: auth.staff.status
      }
    };
  });

  // Silence unused import if tree-shaken oddly
  void clearCsrfCookie;
}
