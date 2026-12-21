/**
 * Hosted staging certification of the Phase 5 credential engine.
 *
 * Run only via `npm run test:credentials-staging`. Uses the authoritative
 * staging project with verified TLS, ZZP5-prefixed synthetic credentials,
 * `@p5.example.invalid` recipients, temporary staff users, and temporary
 * credential settings that are restored afterwards. Retained synthetic
 * templates (`zz-synthetic-p5-*`) are published idempotently. Never touches
 * production, real records, email delivery, or GitHub.
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createClient } from '@supabase/supabase-js';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AppError,
  AUTHORITATIVE_SUPABASE_PROJECTS,
  parseAppConfig,
  type AppConfig
} from '../../../shared/src/index.js';
import { buildApp } from '../src/app.js';
import {
  createPublishableSupabaseClient,
  createServiceSupabaseClient
} from '../src/infra/supabase/index.js';
import { closeSharedPgPool, createPgPool, type PgPool } from '../src/infra/supabase/pool.js';
import { correctCredential } from '../src/modules/credentials/corrections.js';
import { inReadTransaction, inTransaction } from '../src/modules/credentials/db.js';
import {
  addDays,
  dateExpiration,
  dateExpirationInstant,
  DEFAULT_ORGANIZATION_TIMEZONE
} from '../src/modules/credentials/expiration.js';
import { issueCredential, type IssueCredentialInput } from '../src/modules/credentials/issuance.js';
import { loadHistory, transitionCredential } from '../src/modules/credentials/lifecycle.js';
import { buildIssueRecord } from '../src/modules/credentials/records.js';
import {
  buildRegistryPageSql,
  listCredentials,
  REGISTRY_SORTS,
  type RegistryQuery
} from '../src/modules/credentials/registry.js';
import { loadArtifacts, loadCredential } from '../src/modules/credentials/repository.js';
import {
  CREDENTIAL_SETTINGS_KEY,
  updateCredentialSettings,
  type CredentialSettings
} from '../src/modules/credentials/settings.js';
import { archiveTemplate, publishTemplateVersion } from '../src/modules/credentials/templates.js';
import { computeValidity, type CredentialValidity } from '../src/modules/credentials/validity.js';
import { toPublicVerification, verifyCredential } from '../src/modules/credentials/verification.js';
import { applyMigrationPlan } from '../src/modules/migration/apply.js';
import { sha256Hex } from '../src/modules/migration/canonical.js';
import {
  applyResolutionPlan,
  RESOLUTION_FORMAT,
  reviewConflicts
} from '../src/modules/migration/conflicts.js';
import type { PgStorageDestination } from '../src/modules/migration/destination-pg.js';
import { openVerifiedDestination, verifyMigrationTarget } from '../src/modules/migration/guard.js';
import { reconcile } from '../src/modules/migration/verify.js';
import {
  cleanupTempDirs,
  editBadges,
  prepareFixture,
  type PreparedFixture
} from './migration-helpers.js';

if (process.env.V2_CREDENTIALS_STAGING !== '1') {
  throw new Error('credentials.staging.test.ts must be run via npm run test:credentials-staging.');
}

const STAGING = AUTHORITATIVE_SUPABASE_PROJECTS.staging;
const PROTECTED_STAFF = '9cd1060a-29b9-40b4-b205-5ec2fb288206';
const PROTECTED_DISABLED = 'bb152464-31f5-485c-8f33-d048af1eed8e';
const RUN = Date.now().toString(36).toUpperCase();
const PREFIX = 'ZZP5';
const EMAIL_DOMAIN = 'p5.example.invalid';
const MIGRATION_NS = `ZZP5M${RUN}`.slice(0, 26);
const T_STANDARD = 'zz-synthetic-p5-standard';
const T_EXPIRING = 'zz-synthetic-p5-expiring';
const T_ARCHIVED = 'zz-synthetic-p5-archived';
const T_DRAFT = 'zz-synthetic-p5-draft';
const T_INHERIT = 'zz-synthetic-p5-inherit-badge-only';
const LAYOUT_NAME = 'zz-synthetic-p5-layout';
const DEFAULT_LAYOUT_NAME = 'zz-synthetic-p5-default-layout';
const DEFAULT_LAYOUT_CONFIG = {
  backgroundImage: 'assets/certificates/zz-synthetic-p5-default.png',
  titleText: 'ZZ Synthetic Default Certificate'
};
const LA = DEFAULT_ORGANIZATION_TIMEZONE;
const PASSWORD = `Phase5-Test-${RUN}-Aa1!`;
const REPORT_DIR = path.resolve(import.meta.dirname, '../../../.migration-work');

const TEST_SETTINGS: CredentialSettings = {
  credentialPrefix: PREFIX,
  publicSiteUrl: 'https://example.invalid/ebadges',
  organizationName: 'Synthetic Phase 5 Career Center',
  supportEmail: `support@${EMAIL_DOMAIN}`,
  defaultCareerCenterUrl: 'https://example.invalid/career',
  footerNote: 'Synthetic Phase 5 certification data.',
  timezone: LA,
  defaultCertificateLayoutId: null
};

const definition = (title: string) => ({
  title,
  description: `${title} synthetic description.`,
  publicSummary: `${title} synthetic summary.`,
  meaning: 'Synthetic meaning.',
  criteria: 'Synthetic criteria.',
  issuerName: 'Synthetic Phase 5 Career Center',
  issuerOrganization: 'Synthetic University',
  issuerWebsite: 'https://example.invalid/career',
  careerCenterUrl: 'https://example.invalid/career',
  badgeImage: 'assets/badges/zz-synthetic-p5.png',
  certificateBackground: 'assets/certificates/zz-synthetic-p5.png',
  skills: 'Synthesis, Verification'
});

type Staff = { id: string; email: string };

let config: AppConfig;
let pool: PgPool;
let poolB: PgPool;
let destination: PgStorageDestination | null = null;
let migrationFixture: PreparedFixture | null = null;
const staff: Record<'active' | 'invited' | 'disabled' | 'revocable' | 'noProfile', Staff> =
  {} as never;
let previousSettings: { value: unknown; updated_at: Date } | null = null;
let settingsCaptured = false;
let protectedBefore = '';
let schemaMetaBefore = '';
let standardVersionId = '';
let layoutId = '';
let defaultLayoutId = '';
const perf: Record<string, unknown> = {};

const email = (label: string) => `${label.toLowerCase()}.${RUN.toLowerCase()}@${EMAIL_DOMAIN}`;
const key = (label: string) => `zzp5-${RUN}-${label}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 128);
const actor = () => ({ staffId: staff.active.id });
const reasonOf = (error: unknown) =>
  error instanceof AppError
    ? (error.details as { reason?: string } | undefined)?.reason
    : undefined;

const contention = { retries: 0 };

/** Client behavior the API documents for `concurrent_update` (409, retryable). */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (reasonOf(error) !== 'concurrent_update' || attempt >= 8) throw error;
      contention.retries += 1;
      await new Promise((resolve) =>
        setTimeout(resolve, 150 * (attempt + 1) + Math.random() * 150)
      );
    }
  }
}

async function expectAppError(promise: Promise<unknown>, statusCode: number, reason?: string) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(AppError);
  expect((error as AppError).statusCode).toBe(statusCode);
  if (reason) expect(reasonOf(error)).toBe(reason);
}

function issue(
  label: string,
  overrides: Partial<IssueCredentialInput> = {},
  idempotencyKey = key(label)
) {
  return issueCredential(
    pool,
    actor(),
    {
      templateId: T_STANDARD,
      recipientName: `Synthetic ${label}`,
      recipientEmail: email(label),
      recipient: { mode: 'auto' },
      expiration: { mode: 'template_default' },
      ...overrides
    },
    idempotencyKey,
    `zzp5-test-${label}`
  );
}

const one = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) =>
  (await pool.query(sql, values)).rows[0] as T;

const protectedState = async () =>
  sha256Hex(
    JSON.stringify(
      (
        await pool.query(
          `select u.id, u.email_confirmed_at is not null as confirmed, u.banned_until, u.updated_at, to_jsonb(p) as profile
           from auth.users u left join public.staff_profiles p on p.id = u.id
          where u.id = any($1::uuid[]) order by u.id`,
          [[PROTECTED_STAFF, PROTECTED_DISABLED]]
        )
      ).rows
    )
  );

