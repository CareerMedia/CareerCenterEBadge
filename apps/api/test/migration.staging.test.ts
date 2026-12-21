/**
 * Hosted staging synthetic migration certification (Phase 4).
 *
 * Run only via `npm run test:migration-staging`. Writes ZZ-namespaced synthetic
 * records to the authoritative staging project and removes them afterwards
 * with the guarded cleanup. Never touches production or real data.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTHORITATIVE_SUPABASE_PROJECTS } from '../../../shared/src/index.js';
import { createPublishableSupabaseClient } from '../src/infra/supabase/index.js';
import { applyMigrationPlan, type ApplyOptions } from '../src/modules/migration/apply.js';
import { hashCanonical } from '../src/modules/migration/canonical.js';
import type { PgStorageDestination } from '../src/modules/migration/destination-pg.js';
import {
  openVerifiedDestination,
  verifyMigrationTarget,
  type VerifiedTarget
} from '../src/modules/migration/guard.js';
import { prepareMigration, type PreparedMigration } from '../src/modules/migration/pipeline.js';
import { reconcile } from '../src/modules/migration/verify.js';
import { writeSyntheticSnapshot } from './fixtures/legacy-v1-synthetic.js';

if (process.env.V2_MIGRATION_STAGING !== '1') {
  throw new Error('migration.staging.test.ts must be run via npm run test:migration-staging.');
}

const STAGING = AUTHORITATIVE_SUPABASE_PROJECTS.staging;
const PROTECTED_STAFF = '9cd1060a-29b9-40b4-b205-5ec2fb288206';
const PROTECTED_DISABLED = 'bb152464-31f5-485c-8f33-d048af1eed8e';
const NAMESPACE = `ZZH${Date.now().toString(36).toUpperCase()}`;

let target: VerifiedTarget;
let destination: PgStorageDestination;
let prepared: PreparedMigration;
let snapshotDir: string;
let protectedBefore: string;
let schemaMetaBefore: string;

const count = async (sql: string, values: unknown[] = []) =>
  Number((await destination.query<{ n: string }>(sql, values)).rows[0]!.n);

const businessCounts = async () => ({
  credentials: await count(`select count(*) as n from public.credentials where id like $1`, [
    `${NAMESPACE}%`
  ]),
  artifacts: await count(
    `select count(*) as n from public.credential_artifacts where credential_id like $1`,
    [`${NAMESPACE}%`]
  ),
  settings: await count(`select count(*) as n from public.app_settings where key like $1`, [
    `zz\\_synthetic\\_${NAMESPACE.toLowerCase()}\\_%`
  ]),
  archives: await count(`select count(*) as n from public.assets where object_path like $1`, [
    `zz-synthetic/${NAMESPACE.toLowerCase()}/%`
  ]),
  runs: await count(
    `select count(*) as n from public.legacy_migration_runs where synthetic_namespace = $1`,
    [NAMESPACE]
  )
});

const protectedState = async () =>
  JSON.stringify(
    (
      await destination.query(
        `select u.id, u.email_confirmed_at is not null as confirmed, u.banned_until, u.updated_at, to_jsonb(p) as profile
           from auth.users u left join public.staff_profiles p on p.id = u.id
          where u.id = any($1::uuid[]) order by u.id`,
        [[PROTECTED_STAFF, PROTECTED_DISABLED]]
      )
    ).rows
  );

function options(extra: Partial<ApplyOptions> = {}): ApplyOptions {
  return {
    plan: prepared.plan,
    archives: prepared.archives,
    assetBytes: prepared.assetBytes,
    destination,
    mode: 'apply',
    allowBlockedRecords: true,
    batchSize: 5,
    ...extra
  };
}

beforeAll(async () => {
  delete process.env.DATABASE_SSL_REJECT_UNAUTHORIZED;
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  target = verifyMigrationTarget({
    env: process.env,
    confirmTarget: STAGING,
    intent: 'write',
    sourceLabel: 'synthetic'
  });
  expect(target.config.EMAIL_DELIVERY_ENABLED).toBe(false);
  destination = openVerifiedDestination(target);
  snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebadges-hosted-migration-'));
  writeSyntheticSnapshot(snapshotDir, { namespace: NAMESPACE });
  prepared = await prepareMigration({
    snapshotDir,
    plan: { sourceLabel: 'synthetic', syntheticNamespace: NAMESPACE }
  });
  protectedBefore = await protectedState();
  schemaMetaBefore = JSON.stringify(
    (await destination.query(`select * from public.app_schema_meta order by 1`)).rows
  );
});

afterAll(async () => {
  if (destination) {
    try {
      await destination.cleanupSyntheticNamespace(NAMESPACE);
    } finally {
      await destination.close();
    }
  }
  if (snapshotDir) fs.rmSync(snapshotDir, { recursive: true, force: true });
});

describe('hosted staging synthetic migration', () => {
  it('connects only to the verified staging project over verified TLS', async () => {
    expect(target.projectRef).toBe(STAGING);
    expect(target.tls).toMatchObject({ mode: 'verified', rejectUnauthorized: true });
    const tls = await destination.tlsStatus();
    expect(tls).toMatchObject({ encrypted: true, authorized: true });
    expect(tls.protocol).toMatch(/^TLSv1\.[23]$/);
    expect(destination.label).toBe(`supabase:${STAGING}`);
    expect(prepared.plan.sourceLabel).toBe('synthetic');
    expect(prepared.plan.credentials.every((c) => c.id.startsWith(NAMESPACE))).toBe(true);
    expect(
      prepared.plan.recipients.every(
        (r) => !r.emailNormalized || r.emailNormalized.endsWith('.invalid')
      )
    ).toBe(true);
  });

  it('denies anonymous access to migration metadata and credentials', async () => {
    const anon = createPublishableSupabaseClient(target.config);
    for (const table of [
      'legacy_migration_runs',
      'legacy_migration_records',
      'credentials',
      'recipients',
      'credential_artifacts',
      'app_settings',
      'assets'
    ]) {
      const { data, error } = await anon.from(table).select('*').limit(1);
      expect(Boolean(error) || (Array.isArray(data) && data.length === 0)).toBe(true);
    }
    const { data } = await anon.storage.from('private-assets').list('zz-synthetic');
    expect(data ?? []).toEqual([]);
  });

  it('dry run reads without writing', async () => {
    const before = await businessCounts();
    const dry = await reconcile({
      plan: prepared.plan,
      archives: prepared.archives,
      destination,
      mode: 'dry_run'
    });
    expect(await businessCounts()).toEqual(before);
    expect(dry.categories.credentials_active!.missing).toBe(
      prepared.plan.counts.plannedActiveCredentials
    );
    expect(dry.accounting.unaccounted).toBe(0);
  });

  it('enforces one run per plan across processes', async () => {
    const other = openVerifiedDestination(target);
    try {
      expect(await destination.tryLock(prepared.plan.planHash)).toBe(true);
      expect(await other.tryLock(prepared.plan.planHash)).toBe(false);
      await destination.unlock(prepared.plan.planHash);
      expect(await other.tryLock(prepared.plan.planHash)).toBe(true);
      await other.unlock(prepared.plan.planHash);
    } finally {
      await other.close();
    }
  });

  it('recovers from an interruption (mid-transaction) and an orphaned uploaded object', async () => {
    const archive = prepared.archives[0]!;
    expect(
      await destination.putObject(
        'private-assets',
        archive.objectPath,
        archive.bytes,
        archive.mimeType
      )
    ).toBe('created');

    await expect(
      applyMigrationPlan(
        options({ interruptAt: { stage: 'credentials', afterItems: 7, insideTransaction: true } })
      )
    ).rejects.toMatchObject({ code: 'injected_interruption' });
    const runs = await destination.getRunsForPlan(prepared.plan.planHash);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: 'interrupted',
      stage: 'credentials',
      errorCode: 'injected_interruption'
    });
    expect((await businessCounts()).credentials).toBe(5);

    await expect(applyMigrationPlan(options())).rejects.toMatchObject({
      code: 'incomplete_run_exists'
    });
    const resumed = await applyMigrationPlan(options({ mode: 'resume' }));
    expect(resumed).toMatchObject({
      runId: runs[0]!.id,
      attempt: 2,
      status: 'completed_with_blocked_records'
    });
    const records = await destination.listRunRecords(resumed.runId);
    expect(records.find((r) => r.destinationKey === archive.assetId)).toMatchObject({
      outcome: 'created',
      detailCode: 'object_preexisting_verified'
    });

    const report = await reconcile({
      plan: prepared.plan,
      archives: prepared.archives,
      destination,
      mode: 'verify'
    });
    expect(report.discrepancies).toEqual([]);
    expect(report.status).toBe('RECONCILED_WITH_BLOCKED_RECORDS');
    expect(report.checks.every((c) => c.pass)).toBe(true);
    const counts = await businessCounts();
    expect(counts.credentials).toBe(prepared.plan.credentials.length);
    expect(counts.artifacts).toBe(prepared.plan.counts.plannedArtifacts);
    expect(counts.settings).toBe(prepared.plan.settings.length);
    expect(counts.archives).toBe(prepared.plan.archives.length);
  });

  it('is idempotent on rerun', async () => {
    const before = await businessCounts();
    const rerun = await applyMigrationPlan(options());
    for (const [kind, outcome] of Object.entries(rerun.outcomes)) {
      if (kind.startsWith('blocked_')) continue;
      expect({ kind, created: outcome.created, updated: outcome.updated }).toEqual({
        kind,
        created: 0,
        updated: 0
      });
    }
    expect(rerun.objectsUploaded).toBe(0);
    const after = await businessCounts();
    expect({ ...after, runs: 0 }).toEqual({ ...before, runs: 0 });
    expect(after.runs).toBe(before.runs + 1);
  });

  it('never overwrites a legacy setting edited in V2', async () => {
    const key = `zz_synthetic_${NAMESPACE.toLowerCase()}_legacy_v1_email_settings`;
    const original = (
      await destination.query<{ value: unknown }>(
        'select value from public.app_settings where key = $1',
        [key]
      )
    ).rows[0]!.value;
    expect(
      await destination.read((tx) =>
        tx.wasWrittenByMigration('setting', key, hashCanonical(original))
      )
    ).toBe(true);
    await destination.query(
      `update public.app_settings set value = value || '{"editedInV2": true}'::jsonb where key = $1`,
      [key]
    );
    try {
      const run = await applyMigrationPlan(options());
      expect(run.conflicts).toContainEqual({
        kind: 'setting',
        key: `setting:${key}`,
        code: 'setting_conflict'
      });
      const current = (
        await destination.query<{ value: Record<string, unknown> }>(
          'select value from public.app_settings where key = $1',
          [key]
        )
      ).rows[0]!.value;
      expect(current.editedInV2).toBe(true);
    } finally {
      await destination.query('update public.app_settings set value = $2::jsonb where key = $1', [
        key,
        JSON.stringify(original)
      ]);
    }
  });

  it('preserves ids, slugs, deleted reservations, and immutability in the database', async () => {
    const id = `${NAMESPACE}-2025-0001`;
    const row = (
      await destination.query<{
        id: string;
        slug: string;
        status: string;
        issuance_source: string;
        legacy_record: Record<string, unknown>;
      }>(
        `select id, slug, status, issuance_source, legacy_record from public.credentials where id = $1`,
        [id]
      )
    ).rows[0]!;
    const planned = prepared.plan.credentials.find((c) => c.id === id)!;
    expect(row).toMatchObject({
      id,
      slug: planned.slug,
      status: 'valid',
      issuance_source: 'admin'
    });
    expect(row.legacy_record.publicUrl).toBe(planned.legacyRecord.publicUrl);
    const reserved = await count(
      `select count(*) as n from public.credentials where id like $1 and status = 'identifier_reserved' and deleted_at is not null`,
      [`${NAMESPACE}%`]
    );
    expect(reserved).toBe(2);

    await expect(
      destination.query(`update public.credentials set slug = slug || '-x' where id = $1`, [id])
    ).rejects.toThrow(/immutable/);
    await expect(
      destination.query(`update public.credentials set legacy_record = '{}'::jsonb where id = $1`, [
        id
      ])
    ).rejects.toThrow(/immutable/);
    await expect(
      destination.query(
        `update public.badge_template_versions set snapshot = '{}'::jsonb where id = $1`,
        [planned.templateVersionId]
      )
    ).rejects.toThrow(/immutable/);
    await expect(
      destination.query(`delete from public.badge_template_versions where id = $1`, [
        planned.templateVersionId
      ])
    ).rejects.toThrow();
  });

  it('stores preservation archives privately and never stores the legacy Brevo key', async () => {
    const leaked = await count(
      `select count(*) as n from public.app_settings where key like $1 and value::text ~ 'xkeysib-'`,
      [`zz\\_synthetic\\_${NAMESPACE.toLowerCase()}\\_%`]
    );
    expect(leaked).toBe(0);
    const publicArchives = await count(
      `select count(*) as n from public.assets where bucket = 'public-assets' and object_path like $1`,
      [`zz-synthetic/${NAMESPACE.toLowerCase()}/%`]
    );
    expect(publicArchives).toBe(0);
    const archive = prepared.archives.find((a) => a.category === 'email_delivery_log')!;
    const bytes = await destination.getObject('private-assets', archive.objectPath);
    expect(bytes?.toString('utf8')).not.toContain('xkeysib-');
    const anon = createPublishableSupabaseClient(target.config);
    const { data } = await anon.storage.from('private-assets').download(archive.objectPath);
    expect(data).toBeNull();
    const { data: signed } = await anon.storage
      .from('private-assets')
      .createSignedUrl(archive.objectPath, 60);
    expect(signed).toBeNull();
    const publicUrl = anon.storage.from('private-assets').getPublicUrl(archive.objectPath)
      .data.publicUrl;
    const response = await fetch(publicUrl);
    expect(response.ok).toBe(false);
    expect((await response.text()).includes('xkeysib')).toBe(false);
  });

  it('leaves protected staff accounts and the readiness contract unchanged', async () => {
    expect(await protectedState()).toBe(protectedBefore);
    expect(
      JSON.stringify(
        (await destination.query(`select * from public.app_schema_meta order by 1`)).rows
      )
    ).toBe(schemaMetaBefore);
  });

  it('cleans up the synthetic namespace completely (shared immutable synthetic catalog is retained)', async () => {
    const result = await destination.cleanupSyntheticNamespace(NAMESPACE);
    expect(result.credentialsDeleted).toBe(prepared.plan.credentials.length);
    // Initial (interrupted + resumed) run, idempotent rerun, and the setting-conflict rerun.
    expect(result.runsDeleted).toBe(3);
    expect(await businessCounts()).toEqual({
      credentials: 0,
      artifacts: 0,
      settings: 0,
      archives: 0,
      runs: 0
    });
    const objects = await destination.getObject('private-assets', prepared.archives[0]!.objectPath);
    expect(objects).toBeNull();
    const recipients = await count(
      `select count(*) as n from public.recipients where id = any($1::uuid[])`,
      [prepared.plan.recipients.map((r) => r.id)]
    );
    expect(recipients).toBe(0);
    const nonSyntheticTemplates = await count(
      `select count(*) as n from public.badge_templates where id not like 'zz-synthetic%'`
    );
    expect(nonSyntheticTemplates).toBe(0);
    expect(await protectedState()).toBe(protectedBefore);
  });
});
