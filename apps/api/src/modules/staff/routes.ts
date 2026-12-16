import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, type AppConfig } from '../../../../../shared/src/index.js';
import { assertCsrf } from '../auth/csrf.js';
import { requireStaff } from '../auth/session.js';
import {
  cancelInvitation,
  inviteStaff,
  listStaffProfiles,
  resendInvitation,
  setStaffStatus
} from './service.js';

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

export async function registerStaffRoutes(app: FastifyInstance, config: AppConfig): Promise<void> {
  app.get('/api/v1/staff', async (request, reply) => {
    await requireStaff(config, request, reply);
    const query = z
      .object({
        q: z.string().max(200).optional(),
        status: z.enum(['invited', 'active', 'disabled', 'all']).optional()
      })
      .safeParse(request.query);
    if (!query.success) {
      throw new AppError({
        message: 'Invalid query.',
        statusCode: 400,
        code: 'validation_error',
        expose: true
      });
    }
    const rows = await listStaffProfiles(config, {
      q: query.data.q,
      status: query.data.status ?? 'all'
    });
    return {
      ok: true,
      staff: rows.map((row) => ({
        id: row.id,
        email: row.email,
        displayName: row.display_name,
        status: row.status as 'invited' | 'active' | 'disabled',
        invitedAt: row.invited_at,
        activatedAt: row.activated_at,
        disabledAt: row.disabled_at,
        lastSignInAt: row.last_sign_in_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }))
    };
  });

  app.post('/api/v1/staff/invitations', async (request, reply) => {
    assertCsrf(request);
    const auth = await requireStaff(config, request, reply);
    const body = parseBody(
      z.object({
        email: z.string().email().max(320),
        displayName: z.string().min(1).max(200)
      }),
      request.body
    );
    const result = await inviteStaff(config, auth.staff, body);
    return {
      ok: true,
      invitationSent: result.invitationSent,
      deliveryMode: result.deliveryMode,
      staff: {
        id: result.profile.id,
        email: result.profile.email,
        displayName: result.profile.display_name,
        status: result.profile.status
      }
    };
  });

  app.post('/api/v1/staff/:id/resend-invitation', async (request, reply) => {
    assertCsrf(request);
    const auth = await requireStaff(config, request, reply);
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!params.success) {
      throw new AppError({
        message: 'Invalid staff id.',
        statusCode: 400,
        code: 'validation_error',
        expose: true
      });
    }
    const result = await resendInvitation(config, auth.staff, params.data.id);
    return { ok: true, ...result };
  });

  app.post('/api/v1/staff/:id/cancel-invitation', async (request, reply) => {
    assertCsrf(request);
    const auth = await requireStaff(config, request, reply);
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!params.success) {
      throw new AppError({
        message: 'Invalid staff id.',
        statusCode: 400,
        code: 'validation_error',
        expose: true
      });
    }
    await cancelInvitation(config, auth.staff, params.data.id);
    return { ok: true };
  });

  app.post('/api/v1/staff/:id/deactivate', async (request, reply) => {
    assertCsrf(request);
    const auth = await requireStaff(config, request, reply);
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!params.success) {
      throw new AppError({
        message: 'Invalid staff id.',
        statusCode: 400,
        code: 'validation_error',
        expose: true
      });
    }
    const profile = await setStaffStatus(config, auth.staff, params.data.id, 'disabled');
    return {
      ok: true,
      staff: {
        id: profile.id,
        email: profile.email,
        displayName: profile.display_name,
        status: profile.status
      }
    };
  });

  app.post('/api/v1/staff/:id/reactivate', async (request, reply) => {
    assertCsrf(request);
    const auth = await requireStaff(config, request, reply);
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!params.success) {
      throw new AppError({
        message: 'Invalid staff id.',
        statusCode: 400,
        code: 'validation_error',
        expose: true
      });
    }
    const profile = await setStaffStatus(config, auth.staff, params.data.id, 'active');
    return {
      ok: true,
      staff: {
        id: profile.id,
        email: profile.email,
        displayName: profile.display_name,
        status: profile.status
      }
    };
  });
}