async function cleanupSynthetic() {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const creds = await client.query<{ recipient_id: string | null }>(
      `delete from public.credentials where id like $1 returning recipient_id`,
      [`${PREFIX}-%`]
    );
    await client.query(
      `delete from public.credential_identifier_reservations where credential_id like $1`,
      [`${PREFIX}-%`]
    );
    await client.query(`delete from public.credential_identifier_counters where stem like $1`, [
      `${PREFIX}-%`
    ]);
    const recipients = await client.query<{ id: string }>(
      `delete from public.recipients r
        where r.email_normalized like $1
          and not exists (select 1 from public.credentials c where c.recipient_id = r.id)
        returning id`,
      [`%@${EMAIL_DOMAIN}`]
    );
    const temporaryStaff = Object.values(staff).map((s) => s.id);
    await client.query(
      `delete from public.audit_logs
        where (entity_type = 'credential' and entity_id like $1)
           or (entity_type = 'recipient' and entity_id = any($2::text[]))
           or (entity_type = 'app_setting' and entity_id = $3 and actor_staff_id = any($4::uuid[]))`,
      [`${PREFIX}-%`, recipients.rows.map((r) => r.id), CREDENTIAL_SETTINGS_KEY, temporaryStaff]
    );
    await client.query('commit');
    return { credentials: creds.rowCount ?? 0, recipients: recipients.rowCount ?? 0 };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function createStaffUser(
  label: keyof typeof staff,
  status: 'active' | 'invited' | 'disabled' | null
) {
  const admin = createServiceSupabaseClient(config);
  const address = `phase5.${label.toLowerCase()}.${RUN.toLowerCase()}@example.invalid`;
  const created = await admin.auth.admin.createUser({
    email: address,
    password: PASSWORD,
    email_confirm: true
  });
  if (created.error || !created.data.user)
    throw new Error(created.error?.message || 'createUser failed');
  staff[label] = { id: created.data.user.id, email: address };
  if (status) {
    const now = new Date().toISOString();
    const row = await admin.from('staff_profiles').upsert(
      {
        id: created.data.user.id,
        email: address,
        display_name: `Phase5 ${label}`,
        status,
        is_active: status === 'active',
        ...(status === 'active' ? { activated_at: now } : {}),
        ...(status === 'invited' ? { invited_at: now } : {}),
        ...(status === 'disabled' ? { disabled_at: now } : {})
      },
      { onConflict: 'id' }
    );
    if (row.error) throw new Error(row.error.message);
  }
}

async function ensureTemplates() {
  let layout = await one<{ id: string } | undefined>(
    'select id from public.certificate_layouts where name = $1 order by created_at limit 1',
    [LAYOUT_NAME]
  );
  if (!layout) {
    layout = await one<{ id: string }>(
      `insert into public.certificate_layouts (name, config) values ($1, '{}'::jsonb) returning id`,
      [LAYOUT_NAME]
    );
  }
  layoutId = layout.id;
  let defaultLayout = await one<{ id: string } | undefined>(
    'select id from public.certificate_layouts where name = $1 order by created_at limit 1',
    [DEFAULT_LAYOUT_NAME]
  );
  if (!defaultLayout) {
    defaultLayout = await one<{ id: string }>(
      `insert into public.certificate_layouts (name, config) values ($1, $2::jsonb) returning id`,
      [DEFAULT_LAYOUT_NAME, JSON.stringify(DEFAULT_LAYOUT_CONFIG)]
    );
  }
  defaultLayoutId = defaultLayout.id;
  const publish = (
    templateId: string,
    title: string,
    expirationPolicy: Parameters<typeof publishTemplateVersion>[2]['expirationPolicy'],
    certificateLayoutId: string | null = layout!.id,
    extra: Record<string, unknown> = {}
  ) =>
    inTransaction(pool, (q) =>
      publishTemplateVersion(q, staff.active.id, {
        templateId,
        title,
        definition: { ...definition(title), ...extra },
        expirationPolicy,
        certificateLayoutId,
        requestId: `zzp5-setup-${RUN}`
      })
    );
  // Badge-only presentation (V1 `verificationSections.certificate = false`) with
  // no layout of its own: inherits the organization default certificate layout.
  await publish(T_INHERIT, 'ZZ Synthetic P5 Inherit Badge Only', { mode: 'never' }, null, {
    verificationSections: { certificate: false }
  });
  standardVersionId = (await publish(T_STANDARD, 'ZZ Synthetic P5 Standard', { mode: 'never' }))
    .versionId;
  await publish(T_EXPIRING, 'ZZ Synthetic P5 Expiring', {
    mode: 'relative',
    unit: 'months',
    amount: 12
  });
  const archived = await one<{ status: string } | undefined>(
    'select status from public.badge_templates where id = $1',
    [T_ARCHIVED]
  );
  if (archived?.status !== 'archived') {
    await publish(T_ARCHIVED, 'ZZ Synthetic P5 Archived', { mode: 'never' });
    await inTransaction(pool, (q) =>
      archiveTemplate(q, staff.active.id, T_ARCHIVED, `zzp5-setup-${RUN}`)
    );
  }
  await pool.query(
    `insert into public.badge_templates (id, title, status) values ($1, 'ZZ Synthetic P5 Draft', 'draft')
     on conflict (id) do nothing`,
    [T_DRAFT]
  );
}

beforeAll(async () => {
  delete process.env.DATABASE_SSL_REJECT_UNAUTHORIZED;
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  config = parseAppConfig(process.env);
  if (config.supabaseProjectRef !== STAGING)
    throw new Error('Refusing: not the authoritative staging project.');
  if (config.APP_ENV === 'production') throw new Error('Refusing: APP_ENV=production.');
  expect(config.EMAIL_DELIVERY_ENABLED).toBe(false);
  // The staging session pooler admits 15 clients in total (app pool included).
  pool = createPgPool({ config, max: 6, ephemeral: true, connectionTimeoutMillis: 60_000 });
  poolB = createPgPool({ config, max: 4, ephemeral: true, connectionTimeoutMillis: 60_000 });
  const probe = await pool.connect();
  const socket = (
    probe as unknown as { connection: { stream: { encrypted?: boolean; authorized?: boolean } } }
  ).connection.stream;
  probe.release();
  expect({ encrypted: socket.encrypted, authorized: socket.authorized }).toEqual({
    encrypted: true,
    authorized: true
  });
  protectedBefore = await protectedState();
  schemaMetaBefore = JSON.stringify(
    (await pool.query('select * from public.app_schema_meta order by 1')).rows
  );

  await createStaffUser('active', 'active');
  await createStaffUser('invited', 'invited');
  await createStaffUser('disabled', 'disabled');
  await createStaffUser('revocable', 'active');
  await createStaffUser('noProfile', null);
  await cleanupSynthetic();

  previousSettings =
    (await one<{ value: unknown; updated_at: Date } | undefined>(
      'select value, updated_at from public.app_settings where key = $1',
      [CREDENTIAL_SETTINGS_KEY]
    )) ?? null;
  settingsCaptured = true;
  await inTransaction(pool, (q) =>
    updateCredentialSettings(
      q,
      staff.active.id,
      TEST_SETTINGS,
      previousSettings ? new Date(previousSettings.updated_at).toISOString() : null,
      `zzp5-setup-${RUN}`
    )
  );
  await ensureTemplates();
}, 240_000);

afterAll(async () => {
  const errors: unknown[] = [];
  const attempt = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  };
  if (destination) {
    await attempt(() => destination!.cleanupSyntheticNamespace(MIGRATION_NS));
  }
  await attempt(cleanupSynthetic);
  await attempt(async () => {
    if (!settingsCaptured) return;
    if (previousSettings) {
      await pool.query('update public.app_settings set value = $2::jsonb where key = $1', [
        CREDENTIAL_SETTINGS_KEY,
        JSON.stringify(previousSettings.value)
      ]);
    } else {
      await pool.query('delete from public.app_settings where key = $1', [CREDENTIAL_SETTINGS_KEY]);
    }
  });
  await attempt(async () => {
    const admin = createServiceSupabaseClient(config);
    for (const user of Object.values(staff)) {
      await admin.from('staff_profiles').delete().eq('id', user.id);
      await admin.auth.admin.deleteUser(user.id);
    }
  });
  await attempt(async () => {
    const leftovers = await one(
      `select (select count(*) from public.credentials where id like $1 or id like $2) as creds,
              (select count(*) from public.recipients where email_normalized like $3) as recipients,
              (select count(*) from public.credential_identifier_counters where stem like $1) as counters,
              (select count(*) from public.credential_identifier_reservations where credential_id like $1 or credential_id like $2) as reservations,
              (select count(*) from public.legacy_conflict_resolutions where synthetic_namespace = $4) as resolutions,
              (select count(*) from public.audit_logs
                where entity_id like $1 or entity_id like $2 or metadata ->> 'syntheticRun' = $4) as audit`,
      [`${PREFIX}-%`, `${MIGRATION_NS}%`, `%@${EMAIL_DOMAIN}`, MIGRATION_NS]
    );
    perf.cleanupLeftovers = leftovers;
    expect(leftovers).toEqual({
      creds: '0',
      recipients: '0',
      counters: '0',
      reservations: '0',
      resolutions: '0',
      audit: '0'
    });
    if (protectedBefore) expect(await protectedState()).toBe(protectedBefore);
    if (schemaMetaBefore) {
      expect(
        JSON.stringify((await pool.query('select * from public.app_schema_meta order by 1')).rows)
      ).toBe(schemaMetaBefore);
    }
  });
  await attempt(async () => {
    perf.retryableConflictRetriesTotal = contention.retries;
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(REPORT_DIR, 'p5-hosted-measurements.json'),
      `${JSON.stringify(perf, null, 2)}\n`
    );
  });
  cleanupTempDirs();
  await destination?.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await poolB.end().catch(() => undefined);
  await closeSharedPgPool().catch(() => undefined);
  if (errors.length) throw errors[0];
}, 240_000);

