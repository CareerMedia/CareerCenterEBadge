import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import {
  activateLegacySettingsRequestSchema,
  correctionRequestSchema,
  createRecipientRequestSchema,
  credentialSettingsRequestSchema,
  deleteRequestSchema,
  issueCredentialRequestSchema,
  lifecycleRequestSchema,
  recipientListQuerySchema,
  registryQuerySchema,
  updateRecipientRequestSchema,
  verificationQuerySchema
} from '../../../../../shared/src/credentials.js';
import { AppError, type AppConfig } from '../../../../../shared/src/index.js';
import { assertCsrf } from '../auth/csrf.js';
import { requireStaff } from '../auth/session.js';
import { correctCredential } from './corrections.js';
import { inReadTransaction, inTransaction, invalid, notFound, requirePool } from './db.js';
import { issueCredential } from './issuance.js';
import { loadHistory, transitionCredential } from './lifecycle.js';
import { listCredentials } from './registry.js';
import { createRecipient, getRecipient, listRecipients, updateRecipient } from './recipients.js';
import { loadArtifacts, loadCredential } from './repository.js';
import {
  activateLegacySettings,
  credentialSettingsSchema,
  getCredentialSettings,
  updateCredentialSettings
} from './settings.js';
import { listTemplatesForIssuance } from './templates.js';
import { HASH_LOOKUP, ID_LOOKUP, SLUG_LOOKUP, verifyCredential } from './verification.js';
import { toInternalView } from './views.js';

function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input ?? {});
  if (!parsed.success) {
    throw new AppError({
      message: 'Invalid request.',
      statusCode: 400,
      code: 'validation_error',
      expose: true,
      details: {
        issues: parsed.error.issues.slice(0, 10).map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code
        }))
      }
    });
  }
  return parsed.data;
}

const credentialIdParam = (request: FastifyRequest) => {
  const id = (request.params as { id?: unknown }).id;
  if (typeof id !== 'string' || !ID_LOOKUP.test(id)) {
    throw invalid('credential_id_invalid', 'Invalid credential id.');
  }
  return id;
};

const uuidParam = (request: FastifyRequest) => {
  const id = (request.params as { id?: unknown }).id;
  if (
    typeof id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  ) {
    throw invalid('recipient_id_invalid', 'Invalid recipient id.');
  }
  return id;
};

/**
 * Versioned, authenticated staff credential API. Every route requires an
 * active staff session; every mutation additionally requires the
 * double-submit CSRF token. No route is public (public verification and
 * artifact routes are Phase 12) and `/api/public/issue` stays disabled.
 */