// ----------------------------------------------------------------------------
describe('issuance', () => {
  it('issues from the current published version with V1-format ids, snapshots, artifacts, event, and audit', async () => {
    const result = await issue('basic', { evidenceUrl: 'https://example.invalid/evidence/1' });
    const c = result.credential;
    expect(result.replayed).toBe(false);
    expect(result.recipientCreated).toBe(true);
    expect(c.id).toMatch(/^ZZP5-\d{8}-\d{4}$/);
    expect(c.slug).toBe(`synthetic-basic-zz-synthetic-p5-standard-${c.id.toLowerCase()}`);
    expect(c.publicPath).toBe(`/badges/${c.slug}/`);
    expect(c.templateVersionId).toBe(standardVersionId);
    expect(c.status).toBe('valid');
    expect(c.validity).toBe('valid');
    expect(c.expiration).toEqual({
      kind: 'none',
      expiresOn: null,
      expiresAt: null,
      timezone: null
    });
    expect(c.issuedByStaffId).toBe(staff.active.id);
    expect(c.originalVerificationHash).toMatch(/^[a-f0-9]{64}$/);
    expect(c.currentVerificationHash).toBe(c.originalVerificationHash);
    expect(c.recipientSnapshot).toEqual({
      awardeeName: 'Synthetic basic',
      awardeeEmail: email('basic')
    });
    expect(c.templateSnapshot.badgeTitle).toBe('ZZ Synthetic P5 Standard');

    const artifacts = await inReadTransaction(pool, (q) => loadArtifacts(q, c.id));
    expect(artifacts.map((a) => [a.kind, a.origin, a.credentialRevision])).toEqual([
      ['credential_json', 'v2_generated', 0],
      ['details_json', 'v2_generated', 0],
      ['open_badge_json', 'v2_generated', 0]
    ]);
    for (const artifact of artifacts)
      expect(JSON.stringify(artifact.content)).not.toContain(email('basic'));

    const events = await pool.query(
      'select event_type, actor_staff_id, source from public.credential_events where credential_id = $1',
      [c.id]
    );
    expect(events.rows).toEqual([
      { event_type: 'issued', actor_staff_id: staff.active.id, source: 'staff_api' }
    ]);
    const audit = await pool.query(
      `select action, metadata from public.audit_logs where entity_type = 'credential' and entity_id = $1`,
      [c.id]
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].action).toBe('credential.issue');
    expect(JSON.stringify(audit.rows[0].metadata)).not.toContain('@');
  });

  it('is idempotent per key and rejects key reuse for a different request', async () => {
    const first = await issue('idem');
    const replay = await issue('idem');
    expect(replay.replayed).toBe(true);
    expect(replay.credential.id).toBe(first.credential.id);
    await expectAppError(
      issue('idem', { recipientName: 'Synthetic Someone Else' }, key('idem')),
      409,
      'idempotency_key_reused'
    );
    await expectAppError(issue('badkey', {}, 'short'), 400, 'idempotency_key_required');
    const count = await one<{ n: string }>(
      'select count(*) as n from public.credential_issuance_requests where idempotency_key = $1',
      [key('idem')]
    );
    expect(count.n).toBe('1');
  });

  it('rejects unpublished, archived, missing, and untrusted template inputs without side effects', async () => {
    const before = await one<{ creds: string; events: string; audit: string; counters: string }>(
      `select (select count(*) from public.credentials where id like $1) as creds,
              (select count(*) from public.credential_events where credential_id like $1) as events,
              (select count(*) from public.audit_logs where entity_id like $1) as audit,
              (select coalesce(sum(last_sequence), 0) from public.credential_identifier_counters where stem like $1) as counters`,
      [`${PREFIX}-%`]
    );
    await expectAppError(issue('draft', { templateId: T_DRAFT }), 409, 'template_not_published');
    await expectAppError(issue('archived', { templateId: T_ARCHIVED }), 409, 'template_archived');
    await expectAppError(issue('missing', { templateId: 'zz-synthetic-p5-missing' }), 404);
    await expectAppError(issue('future', { issueDate: '2999-01-01' }), 400, 'issue_date_in_future');
    await expectAppError(
      issue('bademail', { recipientEmail: 'not-an-email' }),
      400,
      'recipient_email_invalid'
    );
    await expectAppError(
      issue('beforeissue', {
        issueDate: '2026-06-01',
        expiration: { mode: 'date', expiresOn: '2026-05-31' }
      }),
      400,
      'expiration_before_issue'
    );
    const after = await one(
      `select (select count(*) from public.credentials where id like $1) as creds,
              (select count(*) from public.credential_events where credential_id like $1) as events,
              (select count(*) from public.audit_logs where entity_id like $1) as audit,
              (select coalesce(sum(last_sequence), 0) from public.credential_identifier_counters where stem like $1) as counters`,
      [`${PREFIX}-%`]
    );
    expect(after).toEqual(before);
    const failedRecipients = await one<{ n: string }>(
      'select count(*) as n from public.recipients where email_normalized = any($1)',
      [[email('draft'), email('archived'), email('missing'), email('future'), email('beforeissue')]]
    );
    expect(failedRecipients.n).toBe('0');
  });

  it('inherits the organization default certificate layout, keeps badge-only presentation, and preserves the issued association', async () => {
    const setDefaultLayout = async (id: string | null) => {
      const current = await one<{ updated_at: Date }>(
        'select updated_at from public.app_settings where key = $1',
        [CREDENTIAL_SETTINGS_KEY]
      );
      await inTransaction(pool, (q) =>
        updateCredentialSettings(
          q,
          staff.active.id,
          { ...TEST_SETTINGS, defaultCertificateLayoutId: id },
          new Date(current.updated_at).toISOString(),
          `zzp5-test-layout-${RUN}`
        )
      );
    };
    const counts = () =>
      one(
        `select (select count(*) from public.credentials where id like $1) as creds,
                (select count(*) from public.recipients where email_normalized = $2) as recipients`,
        [`${PREFIX}-%`, email('inherit-none')]
      );
    try {
      // No version layout and no organization default: fail closed, no side effects.
      const before = await counts();
      await expectAppError(
        issue('inherit-none', { templateId: T_INHERIT }),
        409,
        'certificate_layout_unavailable'
      );
      expect(await counts()).toEqual(before);
      await expectAppError(
        setDefaultLayout('00000000-0000-4000-8000-000000000000'),
        409,
        'certificate_layout_not_found'
      );

      await setDefaultLayout(defaultLayoutId);
      const inherited = (await issue('inherit', { templateId: T_INHERIT })).credential;
      expect(inherited.templateSnapshot.verificationSections).toMatchObject({
        certificate: false,
        recipient: true
      });
      expect(inherited.templateSnapshot.certificateTemplateApplied).toMatchObject({
        titleText: DEFAULT_LAYOUT_CONFIG.titleText,
        // V1: the template's own background wins over the inherited layout background.
        backgroundImage: 'assets/certificates/zz-synthetic-p5.png'
      });
      const stored = await one<{ issue_record: { _v2: Record<string, unknown> } }>(
        'select issue_record from public.credentials where id = $1',
        [inherited.id]
      );
      expect(stored.issue_record._v2.certificateLayout).toEqual({
        id: defaultLayoutId,
        source: 'organization_default'
      });
      const own = (await issue('own-layout')).credential;
      const ownStored = await one<{ issue_record: { _v2: Record<string, unknown> } }>(
        'select issue_record from public.credentials where id = $1',
        [own.id]
      );
      expect(ownStored.issue_record._v2.certificateLayout).toEqual({
        id: layoutId,
        source: 'template_version'
      });
      expect(own.templateSnapshot.verificationSections).toMatchObject({ certificate: true });

      // Changing the organization default never rewrites issued credentials.
      await setDefaultLayout(layoutId);
      const after = await inReadTransaction(pool, (q) => loadCredential(q, inherited.id));
      expect(after!.templateSnapshot).toEqual(inherited.templateSnapshot);
      expect(after!.currentVerificationHash).toBe(inherited.currentVerificationHash);
      const verified = await inReadTransaction(pool, (q) =>
        verifyCredential(q, { by: 'id', value: inherited.id })
      );
      expect(verified.outcome).toBe('valid');
      expect(verified.checks.every((c) => c.pass)).toBe(true);
    } finally {
      await setDefaultLayout(null);
    }
  });

  it('applies template and override expiration with database/TypeScript parity across DST', async () => {
    const templated = await issue('exp-template', {
      templateId: T_EXPIRING,
      issueDate: '2026-06-15'
    });
    expect(templated.credential.expiration).toEqual(dateExpiration('2027-06-15', LA));
    expect(templated.credential.expirationSource).toBe('template_default');
    for (const [label, expiresOn] of [
      ['exp-dst-spring', '2027-03-13'],
      ['exp-dst-fall', '2027-11-06'],
      ['exp-leap', '2028-02-29']
    ] as const) {
      const r = await issue(label, {
        issueDate: '2026-12-01',
        expiration: { mode: 'date', expiresOn }
      });
      expect(r.credential.expiration.expiresAt).toBe(dateExpirationInstant(expiresOn, LA));
      expect(r.credential.expirationSource).toBe('issuance_override');
    }
    const ts = await issue('exp-ts', {
      issueDate: '2026-12-01',
      expiration: { mode: 'timestamp', expiresAt: '2027-01-01T12:30:00-08:00' }
    });
    expect(ts.credential.expiration).toEqual({
      kind: 'timestamp',
      expiresOn: null,
      expiresAt: '2027-01-01T20:30:00.000Z',
      timezone: null
    });
    const expired = await issue('exp-past', {
      issueDate: '2024-01-01',
      expiration: { mode: 'date', expiresOn: '2024-06-30' }
    });
    expect(expired.credential.validity).toBe('expired');
    const never = await issue('exp-never', {
      templateId: T_EXPIRING,
      expiration: { mode: 'never' }
    });
    expect(never.credential.expiration.kind).toBe('none');
    expect(never.credential.validity).toBe('valid');
  });

  it('computes validity identically in SQL and TypeScript at exact boundaries', async () => {
    const at = '2027-07-01T07:00:00.000Z';
    const cases: Array<[string, string | null, string, string | null, string]> = [
      ['valid', null, 'none', null, at],
      ['valid', null, 'date', at, '2027-07-01T06:59:59.999Z'],
      ['valid', null, 'date', at, at],
      ['valid', null, 'timestamp', at, '2027-07-01T07:00:00.001Z'],
      ['valid', null, 'unresolved', null, at],
      ['valid', null, 'date', null, at],
      ['revoked', null, 'date', '2000-01-01T00:00:00.000Z', at],
      ['invalid', null, 'none', null, at],
      ['identifier_reserved', at, 'none', null, at],
      ['revoked', at, 'none', null, at]
    ];
    for (const [status, deletedAt, kind, expiresAt, evaluatedAt] of cases) {
      const sql = await one<{ v: string }>(
        'select public.credential_effective_validity($1, $2::timestamptz, $3, $4::timestamptz, $5::timestamptz) as v',
        [status, deletedAt, kind, expiresAt, evaluatedAt]
      );
      const ts = computeValidity(
        { status, deletedAt, expirationKind: kind as never, expiresAt },
        new Date(evaluatedAt)
      );
      expect({ status, kind, evaluatedAt, v: sql.v }).toEqual({ status, kind, evaluatedAt, v: ts });
    }
  });
});

describe('identifier allocation', () => {
  it('allocates unique contiguous ids under concurrency from two independent pools', async () => {
    const date = '2026-01-15';
    const started = performance.now();
    const retriesBefore = contention.retries;
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        withRetry(() =>
          issueCredential(
            i % 2 ? poolB : pool,
            actor(),
            {
              templateId: T_STANDARD,
              recipientName: `Synthetic Concurrent ${i}`,
              recipientEmail: email(`concurrent-${i}`),
              recipient: { mode: 'auto' },
              issueDate: date,
              expiration: { mode: 'template_default' }
            },
            key(`concurrent-${i}`),
            `zzp5-concurrent-${i}`
          )
        )
      )
    );
    perf.concurrentIssuance20 = {
      wallMs: Math.round(performance.now() - started),
      retryableConflictRetries: contention.retries - retriesBefore
    };
    const ids = results.map((r) => r.credential.id).sort();
    expect(new Set(ids).size).toBe(20);
    expect(ids).toEqual(
      Array.from({ length: 20 }, (_, i) => `ZZP5-20260115-${String(i + 1).padStart(4, '0')}`)
    );
  });

  it('never reuses deleted or reserved ids and survives a lost counter row', async () => {
    const first = await issue('reuse-a', { issueDate: '2026-02-01' });
    expect(first.credential.id).toBe('ZZP5-20260201-0001');
    await transitionCredential(pool, first.credential.id, 'delete', {
      actorStaffId: staff.active.id,
      reason: 'Synthetic duplicate',
      expectedVersion: first.credential.rowVersion,
      confirmId: first.credential.id,
      requestId: 'zzp5-reuse'
    });
    await pool.query('delete from public.credential_identifier_counters where stem = $1', [
      'ZZP5-20260201-'
    ]);
    const second = await issue('reuse-b', { issueDate: '2026-02-01' });
    expect(second.credential.id).toBe('ZZP5-20260201-0002');

    await pool.query(
      `insert into public.credential_identifier_reservations (credential_id, reason, source_reference)
       values ('ZZP5-20260202-0001', 'administrative', 'zzp5-test')`
    );
    const third = await issue('reuse-c', { issueDate: '2026-02-02' });
    expect(third.credential.id).toBe('ZZP5-20260202-0002');

    await expect(
      pool.query(
        `insert into public.credential_identifier_reservations (credential_id, reason) values ($1, 'administrative')`,
        [second.credential.id]
      )
    ).rejects.toMatchObject({ code: '23505' });
  });
});