export async function registerCredentialRoutes(app: FastifyInstance, config: AppConfig) {
  const pool = () => requirePool(config);

  // ------------------------------------------------------------- issuance
  app.post('/api/v1/credentials', async (request, reply) => {
    assertCsrf(request);
    const auth = await requireStaff(config, request, reply);
    const body = parse(issueCredentialRequestSchema, request.body);
    const result = await issueCredential(
      pool(),
      { staffId: auth.staff.id },
      body,
      String(request.headers['idempotency-key'] ?? ''),
      request.id
    );
    reply.code(result.replayed ? 200 : 201);
    return {
      ok: true,
      replayed: result.replayed,
      recipientCreated: result.recipientCreated,
      credential: toInternalView(result.credential)
    };
  });

  app.get('/api/v1/issuance/templates', async (request, reply) => {
    await requireStaff(config, request, reply);
    const templates = await inReadTransaction(pool(), (q) => listTemplatesForIssuance(q));
    return { ok: true, templates };
  });

  // ------------------------------------------------------------- registry
  app.get('/api/v1/credentials', async (request, reply) => {
    await requireStaff(config, request, reply);
    const query = parse(registryQuerySchema, request.query);
    const result = await inReadTransaction(pool(), (q) => listCredentials(q, query));
    return { ok: true, ...result };
  });

  app.get('/api/v1/credentials/:id', async (request, reply) => {
    await requireStaff(config, request, reply);
    const id = credentialIdParam(request);
    const credential = await inReadTransaction(pool(), (q) => loadCredential(q, id));
    if (!credential) throw notFound('Credential not found.');
    return { ok: true, credential: toInternalView(credential) };
  });

  app.get('/api/v1/credentials/:id/history', async (request, reply) => {
    await requireStaff(config, request, reply);
    const id = credentialIdParam(request);
    const history = await inReadTransaction(pool(), async (q) => {
      if (!(await loadCredential(q, id))) throw notFound('Credential not found.');
      return loadHistory(q, id);
    });
    return { ok: true, ...history };
  });

  app.get('/api/v1/credentials/:id/artifacts', async (request, reply) => {
    await requireStaff(config, request, reply);
    const id = credentialIdParam(request);
    const artifacts = await inReadTransaction(pool(), async (q) => {
      if (!(await loadCredential(q, id))) throw notFound('Credential not found.');
      return loadArtifacts(q, id);
    });
    return { ok: true, artifacts };
  });

  // ------------------------------------------------------------ lifecycle
  app.post('/api/v1/credentials/:id/corrections', async (request, reply) => {
    assertCsrf(request);
    const auth = await requireStaff(config, request, reply);
    const id = credentialIdParam(request);
    const body = parse(correctionRequestSchema, request.body);
    const result = await correctCredential(pool(), id, body.changes, {
      actorStaffId: auth.staff.id,
      reason: body.reason,
      expectedVersion: body.expectedVersion,
      requestId: request.id
    });
    return {
      ok: true,
      revision: result.revision,
      changedFields: result.changedFields,
      credential: toInternalView(result.credential)
    };
  });

  for (const action of ['revoke', 'restore'] as const) {
    app.post(`/api/v1/credentials/:id/${action}`, async (request, reply) => {
      assertCsrf(request);
      const auth = await requireStaff(config, request, reply);
      const id = credentialIdParam(request);
      const body = parse(lifecycleRequestSchema, request.body);
      const result = await transitionCredential(pool(), id, action, {
        actorStaffId: auth.staff.id,
        reason: body.reason,
        expectedVersion: body.expectedVersion,
        requestId: request.id
      });
      return { ok: true, credential: toInternalView(result.credential) };
    });
  }

  app.post('/api/v1/credentials/:id/delete', async (request, reply) => {
    assertCsrf(request);
    const auth = await requireStaff(config, request, reply);
    const id = credentialIdParam(request);
    const body = parse(deleteRequestSchema, request.body);
    const result = await transitionCredential(pool(), id, 'delete', {
      actorStaffId: auth.staff.id,
      reason: body.reason,
      expectedVersion: body.expectedVersion,
      confirmId: body.confirmId,
      requestId: request.id
    });
    return { ok: true, credential: toInternalView(result.credential) };
  });

  // --------------------------------------------------------- verification
  app.get('/api/v1/verification', async (request, reply) => {
    await requireStaff(config, request, reply);
    const query = parse(verificationQuerySchema, request.query);
    const lookup =
      query.id !== undefined
        ? ({ by: 'id', value: query.id } as const)
        : query.slug !== undefined
          ? ({ by: 'slug', value: query.slug } as const)
          : ({ by: 'hash', value: query.hash! } as const);
    const pattern =
      lookup.by === 'id' ? ID_LOOKUP : lookup.by === 'slug' ? SLUG_LOOKUP : HASH_LOOKUP;
    if (!pattern.test(lookup.value)) {
      throw invalid('lookup_malformed', `The ${lookup.by} is malformed.`);
    }
    const verification = await inReadTransaction(pool(), (q) => verifyCredential(q, lookup));
    return { ok: true, verification };
  });

  // ----------------------------------------------------------- recipients
  app.get('/api/v1/recipients', async (request, reply) => {
    await requireStaff(config, request, reply);
    const query = parse(recipientListQuerySchema, request.query);
    let cursor: { name: string; id: string } | undefined;
    if (query.cursor) {
      try {
        cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
        if (typeof cursor?.name !== 'string' || typeof cursor.id !== 'string') throw 0;
      } catch {
        throw invalid('cursor_invalid', 'The pagination cursor is invalid.');
      }
    }
    const result = await inReadTransaction(pool(), (q) =>
      listRecipients(q, { q: query.q, email: query.email, limit: query.limit, cursor })
    );
    return {
      ok: true,
      recipients: result.recipients,
      nextCursor: result.nextCursor
        ? Buffer.from(JSON.stringify(result.nextCursor), 'utf8').toString('base64url')
        : null
    };
  });

  app.post('/api/v1/recipients', async (request, reply) => {
    assertCsrf(request);
    const auth = await requireStaff(config, request, reply);
    const body = parse(createRecipientRequestSchema, request.body);
    const recipient = await inTransaction(pool(), (q) =>
      createRecipient(q, auth.staff.id, body, request.id)
    );
    reply.code(201);
    return { ok: true, recipient };
  });

  app.get('/api/v1/recipients/:id', async (request, reply) => {
    await requireStaff(config, request, reply);
    const id = uuidParam(request);
    const recipient = await inReadTransaction(pool(), (q) => getRecipient(q, id));
    if (!recipient) throw notFound('Recipient not found.');
    return { ok: true, recipient };
  });

  app.patch('/api/v1/recipients/:id', async (request, reply) => {
    assertCsrf(request);
    const auth = await requireStaff(config, request, reply);
    const id = uuidParam(request);
    const body = parse(updateRecipientRequestSchema, request.body);
    const recipient = await inTransaction(pool(), (q) =>
      updateRecipient(
        q,
        auth.staff.id,
        id,
        { displayName: body.displayName, email: body.email },
        body.expectedVersion,
        request.id
      )
    );
    return { ok: true, recipient };
  });

  app.get('/api/v1/recipients/:id/credentials', async (request, reply) => {
    await requireStaff(config, request, reply);
    const id = uuidParam(request);
    const query = parse(registryQuerySchema, { ...(request.query as object), recipientId: id });
    const result = await inReadTransaction(pool(), async (q) => {
      if (!(await getRecipient(q, id))) throw notFound('Recipient not found.');
      return listCredentials(q, query);
    });
    return { ok: true, ...result };
  });

  // ------------------------------------------------------------- settings
  app.get('/api/v1/credential-settings', async (request, reply) => {
    await requireStaff(config, request, reply);
    const stored = await inReadTransaction(pool(), (q) => getCredentialSettings(q));
    return {
      ok: true,
      configured: Boolean(stored),
      settings: stored?.settings ?? null,
      updatedAt: stored?.updatedAt ?? null
    };
  });

  app.put('/api/v1/credential-settings', async (request, reply) => {
    assertCsrf(request);
    const auth = await requireStaff(config, request, reply);
    const body = parse(credentialSettingsRequestSchema, request.body);
    const settings = parse(credentialSettingsSchema, body.settings);
    const stored = await inTransaction(pool(), (q) =>
      updateCredentialSettings(q, auth.staff.id, settings, body.expectedUpdatedAt, request.id)
    );
    return { ok: true, configured: true, ...stored };
  });

  app.post('/api/v1/credential-settings/activate-legacy', async (request, reply) => {
    assertCsrf(request);
    const auth = await requireStaff(config, request, reply);
    const body = parse(activateLegacySettingsRequestSchema, request.body);
    const stored = await inTransaction(pool(), (q) =>
      activateLegacySettings(q, auth.staff.id, {
        sourceSettingKey: body.sourceSettingKey,
        expectedUpdatedAt: body.expectedUpdatedAt,
        requestId: request.id
      })
    );
    return { ok: true, configured: true, ...stored };
  });
}