describe('recipients', () => {
  it('reuses only an exact email+name match, never merges silently, and serializes auto-creation', async () => {
    const a = await issue('person', { recipientEmail: email('shared') });
    const b = await issue('person-again', {
      recipientName: 'Synthetic person',
      recipientEmail: ` ${email('shared').toUpperCase()} `
    });
    expect(b.recipientCreated).toBe(false);
    expect(b.credential.recipientId).toBe(a.credential.recipientId);
    await expectAppError(
      issue('person-other', {
        recipientName: 'Synthetic Different',
        recipientEmail: email('shared')
      }),
      409,
      'recipient_ambiguous'
    );
    const separate = await issue('person-new', {
      recipientName: 'Synthetic Different',
      recipientEmail: email('shared'),
      recipient: { mode: 'create_new' }
    });
    expect(separate.credential.recipientId).not.toBe(a.credential.recipientId);
    await expectAppError(
      issue('person-mismatch', {
        recipientEmail: email('elsewhere'),
        recipient: { mode: 'existing', recipientId: a.credential.recipientId! }
      }),
      409,
      'recipient_email_mismatch'
    );

    const racers = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        withRetry(() =>
          issueCredential(
            i % 2 ? poolB : pool,
            actor(),
            {
              templateId: T_STANDARD,
              recipientName: 'Synthetic Racer',
              recipientEmail: email('racer'),
              recipient: { mode: 'auto' },
              expiration: { mode: 'template_default' }
            },
            key(`racer-${i}`),
            `zzp5-racer-${i}`
          )
        )
      )
    );
    const recipientIds = new Set(racers.map((r) => r.credential.recipientId));
    expect(recipientIds.size).toBe(1);
    expect(racers.filter((r) => r.recipientCreated)).toHaveLength(1);
    const rows = await one<{ n: string }>(
      'select count(*) as n from public.recipients where email_normalized = $1',
      [email('racer')]
    );
    expect(rows.n).toBe('1');
  });

  it('returns one credential for concurrent requests sharing an idempotency key', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        withRetry(() =>
          issueCredential(
            i % 2 ? poolB : pool,
            actor(),
            {
              templateId: T_STANDARD,
              recipientName: 'Synthetic Same Key',
              recipientEmail: email('samekey'),
              recipient: { mode: 'auto' },
              expiration: { mode: 'template_default' }
            },
            key('samekey'),
            `zzp5-samekey-${i}`
          )
        )
      )
    );
    expect(new Set(results.map((r) => r.credential.id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    const n = await one<{ n: string }>(
      `select count(*) as n from public.credentials where effective_recipient_email = $1`,
      [email('samekey')]
    );
    expect(n.n).toBe('1');
  });
});

describe('lifecycle and corrections', () => {
  it('enforces the transition matrix with events, audit, and optimistic concurrency', async () => {
    const { credential } = await issue('life');
    const opts = (expectedVersion: number, extra: Record<string, unknown> = {}) => ({
      actorStaffId: staff.active.id,
      reason: 'Synthetic lifecycle check',
      expectedVersion,
      requestId: 'zzp5-life',
      ...extra
    });
    await expectAppError(
      transitionCredential(pool, credential.id, 'restore', opts(1)),
      409,
      'not_deleted'
    );
    await expectAppError(
      transitionCredential(pool, credential.id, 'revoke', opts(99)),
      409,
      'stale_credential'
    );
    const revoked = await transitionCredential(pool, credential.id, 'revoke', opts(1));
    expect(revoked.credential.status).toBe('revoked');
    expect(revoked.credential.validity).toBe('revoked');
    expect(revoked.credential.revokedAt).not.toBeNull();
    await expectAppError(
      transitionCredential(pool, credential.id, 'revoke', opts(2)),
      409,
      'already_revoked'
    );
    await expectAppError(
      transitionCredential(pool, credential.id, 'delete', opts(2, { confirmId: 'wrong' })),
      400,
      'confirmation_mismatch'
    );
    const deleted = await transitionCredential(
      pool,
      credential.id,
      'delete',
      opts(2, { confirmId: credential.id })
    );
    expect(deleted.credential).toMatchObject({
      status: 'identifier_reserved',
      validity: 'deleted',
      preDeletionStatus: 'revoked'
    });
    await expectAppError(
      correctCredential(pool, credential.id, { recipientName: 'X Y' }, opts(3)),
      409,
      'credential_deleted'
    );
    const restored = await transitionCredential(pool, credential.id, 'restore', opts(3));
    expect(restored.credential).toMatchObject({
      status: 'revoked',
      deletedAt: null,
      preDeletionStatus: null
    });

    // revoked -> valid is impossible even for the privileged database role.
    await expect(
      pool.query(`update public.credentials set status = 'valid' where id = $1`, [credential.id])
    ).rejects.toMatchObject({ code: '42501' });
    const history = await inReadTransaction(pool, (q) => loadHistory(q, credential.id));
    expect(history.events.map((e) => e.type)).toEqual(['issued', 'revoked', 'deleted', 'restored']);
    const audit = await pool.query(
      `select action from public.audit_logs where entity_type = 'credential' and entity_id = $1 order by created_at`,
      [credential.id]
    );
    expect(audit.rows.map((r) => r.action)).toEqual([
      'credential.issue',
      'credential.revoke',
      'credential.delete',
      'credential.restore'
    ]);
  });

  it('records corrections as revisions, preserves superseded artifacts, and resolves every digest', async () => {
    const { credential } = await issue('correct', { issueDate: '2026-03-01' });
    const original = credential.originalVerificationHash!;
    const before = await inReadTransaction(pool, (q) => loadArtifacts(q, credential.id));
    const corrected = await correctCredential(
      pool,
      credential.id,
      {
        recipientName: 'Synthetic Corrected',
        expiration: { mode: 'date', expiresOn: '2030-03-01' }
      },
      {
        actorStaffId: staff.active.id,
        reason: 'Synthetic name fix',
        expectedVersion: 1,
        requestId: 'zzp5-correct'
      }
    );
    expect(corrected.revision).toBe(1);
    expect(corrected.changedFields.sort()).toEqual(['expiration', 'recipientName']);
    const c1 = corrected.credential;
    expect(c1.id).toBe(credential.id);
    expect(c1.slug).toBe(credential.slug);
    expect(c1.effectiveRecipientName).toBe('Synthetic Corrected');
    expect(c1.recipientSnapshot.awardeeName).toBe('Synthetic correct');
    expect(c1.originalVerificationHash).toBe(original);
    expect(c1.currentVerificationHash).not.toBe(original);
    expect(c1.expiration).toEqual(dateExpiration('2030-03-01', LA));
    expect(c1.expirationSource).toBe('correction');

    const after = await inReadTransaction(pool, (q) => loadArtifacts(q, credential.id));
    expect(after.every((a) => a.credentialRevision === 1)).toBe(true);
    const preserved = await pool.query(
      `select artifact_kind, content_hash from public.credential_artifact_revisions where credential_id = $1 order by artifact_kind`,
      [credential.id]
    );
    expect(preserved.rows.map((r) => [r.artifact_kind, r.content_hash])).toEqual(
      before.map((a) => [a.kind, a.contentHash])
    );

    await expectAppError(
      correctCredential(
        pool,
        credential.id,
        { evidenceText: 'x' },
        {
          actorStaffId: staff.active.id,
          reason: 'stale',
          expectedVersion: 1,
          requestId: 'zzp5-correct'
        }
      ),
      409,
      'stale_credential'
    );
    await expectAppError(
      correctCredential(
        pool,
        credential.id,
        { recipientName: 'Synthetic Corrected' },
        {
          actorStaffId: staff.active.id,
          reason: 'noop',
          expectedVersion: c1.rowVersion,
          requestId: 'zzp5-correct'
        }
      ),
      400,
      'no_changes'
    );
    const second = await correctCredential(
      pool,
      credential.id,
      { recipientName: 'Synthetic Corrected Twice', evidenceText: 'Synthetic evidence' },
      {
        actorStaffId: staff.active.id,
        reason: 'Add evidence',
        expectedVersion: c1.rowVersion,
        requestId: 'zzp5-correct'
      }
    );
    const byOriginal = await inReadTransaction(pool, (q) =>
      verifyCredential(q, { by: 'hash', value: original })
    );
    const bySuperseded = await inReadTransaction(pool, (q) =>
      verifyCredential(q, { by: 'hash', value: c1.currentVerificationHash! })
    );
    const byCurrent = await inReadTransaction(pool, (q) =>
      verifyCredential(q, { by: 'hash', value: second.credential.currentVerificationHash! })
    );
    expect([byOriginal.digestMatch, bySuperseded.digestMatch, byCurrent.digestMatch]).toEqual([
      'original',
      'superseded_revision',
      'current'
    ]);
    // Historical digests still resolve, but never verify as the current valid credential.
    expect([byOriginal.outcome, bySuperseded.outcome, byCurrent.outcome]).toEqual([
      'superseded',
      'superseded',
      'valid'
    ]);
    expect([byOriginal.digest, bySuperseded.digest, byCurrent.digest]).toEqual([
      {
        matched: true,
        representation: 'original',
        isCurrentRepresentation: false,
        matchedRevision: 0,
        currentRevision: 2
      },
      {
        matched: true,
        representation: 'superseded_revision',
        isCurrentRepresentation: false,
        matchedRevision: 1,
        currentRevision: 2
      },
      {
        matched: true,
        representation: 'current',
        isCurrentRepresentation: true,
        matchedRevision: 2,
        currentRevision: 2
      }
    ]);
    for (const v of [byOriginal, bySuperseded, byCurrent]) {
      expect(v.currentStatus).toBe('valid');
      expect(v.currentValidity).toBe('valid');
      expect(v.checks.every((c) => c.pass)).toBe(true);
    }
    // Direct tampering is rejected by the database.
    await expect(
      pool.query(
        `update public.credentials set effective_recipient_name = 'Tampered' where id = $1`,
        [credential.id]
      )
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      pool.query(`update public.credentials set issue_record = '{}'::jsonb where id = $1`, [
        credential.id
      ])
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      pool.query(`delete from public.credential_events where credential_id = $1`, [credential.id])
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      pool.query(`update public.credential_revisions set reason = 'x' where credential_id = $1`, [
        credential.id
      ])
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      pool.query(
        `update public.credential_artifacts set content = '{}'::jsonb where credential_id = $1`,
        [credential.id]
      )
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('lets exactly one of a concurrent correction and revocation win', async () => {
    const { credential } = await issue('race-life');
    const outcomes = await Promise.allSettled([
      correctCredential(
        pool,
        credential.id,
        { recipientName: 'Synthetic Raced' },
        {
          actorStaffId: staff.active.id,
          reason: 'Race correction',
          expectedVersion: 1,
          requestId: 'zzp5-race'
        }
      ),
      transitionCredential(poolB, credential.id, 'revoke', {
        actorStaffId: staff.active.id,
        reason: 'Race revoke',
        expectedVersion: 1,
        requestId: 'zzp5-race'
      })
    ]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const rejected = outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult;
    expect(reasonOf(rejected.reason)).toBe('stale_credential');
    const final = await inReadTransaction(pool, (q) => loadCredential(q, credential.id));
    expect(final!.rowVersion).toBe(2);
  });

  it('lets exactly one of a concurrent deletion and correction win', async () => {
    const { credential } = await issue('race-delete');
    const outcomes = await Promise.allSettled([
      transitionCredential(pool, credential.id, 'delete', {
        actorStaffId: staff.active.id,
        reason: 'Race delete',
        expectedVersion: 1,
        confirmId: credential.id,
        requestId: 'zzp5-race'
      }),
      correctCredential(
        poolB,
        credential.id,
        { evidenceText: 'race' },
        {
          actorStaffId: staff.active.id,
          reason: 'Race correction',
          expectedVersion: 1,
          requestId: 'zzp5-race'
        }
      )
    ]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
  });
});

describe('verification', () => {
  it('reports missing, deleted, expired, revoked, and inconsistent outcomes with a public-safe projection', async () => {
    const missing = await inReadTransaction(pool, (q) =>
      verifyCredential(q, { by: 'id', value: 'ZZP5-19990101-0001' })
    );
    expect(missing.outcome).toBe('missing');

    const { credential } = await issue('verify-deleted');
    await transitionCredential(pool, credential.id, 'delete', {
      actorStaffId: staff.active.id,
      reason: 'Synthetic delete',
      expectedVersion: 1,
      confirmId: credential.id,
      requestId: 'zzp5-verify'
    });
    const deleted = await inReadTransaction(pool, (q) =>
      verifyCredential(q, { by: 'slug', value: credential.slug })
    );
    expect(deleted.outcome).toBe('deleted');
    expect(toPublicVerification(deleted)).toEqual({
      outcome: 'missing',
      evaluatedAt: deleted.evaluatedAt
    });

    const expired = await issue('verify-expired', {
      issueDate: '2023-01-01',
      expiration: { mode: 'timestamp', expiresAt: '2023-06-01T00:00:00Z' }
    });
    const v = await inReadTransaction(pool, (q) =>
      verifyCredential(q, { by: 'id', value: expired.credential.id })
    );
    expect(v.outcome).toBe('expired');
    const pub = toPublicVerification(v);
    expect(JSON.stringify(pub)).not.toContain('@');
    expect(JSON.stringify(pub)).not.toContain(staff.active.id);

    // An untyped legacy expiration is never treated as valid.
    const legacyId = 'ZZP5-19990102-0001';
    await pool.query(
      `insert into public.credentials
         (id, slug, recipient_snapshot, template_id, template_version_id, template_snapshot, status, never_expires,
          issuance_source, issue_date, public_path, legacy_record, expiration_kind, expiration_source)
       values ($1, $2, '{"awardeeName":"Synthetic Legacy"}'::jsonb, $3, $4, '{"badgeTitle":"x"}'::jsonb, 'valid', false,
               'migration', '1999-01-02', $5, '{"id":"ZZP5-19990102-0001","status":"valid"}'::jsonb, 'unresolved', 'legacy_v1')`,
      [
        legacyId,
        'synthetic-legacy-zzp5-19990102-0001',
        T_STANDARD,
        standardVersionId,
        '/badges/synthetic-legacy-zzp5-19990102-0001/'
      ]
    );
    const unresolved = await inReadTransaction(pool, (q) =>
      verifyCredential(q, { by: 'id', value: legacyId })
    );
    expect(unresolved.outcome).toBe('inconsistent');
  });
});

describe('historical digest verification across the lifecycle', () => {
  it('never reports a historical digest as currently valid after correction, expiration, revocation, deletion, or restoration', async () => {
    const byHash = (hash: string) =>
      inReadTransaction(pool, (q) => verifyCredential(q, { by: 'hash', value: hash }));
    const opts = (expectedVersion: number, extra: Record<string, unknown> = {}) => ({
      actorStaffId: staff.active.id,
      reason: 'Synthetic historical verification',
      expectedVersion,
      requestId: 'zzp5-hist',
      ...extra
    });

    // Expired: both representations report the current lifecycle outcome.
    const exp = (
      await issue('hist-expired', {
        issueDate: '2023-01-01',
        expiration: { mode: 'timestamp', expiresAt: '2023-06-01T00:00:00Z' }
      })
    ).credential;
    const expCorrected = await correctCredential(
      pool,
      exp.id,
      { recipientName: 'Synthetic Hist Expired Fixed' },
      opts(exp.rowVersion)
    );
    const expOld = await byHash(exp.originalVerificationHash!);
    expect(expOld).toMatchObject({
      outcome: 'expired',
      currentValidity: 'expired',
      digest: { representation: 'original', isCurrentRepresentation: false }
    });
    expect((await byHash(expCorrected.credential.currentVerificationHash!)).outcome).toBe(
      'expired'
    );

    // Corrected, then revoked, deleted, and restored.
    const c = (await issue('hist-life')).credential;
    const corrected = await correctCredential(
      pool,
      c.id,
      { recipientName: 'Synthetic Hist Life Fixed' },
      opts(c.rowVersion)
    );
    const original = c.originalVerificationHash!;
    const current = corrected.credential.currentVerificationHash!;
    expect((await byHash(original)).outcome).toBe('superseded');
    expect((await byHash(current)).outcome).toBe('valid');

    const revoked = await transitionCredential(
      pool,
      c.id,
      'revoke',
      opts(corrected.credential.rowVersion)
    );
    for (const hash of [original, current]) {
      expect(await byHash(hash)).toMatchObject({
        outcome: 'revoked',
        currentStatus: 'revoked',
        currentValidity: 'revoked'
      });
    }
    const deleted = await transitionCredential(
      pool,
      c.id,
      'delete',
      opts(revoked.credential.rowVersion, { confirmId: c.id })
    );
    for (const hash of [original, current]) {
      const v = await byHash(hash);
      expect(v).toMatchObject({
        outcome: 'deleted',
        currentStatus: 'identifier_reserved',
        currentValidity: 'deleted'
      });
      expect(toPublicVerification(v)).toEqual({ outcome: 'missing', evaluatedAt: v.evaluatedAt });
    }
    const restored = await transitionCredential(
      pool,
      c.id,
      'restore',
      opts(deleted.credential.rowVersion)
    );
    expect(restored.credential.status).toBe('revoked');
    expect(restored.credential.currentVerificationHash).toBe(current);
    expect((await byHash(original)).outcome).toBe('revoked');
    expect((await byHash(current)).outcome).toBe('revoked');

    // Restoring a never-revoked credential returns it to valid; old digests stay historical.
    const d = (await issue('hist-restore')).credential;
    const dFixed = await correctCredential(
      pool,
      d.id,
      { recipientName: 'Synthetic Hist Restore Fixed' },
      opts(d.rowVersion)
    );
    const dDeleted = await transitionCredential(
      pool,
      d.id,
      'delete',
      opts(dFixed.credential.rowVersion, { confirmId: d.id })
    );
    await transitionCredential(pool, d.id, 'restore', opts(dDeleted.credential.rowVersion));
    const dOld = await byHash(d.originalVerificationHash!);
    expect(dOld).toMatchObject({
      outcome: 'superseded',
      currentStatus: 'valid',
      currentValidity: 'valid',
      digest: { isCurrentRepresentation: false }
    });
    expect(toPublicVerification(dOld)).toMatchObject({
      outcome: 'superseded',
      integrity: { isCurrentRepresentation: false }
    });
    expect((await byHash(dFixed.credential.currentVerificationHash!)).outcome).toBe('valid');

    // Identifier lookups are unaffected by digest semantics.
    const byId = await inReadTransaction(pool, (q) =>
      verifyCredential(q, { by: 'id', value: d.id })
    );
    expect(byId).toMatchObject({ outcome: 'valid', digest: null });
  });
});

describe('registry at scale', () => {
  it('seeds 2000 synthetic credentials and paginates every sort without gaps or duplicates', async () => {
    const template = await inReadTransaction(pool, (q) => loadCredential(q, 'ZZP5-20260115-0001'));
    const recipients = await pool.query<{ id: string }>(
      `insert into public.recipients (display_name, email_original, email_normalized)
       select 'Seed Person ' || g, 'seed' || g || '.' || $1 || '@' || $2, 'seed' || g || '.' || $1 || '@' || $2
         from generate_series(1, 100) g
       returning id`,
      [RUN.toLowerCase(), EMAIL_DOMAIN]
    );
    const rows: unknown[][] = [];
    const now = new Date('2026-12-21T00:00:00Z');
    for (let i = 0; i < 2000; i++) {
      const issueDate = addDays('2020-01-01', Math.floor(i / 10));
      const id = `ZZP5-${issueDate.replace(/-/g, '')}-${String((i % 10) + 1).padStart(4, '0')}`;
      const name = `Seed Person ${(i % 100) + 1}`;
      const slug = `seed-person-${(i % 100) + 1}-${id.toLowerCase()}`;
      const recipientSnapshot = {
        awardeeName: name,
        awardeeEmail: `seed${(i % 100) + 1}.${RUN.toLowerCase()}@${EMAIL_DOMAIN}`
      };
      const expiration =
        i % 4 === 0
          ? dateExpiration(addDays(issueDate, 365 * 3), LA)
          : { kind: 'none' as const, expiresOn: null, expiresAt: null, timezone: null };
      const issueRecord = buildIssueRecord({
        id,
        slug,
        issueDate,
        createdAt: now.toISOString(),
        evidenceUrl: '',
        evidenceText: '',
        expiration,
        settings: TEST_SETTINGS,
        recipientSnapshot,
        templateSnapshot: template!.templateSnapshot,
        certificateLayout: { id: layoutId, source: 'template_version' }
      });
      const status = i % 50 === 0 ? 'revoked' : 'valid';
      rows.push([
        id,
        slug,
        recipients.rows[i % 100]!.id,
        JSON.stringify(recipientSnapshot),
        T_STANDARD,
        standardVersionId,
        JSON.stringify(template!.templateSnapshot),
        status,
        expiration.kind === 'none',
        issueRecord.verificationHash,
        issueDate,
        `/badges/${slug}/`,
        JSON.stringify(issueRecord),
        staff.active.id,
        expiration.kind,
        expiration.expiresOn,
        expiration.expiresAt,
        expiration.timezone,
        expiration.kind === 'none' ? null : 'template_default',
        status === 'revoked' ? now.toISOString() : null
      ]);
    }
    const seedStart = performance.now();
    for (let start = 0; start < rows.length; start += 200) {
      const batch = rows.slice(start, start + 200);
      const values: unknown[] = [];
      const tuples = batch.map((row) => {
        const base = values.length;
        values.push(...row);
        const p = (n: number) => `$${base + n}`;
        return `(${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}::jsonb, ${p(5)}, ${p(6)}, ${p(7)}::jsonb, ${p(8)}, ${p(9)}, 'admin', ${p(10)}, ${p(11)}::date, ${p(12)}, ${p(13)}::jsonb, ${p(14)}, ${p(15)}, ${p(16)}::date, ${p(17)}::timestamptz, ${p(18)}, ${p(19)}, ${p(20)}::timestamptz)`;
      });
      await pool.query(
        `insert into public.credentials
           (id, slug, recipient_id, recipient_snapshot, template_id, template_version_id, template_snapshot, status,
            never_expires, issuance_source, verification_hash, issue_date, public_path, issue_record, issued_by_staff_id,
            expiration_kind, expires_on, expires_at, expiration_timezone, expiration_source, revoked_at)
         values ${tuples.join(', ')}`,
        values
      );
    }
    perf.registrySeedRows = rows.length;
    perf.registrySeedMs = Math.round(performance.now() - seedStart);
    await pool.query('analyze public.credentials');

    const expected = (
      await pool.query<{ id: string }>(
        `select id from public.credentials where id like $1 and deleted_at is null order by id`,
        [`${PREFIX}-%`]
      )
    ).rows.map((r) => r.id);
    expect(expected.length).toBeGreaterThanOrEqual(2000);
    // Independent ordering oracle (same keys as the registry, written separately).
    const oracle: Record<(typeof REGISTRY_SORTS)[number], string> = {
      issued_desc: 'effective_issue_date desc, id desc',
      issued_asc: 'effective_issue_date asc, id asc',
      id_asc: 'id asc',
      id_desc: 'id desc',
      name_asc: 'lower(effective_recipient_name) asc, id asc',
      expires_asc: "coalesce(expires_at, 'infinity'::timestamptz) asc, id asc"
    };
    const pageTimings: Record<string, number[]> = {};
    for (const sort of REGISTRY_SORTS) {
      const ordered = (
        await pool.query<{ id: string }>(
          `select id from public.credentials where id like $1 and deleted_at is null order by ${oracle[sort]}`,
          [`${PREFIX}-%`]
        )
      ).rows.map((r) => r.id);
      const seen: string[] = [];
      let cursor: string | undefined;
      pageTimings[sort] = [];
      do {
        const started = performance.now();
        const page = await inReadTransaction(pool, (q) =>
          listCredentials(q, { q: `${PREFIX}-`, sort, limit: 100, cursor } as RegistryQuery)
        );
        pageTimings[sort]!.push(performance.now() - started);
        seen.push(...page.items.map((item) => item.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect({ sort, duplicates: seen.length - new Set(seen).size }).toEqual({
        sort,
        duplicates: 0
      });
      expect({ sort, ids: [...seen].sort() }).toEqual({ sort, ids: expected });
      // Total order: page concatenation equals the oracle order exactly.
      expect({ sort, order: seen }).toEqual({ sort, order: ordered });
    }
    expect(Object.keys(pageTimings)).toEqual([...REGISTRY_SORTS]);
    const stats = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b);
      return {
        pages: sorted.length,
        p50: Math.round(sorted[Math.floor(sorted.length * 0.5)]!),
        p95: Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!),
        max: Math.round(sorted[sorted.length - 1]!)
      };
    };
    perf.registryPageMs = Object.fromEntries(
      Object.entries(pageTimings).map(([k, v]) => [k, stats(v)])
    );

    const timed = async (label: string, query: Partial<RegistryQuery>) => {
      const started = performance.now();
      const result = await inReadTransaction(pool, (q) =>
        listCredentials(q, { sort: 'issued_desc', limit: 25, ...query } as RegistryQuery)
      );
      perf.registryQueryMs ??= {} as Record<string, number>;
      (perf.registryQueryMs as Record<string, number>)[label] = Math.round(
        performance.now() - started
      );
      return result;
    };
    const total = await timed('includeTotal', { q: `${PREFIX}-`, includeTotal: true });
    expect(total.total).toEqual({ count: expected.length, capped: false });
    const byEmail = await timed('emailExact', {
      email: `SEED7.${RUN.toLowerCase()}@${EMAIL_DOMAIN}`
    });
    expect(byEmail.items.length).toBe(20);
    const byName = await timed('nameSubstring', { q: 'Seed Person 42' });
    expect(byName.items.every((item) => item.recipientName === 'Seed Person 42')).toBe(true);
    // Interior, case-insensitive substring, paginated to completion in small pages.
    const nameIds: string[] = [];
    let nameCursor: string | undefined;
    do {
      const page = await inReadTransaction(pool, (q) =>
        listCredentials(q, {
          q: 'SON 42',
          sort: 'name_asc',
          limit: 7,
          cursor: nameCursor
        } as RegistryQuery)
      );
      nameIds.push(...page.items.map((item) => item.id));
      nameCursor = page.nextCursor ?? undefined;
    } while (nameCursor);
    const expectedName = (
      await pool.query<{ id: string }>(
        `select id from public.credentials
          where id like $1 and deleted_at is null and effective_recipient_name = 'Seed Person 42'
          order by id`,
        [`${PREFIX}-%`]
      )
    ).rows.map((r) => r.id);
    expect(expectedName).toHaveLength(20);
    expect(nameIds).toEqual(expectedName);
    const nameTotal = await timed('nameSubstringTotal', {
      q: 'son 42',
      includeTotal: true
    });
    expect(nameTotal.total).toEqual({ count: 20, capped: false });

    // Query plans (synthetic, 2,000+ rows). Recorded for the report; the
    // structural assertion is that every sort except expires_asc can be served
    // in index order (no Sort node when sorts are disabled for the planner).
    const plans: Record<string, unknown> = {};
    const nodeTypes = (plan: Record<string, unknown>): string[] => [
      String(plan['Node Type']),
      ...((plan.Plans as Array<Record<string, unknown>> | undefined) ?? []).flatMap(nodeTypes)
    ];
    const indexNames = (plan: Record<string, unknown>): string[] => [
      ...(plan['Index Name'] ? [String(plan['Index Name'])] : []),
      ...((plan.Plans as Array<Record<string, unknown>> | undefined) ?? []).flatMap(indexNames)
    ];
    for (const sort of REGISTRY_SORTS) {
      for (const variant of ['default', 'index_order'] as const) {
        const { sql, values } = buildRegistryPageSql({ sort, limit: 25 } as RegistryQuery);
        const explained = await inReadTransaction(pool, async (q) => {
          if (variant === 'index_order') {
            await q.query('set local enable_sort = off');
            await q.query('set local enable_seqscan = off');
          }
          return q.query(`explain (analyze, format json) ${sql}`, values);
        });
        const root = (explained.rows[0]['QUERY PLAN'] as Array<Record<string, unknown>>)[0]!;
        const plan = root.Plan as Record<string, unknown>;
        plans[`${sort}:${variant}`] = {
          nodes: nodeTypes(plan),
          indexes: indexNames(plan),
          executionMs: Math.round(Number(root['Execution Time']) * 100) / 100
        };
        if (variant === 'index_order' && sort !== 'expires_asc') {
          expect({ sort, nodes: nodeTypes(plan) }).not.toEqual({
            sort,
            nodes: expect.arrayContaining(['Sort'])
          });
        }
      }
    }
    const searchPlan = buildRegistryPageSql({
      q: 'son 42',
      sort: 'issued_desc',
      limit: 25
    } as RegistryQuery);
    const searchExplained = await inReadTransaction(pool, (q) =>
      q.query(`explain (analyze, format json) ${searchPlan.sql}`, searchPlan.values)
    );
    const searchRoot = (
      searchExplained.rows[0]['QUERY PLAN'] as Array<Record<string, unknown>>
    )[0]!;
    plans['nameSubstring:default'] = {
      nodes: nodeTypes(searchRoot.Plan as Record<string, unknown>),
      indexes: indexNames(searchRoot.Plan as Record<string, unknown>),
      executionMs: Math.round(Number(searchRoot['Execution Time']) * 100) / 100
    };
    perf.registryPlans = plans;
    perf.registryTableRows = Number(
      (await one<{ n: string }>('select count(*)::text as n from public.credentials')).n
    );
    const revoked = await timed('statusRevoked', {
      q: `${PREFIX}-2020`,
      status: ['revoked'],
      includeTotal: true
    });
    expect(revoked.total!.count).toBeGreaterThanOrEqual(40);
    const expiredSeeds = await timed('validityExpired', {
      q: `${PREFIX}-20`,
      validity: ['expired' as CredentialValidity],
      includeTotal: true,
      issuedTo: '2023-12-31'
    });
    expect(expiredSeeds.items.every((item) => item.validity === 'expired')).toBe(true);
    expect(expiredSeeds.total!.count).toBeGreaterThan(0);
    await timed('firstPageUnfiltered', {});
    await timed('templateFilter', { templateId: T_STANDARD });
    await expectAppError(
      inReadTransaction(pool, (q) =>
        listCredentials(q, { sort: 'id_asc', limit: 25, cursor: 'garbage' } as RegistryQuery)
      ),
      400,
      'cursor_invalid'
    );
  }, 300_000);

  it('measures sequential single-credential issuance latency (synthetic, client-observed)', async () => {
    const timings: number[] = [];
    for (let i = 0; i < 30; i++) {
      const started = performance.now();
      await issue(`perf-${i}`, { issueDate: '2026-04-01' });
      timings.push(performance.now() - started);
    }
    const sorted = [...timings].sort((a, b) => a - b);
    perf.issuance30 = {
      p50Ms: Math.round(sorted[14]!),
      p95Ms: Math.round(sorted[28]!),
      maxMs: Math.round(sorted[29]!),
      note: 'Measured from the test runner over the network to hosted staging; not a production performance claim.'
    };
    expect(timings).toHaveLength(30);
  }, 300_000);
});

describe('row-level security and grants', () => {
  async function signIn(address: string) {
    const client = createPublishableSupabaseClient(config);
    const { data, error } = await client.auth.signInWithPassword({
      email: address,
      password: PASSWORD
    });
    if (error || !data.session) throw new Error(error?.message || 'signIn failed');
    return createClient(config.SUPABASE_URL!, config.SUPABASE_PUBLISHABLE_KEY!, {
      global: { headers: { Authorization: `Bearer ${data.session.access_token}` } },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
  }

  it('denies anonymous and non-active identities and keeps writes server-only', async () => {
    const anon = createPublishableSupabaseClient(config);
    for (const table of [
      'credentials',
      'credential_events',
      'credential_revisions',
      'recipients'
    ]) {
      const { data } = await anon.from(table).select('*').limit(1);
      expect({ table, rows: data?.length ?? 0 }).toEqual({ table, rows: 0 });
    }
    const scoped: Array<[string, string, string]> = [
      ['credentials', 'id', `${PREFIX}-%`],
      ['credential_events', 'credential_id', `${PREFIX}-%`],
      ['credential_revisions', 'credential_id', `${PREFIX}-%`],
      ['recipients', 'email_normalized', `%@${EMAIL_DOMAIN}`]
    ];
    for (const who of ['noProfile', 'invited', 'disabled'] as const) {
      const client = await signIn(staff[who].email);
      for (const [table, column, pattern] of scoped) {
        const { data } = await client.from(table).select('*').like(column, pattern).limit(5);
        expect({ who, table, rows: data?.length ?? 0 }).toEqual({ who, table, rows: 0 });
      }
    }
    const active = await signIn(staff.active.email);
    const visible = await active
      .from('credentials')
      .select('id')
      .like('id', `${PREFIX}-%`)
      .limit(5);
    expect(visible.error).toBeNull();
    expect(visible.data!.length).toBeGreaterThan(0);
    const events = await active
      .from('credential_events')
      .select('event_type')
      .like('credential_id', `${PREFIX}-%`)
      .limit(1);
    expect(events.error).toBeNull();
    const target = visible.data![0]!.id as string;
    const update = await active
      .from('credentials')
      .update({ status: 'revoked' })
      .eq('id', target)
      .select('id');
    expect(update.error).toBeTruthy();
    const insert = await active
      .from('recipients')
      .insert({ display_name: 'Nope', email_normalized: `nope@${EMAIL_DOMAIN}` });
    expect(insert.error).toBeTruthy();
    for (const table of ['credential_issuance_requests', 'credential_identifier_counters']) {
      const { data, error } = await active.from(table).select('*').limit(1);
      expect({ table, denied: Boolean(error) || (data?.length ?? 0) === 0 }).toEqual({
        table,
        denied: true
      });
    }
    const eventInsert = await active.from('credential_events').insert({
      credential_id: target,
      event_type: 'issued',
      source: 'staff_api',
      actor_staff_id: staff.active.id
    });
    expect(eventInsert.error).toBeTruthy();
  });
});

describe('authenticated HTTP API', () => {
  let app: FastifyInstance;
  let csrf: string;
  let cookie: string;

  async function login(address: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrf,
        cookie: `eb_csrf=${csrf}`
      },
      payload: { email: address, password: PASSWORD }
    });
    expect(response.statusCode).toBe(200);
    return [`eb_csrf=${csrf}`, ...response.cookies.map((c) => `${c.name}=${c.value}`)].join('; ');
  }

  beforeAll(async () => {
    app = await buildApp({ config, logger: false });
    const r = await app.inject({ method: 'GET', url: '/api/v1/auth/csrf' });
    csrf = (r.json() as { csrfToken: string }).csrfToken;
    cookie = await login(staff.active.email);
  });

  afterAll(async () => {
    await app.close();
  });

  const send = (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    url: string,
    payload?: unknown,
    headers: Record<string, string> = {}
  ) =>
    app.inject({
      method,
      url,
      headers: {
        cookie,
        ...(method === 'GET' ? {} : { 'content-type': 'application/json', 'x-csrf-token': csrf }),
        ...headers
      },
      ...(payload === undefined ? {} : { payload: payload as object })
    });

  it('runs the staff issuance-to-verification flow through the versioned API', async () => {
    const templates = await send('GET', '/api/v1/issuance/templates');
    expect(templates.statusCode).toBe(200);
    const list = (
      templates.json() as {
        templates: Array<{ id: string; issuable: boolean; reason: string | null }>;
      }
    ).templates;
    expect(list.find((t) => t.id === T_STANDARD)).toMatchObject({ issuable: true });
    expect(list.find((t) => t.id === T_DRAFT)).toMatchObject({
      issuable: false,
      reason: 'template_not_published'
    });

    const body = {
      templateId: T_STANDARD,
      recipientName: 'Synthetic Http',
      recipientEmail: email('http')
    };
    expect((await send('POST', '/api/v1/credentials', body)).statusCode).toBe(400);
    expect(
      (
        await send(
          'POST',
          '/api/v1/credentials',
          { ...body, status: 'revoked' },
          { 'idempotency-key': key('http-mass') }
        )
      ).statusCode
    ).toBe(400);
    const created = await send('POST', '/api/v1/credentials', body, {
      'idempotency-key': key('http')
    });
    expect(created.statusCode).toBe(201);
    const credential = (
      created.json() as {
        credential: { id: string; rowVersion: number; integrity: { currentDigest: string } };
      }
    ).credential;
    const replay = await send('POST', '/api/v1/credentials', body, {
      'idempotency-key': key('http')
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { credential: { id: string } }).credential.id).toBe(credential.id);

    const detail = await send('GET', `/api/v1/credentials/${credential.id}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.body).not.toContain('legacy_record');
    const registry = await send('GET', `/api/v1/credentials?q=${credential.id}&includeTotal=true`);
    expect((registry.json() as { total: { count: number } }).total.count).toBe(1);
    const verification = await send(
      'GET',
      `/api/v1/verification?hash=${credential.integrity.currentDigest}`
    );
    expect(
      (verification.json() as { verification: { outcome: string } }).verification.outcome
    ).toBe('valid');
    expect((await send('GET', '/api/v1/verification?hash=zz')).statusCode).toBe(400);

    const noCsrf = await app.inject({
      method: 'POST',
      url: `/api/v1/credentials/${credential.id}/revoke`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: { expectedVersion: credential.rowVersion, reason: 'No CSRF' }
    });
    expect(noCsrf.statusCode).toBe(403);
    const revoke = await send('POST', `/api/v1/credentials/${credential.id}/revoke`, {
      expectedVersion: credential.rowVersion,
      reason: 'Synthetic HTTP revoke'
    });
    expect(revoke.statusCode).toBe(200);
    const stale = await send('POST', `/api/v1/credentials/${credential.id}/delete`, {
      expectedVersion: credential.rowVersion,
      reason: 'Synthetic stale',
      confirmId: credential.id
    });
    expect(stale.statusCode).toBe(409);
    const history = await send('GET', `/api/v1/credentials/${credential.id}/history`);
    expect(history.statusCode).toBe(200);
    const artifacts = await send('GET', `/api/v1/credentials/${credential.id}/artifacts`);
    expect(artifacts.body).not.toContain(email('http'));
  });

  it('denies anonymous, invited, disabled, and non-staff identities on every credential route', async () => {
    const target = (
      await one<{ id: string }>('select id from public.credentials where id like $1 limit 1', [
        `${PREFIX}-%`
      ])
    ).id;
    const someRecipient = '00000000-0000-4000-8000-000000000000';
    const reads = [
      '/api/v1/issuance/templates',
      '/api/v1/credentials?limit=1',
      `/api/v1/credentials/${target}`,
      `/api/v1/credentials/${target}/history`,
      `/api/v1/credentials/${target}/artifacts`,
      `/api/v1/verification?id=${target}`,
      '/api/v1/recipients?limit=1',
      `/api/v1/recipients/${someRecipient}`,
      `/api/v1/recipients/${someRecipient}/credentials`,
      '/api/v1/credential-settings'
    ];
    const writes: Array<['POST' | 'PUT' | 'PATCH', string]> = [
      ['POST', '/api/v1/credentials'],
      ['POST', `/api/v1/credentials/${target}/corrections`],
      ['POST', `/api/v1/credentials/${target}/revoke`],
      ['POST', `/api/v1/credentials/${target}/restore`],
      ['POST', `/api/v1/credentials/${target}/delete`],
      ['POST', '/api/v1/recipients'],
      ['PATCH', `/api/v1/recipients/${someRecipient}`],
      ['PUT', '/api/v1/credential-settings'],
      ['POST', '/api/v1/credential-settings/activate-legacy']
    ];
    const sessions: Record<string, string> = { anonymous: `eb_csrf=${csrf}` };
    for (const who of ['invited', 'disabled', 'noProfile'] as const) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          cookie: `eb_csrf=${csrf}`
        },
        payload: { email: staff[who].email, password: PASSWORD }
      });
      sessions[who] = [
        `eb_csrf=${csrf}`,
        ...response.cookies.map((c) => `${c.name}=${c.value}`)
      ].join('; ');
    }
    for (const [who, sessionCookie] of Object.entries(sessions)) {
      for (const url of reads) {
        const r = await app.inject({ method: 'GET', url, headers: { cookie: sessionCookie } });
        expect({ who, url, status: [401, 403].includes(r.statusCode) }).toEqual({
          who,
          url,
          status: true
        });
        expect(r.body).not.toContain(PREFIX + '-2');
      }
      for (const [method, url] of writes) {
        const r = await app.inject({
          method,
          url,
          headers: {
            cookie: sessionCookie,
            'content-type': 'application/json',
            'x-csrf-token': csrf,
            'idempotency-key': key(`deny-${who}`)
          },
          payload: {}
        });
        expect({ who, method, url, status: [401, 403].includes(r.statusCode) }).toEqual({
          who,
          method,
          url,
          status: true
        });
      }
    }
  });

  it('normalizes client-supplied correlation ids in audit and events and exposes layout inheritance', async () => {
    const templates = (
      (await send('GET', '/api/v1/issuance/templates')).json() as {
        templates: Array<{ id: string; certificateLayout: string; certificateSection: boolean }>;
      }
    ).templates;
    expect(templates.find((t) => t.id === T_STANDARD)).toMatchObject({
      certificateLayout: 'template_version',
      certificateSection: true
    });
    expect(templates.find((t) => t.id === T_INHERIT)).toMatchObject({
      certificateLayout: 'organization_default',
      certificateSection: false
    });
    const created = await send(
      'POST',
      '/api/v1/credentials',
      {
        templateId: T_STANDARD,
        recipientName: 'Synthetic Correlation',
        recipientEmail: email('correlation')
      },
      {
        'idempotency-key': key('correlation'),
        'x-request-id': `corr ${RUN} <x> ${email('leak')}`
      }
    );
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { credential: { id: string } }).credential.id;
    const audit = await one<{ metadata: Record<string, unknown> }>(
      `select metadata from public.audit_logs where entity_type = 'credential' and entity_id = $1`,
      [id]
    );
    const event = await one<{ request_id: string }>(
      `select request_id from public.credential_events where credential_id = $1`,
      [id]
    );
    expect(audit.metadata.requestId).toMatch(/^corr_[A-Z0-9]+__x__/);
    expect(event.request_id).toBe(audit.metadata.requestId);
    expect(JSON.stringify(audit.metadata)).not.toContain('@');
    expect(event.request_id).not.toContain('@');
    expect(audit.metadata).toMatchObject({
      templateId: T_STANDARD,
      certificateLayoutSource: 'template_version'
    });
  });

  it('rejects a session whose staff profile is disabled after login', async () => {
    const revocableCookie = await login(staff.revocable.email);
    const ok = await app.inject({
      method: 'GET',
      url: '/api/v1/credentials?limit=1',
      headers: { cookie: revocableCookie }
    });
    expect(ok.statusCode).toBe(200);
    const admin = createServiceSupabaseClient(config);
    const r = await admin
      .from('staff_profiles')
      .update({ status: 'disabled', is_active: false, disabled_at: new Date().toISOString() })
      .eq('id', staff.revocable.id);
    expect(r.error).toBeNull();
    const denied = await app.inject({
      method: 'GET',
      url: '/api/v1/credentials?limit=1',
      headers: { cookie: revocableCookie }
    });
    expect([401, 403]).toContain(denied.statusCode);
  });
});

describe('legacy migration conflict resolution (synthetic, end to end)', () => {
  it('reviews, rejects stale or disallowed plans, resolves atomically, and reconciles', async () => {
    const target = verifyMigrationTarget({
      env: process.env,
      confirmTarget: STAGING,
      intent: 'write',
      sourceLabel: 'synthetic'
    });
    destination = openVerifiedDestination(target);
    migrationFixture = await prepareFixture(MIGRATION_NS);
    const plan1 = migrationFixture.plan;
    await applyMigrationPlan({
      plan: plan1,
      archives: migrationFixture.archives,
      assetBytes: migrationFixture.assetBytes,
      destination,
      mode: 'apply',
      allowBlockedRecords: true,
      batchSize: 25
    });
    expect((await reviewConflicts(plan1, destination)).conflicts).toEqual([]);
    const [alpha1, alpha2] = migrationFixture.snapshot.expected.importableActive as [
      string,
      string
    ];

    // V2 revokes a migrated credential: keep_destination is the only decision.
    const migrated = await inReadTransaction(pool, (q) => loadCredential(q, alpha2));
    await transitionCredential(pool, alpha2, 'revoke', {
      actorStaffId: staff.active.id,
      reason: 'Synthetic V2 revocation',
      expectedVersion: migrated!.rowVersion,
      requestId: 'zzp5-conflict'
    });
    // A V2 correction of a migrated credential is not a migration conflict.
    const m1 = await inReadTransaction(pool, (q) => loadCredential(q, alpha1));
    await correctCredential(
      pool,
      alpha1,
      { evidenceText: 'Synthetic V2 note' },
      {
        actorStaffId: staff.active.id,
        reason: 'Synthetic V2 correction',
        expectedVersion: m1!.rowVersion,
        requestId: 'zzp5-conflict'
      }
    );
    const review1 = await reviewConflicts(plan1, destination);
    expect(review1.conflicts.map((c) => [c.destinationKey, c.fields, c.allowedDecisions])).toEqual([
      [alpha2, ['status'], ['keep_destination']]
    ]);
    const plan = (
      decision: string,
      review = review1,
      conflictId = review.conflicts[0]!.conflictId
    ) => ({
      format: RESOLUTION_FORMAT,
      manifestHash: review.manifestHash,
      planHash: review.planHash,
      reviewHash: review.reviewHash,
      decisions: [{ conflictId, decision, confirmed: true, reason: 'Synthetic reviewed decision' }]
    });
    await expect(
      applyResolutionPlan({
        plan: plan1,
        resolution: plan('accept_source'),
        destination,
        actorStaffId: staff.active.id,
        requestId: 'zzp5-r0'
      })
    ).rejects.toMatchObject({ code: 'resolution_not_allowed' });
    await expect(
      applyResolutionPlan({
        plan: plan1,
        resolution: plan('keep_destination'),
        destination,
        actorStaffId: staff.invited.id,
        requestId: 'zzp5-r0'
      })
    ).rejects.toMatchObject({ code: 'resolution_actor_not_active' });
    const kept = await applyResolutionPlan({
      plan: plan1,
      resolution: plan('keep_destination'),
      destination,
      actorStaffId: staff.active.id,
      requestId: 'zzp5-r1'
    });
    expect(kept.applied).toHaveLength(1);
    expect(kept.summary).toEqual({ accepted: 0, retained: 1, unresolved: 0 });
    expect(kept.unresolved).toEqual([]);
    await expect(
      applyResolutionPlan({
        plan: plan1,
        resolution: plan('keep_destination'),
        destination,
        actorStaffId: staff.active.id,
        requestId: 'zzp5-r1'
      })
    ).rejects.toMatchObject({ code: 'resolution_plan_stale' });
    const report1 = await reconcile({
      plan: plan1,
      archives: migrationFixture.archives,
      destination,
      mode: 'verify'
    });
    expect(report1.discrepancies).toEqual([]);
    expect(report1.resolvedConflicts).toBe(1);
    const rerun = await applyMigrationPlan({
      plan: plan1,
      archives: migrationFixture.archives,
      assetBytes: migrationFixture.assetBytes,
      destination,
      mode: 'apply',
      allowBlockedRecords: true,
      batchSize: 25
    });
    expect(rerun.outcomes.credential!.blocked).toBe(0);
    expect(rerun.outcomes.credential!.updated).toBe(0);

    // V1 revoked alpha1 after the import: accept_source revokes it through the engine.
    const changed = await prepareFixture(MIGRATION_NS, (files) =>
      editBadges(files, (badges) =>
        badges.map((b) =>
          (b as { id?: string }).id === alpha1 ? { ...(b as object), status: 'revoked' } : b
        )
      )
    );
    const review2 = await reviewConflicts(changed.plan, destination);
    const alphaConflict = review2.conflicts.find((c) => c.destinationKey === alpha1)!;
    expect(alphaConflict).toMatchObject({
      allowedDecisions: ['accept_source', 'keep_destination'],
      acceptEffect: 'lifecycle:revoke'
    });
    const resolution2 = plan('accept_source', review2, alphaConflict.conflictId);

    // Race the resolution against a correction of the same credential: exactly one wins.
    const current = await inReadTransaction(pool, (q) => loadCredential(q, alpha1));
    const race = await Promise.allSettled([
      applyResolutionPlan({
        plan: changed.plan,
        resolution: resolution2,
        destination,
        actorStaffId: staff.active.id,
        requestId: 'zzp5-r2'
      }),
      correctCredential(
        poolB,
        alpha1,
        { evidenceText: 'Synthetic racing note' },
        {
          actorStaffId: staff.active.id,
          reason: 'Synthetic racing correction',
          expectedVersion: current!.rowVersion,
          requestId: 'zzp5-r2'
        }
      )
    ]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    if (race[0].status === 'rejected') {
      expect(race[0].reason).toMatchObject({ code: 'resolution_plan_stale' });
      const fresh = await reviewConflicts(changed.plan, destination);
      const freshConflict = fresh.conflicts.find((c) => c.destinationKey === alpha1)!;
      await applyResolutionPlan({
        plan: changed.plan,
        resolution: plan('accept_source', fresh, freshConflict.conflictId),
        destination,
        actorStaffId: staff.active.id,
        requestId: 'zzp5-r3'
      });
    }
    const resolved = await inReadTransaction(pool, (q) => loadCredential(q, alpha1));
    expect(resolved!.status).toBe('revoked');
    expect(
      (await reviewConflicts(changed.plan, destination)).conflicts.find(
        (c) => c.destinationKey === alpha1
      )
    ).toBeUndefined();
    const rows = await pool.query(
      `select decision, record_kind, actor_staff_id from public.legacy_conflict_resolutions
        where synthetic_namespace = $1 order by resolved_at`,
      [MIGRATION_NS]
    );
    expect(rows.rows.map((r) => r.decision)).toEqual(['keep_destination', 'accept_source']);
    const events = await pool.query(
      `select event_type, source from public.credential_events where credential_id = $1 order by occurred_at, id`,
      [alpha1]
    );
    expect(events.rows.map((r) => r.event_type)).toEqual(
      expect.arrayContaining(['corrected', 'revoked', 'legacy_conflict_resolved'])
    );
    expect(events.rows.find((r) => r.event_type === 'revoked')!.source).toBe(
      'legacy_conflict_resolution'
    );
    const audit = await one<{ n: string }>(
      `select count(*) as n from public.audit_logs where action = 'legacy_conflict.resolve' and metadata ->> 'syntheticRun' = $1`,
      [MIGRATION_NS]
    );
    expect(audit.n).toBe('2');
  }, 300_000);
});
