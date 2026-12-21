import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTHORITATIVE_SUPABASE_PROJECTS } from '../../../shared/src/index.js';
import { resolveMigrationsDir } from '../src/infra/supabase/index.js';
import { applyMigrationPlan } from '../src/modules/migration/apply.js';
import { MemoryDestination } from '../src/modules/migration/destination.js';
import { sanitizeMigrationMessage } from '../src/modules/migration/errors.js';
import {
  PHASE4_AUTHORIZED_SNAPSHOT_APPLY_ENABLED,
  verifyMigrationTarget
} from '../src/modules/migration/guard.js';
import {
  assertNoRecipientData,
  buildInventory,
  buildLegacyUrlManifest,
  buildPlanSummary,
  renderMarkdownReport,
  writeReportFile
} from '../src/modules/migration/reports.js';
import { reconcile } from '../src/modules/migration/verify.js';
import { SYNTHETIC_FAKE_BREVO_KEY } from './fixtures/legacy-v1-synthetic.js';
import { cleanupTempDirs, prepareFixture, tempDir } from './migration-helpers.js';

afterEach(cleanupTempDirs);

const STAGING = AUTHORITATIVE_SUPABASE_PROJECTS.staging;
const PRODUCTION = AUTHORITATIVE_SUPABASE_PROJECTS.production;
const moduleDir = path.resolve(import.meta.dirname, '../src/modules/migration');
const repoRoot = path.resolve(import.meta.dirname, '../../..');

const stagingEnv = {
  APP_ENV: 'local',
  APP_BASE_URL: 'http://127.0.0.1:8787',
  NODE_ENV: 'development',
  EMAIL_DELIVERY_ENABLED: 'false',
  SUPABASE_URL: `https://${STAGING}.supabase.co`,
  SUPABASE_SECRET_KEY: 'sb_secret_synthetic',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_synthetic',
  DATABASE_URL: `postgresql://postgres.${STAGING}:synth@aws-0-us-west-1.pooler.supabase.com:6543/postgres`
};

const target = (
  env: Record<string, string | undefined>,
  extra: Partial<Parameters<typeof verifyMigrationTarget>[0]> = {}
) =>
  verifyMigrationTarget({
    env,
    confirmTarget: STAGING,
    intent: 'write',
    sourceLabel: 'synthetic',
    ...extra
  });

describe('destination guard', () => {
  it('accepts only the authoritative staging project with verified TLS and explicit confirmation', () => {
    const verified = target(stagingEnv);
    expect(verified.projectRef).toBe(STAGING);
    expect(verified.tls).toMatchObject({ mode: 'verified', rejectUnauthorized: true });
  });

  it('rejects production by APP_ENV, by Supabase URL, and by database URL', () => {
    expect(() => target({ ...stagingEnv, APP_ENV: 'production' })).toThrow();
    expect(() =>
      target({ ...stagingEnv, SUPABASE_URL: `https://${PRODUCTION}.supabase.co` })
    ).toThrow();
    expect(() =>
      target({
        ...stagingEnv,
        DATABASE_URL: `postgresql://postgres:synth@db.${PRODUCTION}.supabase.co:5432/postgres`
      })
    ).toThrow();
    expect(() =>
      target({
        ...stagingEnv,
        DATABASE_URL_MIGRATE: `postgresql://postgres.${PRODUCTION}:synth@aws-0-us-west-1.pooler.supabase.com:5432/postgres`
      })
    ).toThrow();
  });

  it('rejects unknown projects, unverifiable URLs, and missing confirmation', () => {
    expect(() =>
      target({ ...stagingEnv, SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co' })
    ).toThrow();
    expect(() =>
      target({ ...stagingEnv, DATABASE_URL: 'postgresql://postgres:synth@localhost:5432/postgres' })
    ).toThrow();
    expect(() => target(stagingEnv, { confirmTarget: undefined })).toThrow(/confirm-target/);
    expect(() => target(stagingEnv, { confirmTarget: PRODUCTION })).toThrow(/confirm-target/);
  });

  it('rejects disabled TLS verification', () => {
    expect(() => target({ ...stagingEnv, DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' })).toThrow(
      /TLS/
    );
    expect(() => target({ ...stagingEnv, NODE_TLS_REJECT_UNAUTHORIZED: '0' })).toThrow(/TLS/);
  });

  it('refuses to write a real (authorized) snapshot during Phase 4 but allows read-only verification', () => {
    expect(PHASE4_AUTHORIZED_SNAPSHOT_APPLY_ENABLED).toBe(false);
    expect(() => target(stagingEnv, { sourceLabel: 'authorized_snapshot' })).toThrow(
      /not authorized/
    );
    expect(() =>
      target(stagingEnv, { sourceLabel: 'authorized_snapshot', intent: 'read' })
    ).not.toThrow();
  });

  it('never includes secrets or connection strings in guard errors', () => {
    try {
      target({
        ...stagingEnv,
        DATABASE_URL: `postgresql://postgres:supersecretpw@db.${PRODUCTION}.supabase.co:5432/postgres`
      });
      expect.unreachable();
    } catch (error) {
      expect(String((error as Error).message)).not.toContain('supersecretpw');
      expect(String((error as Error).message)).not.toContain('postgresql://');
    }
  });
});

describe('secrets and privacy', () => {
  it('redacts secrets and emails from error messages', () => {
    const message = sanitizeMigrationMessage(
      new Error(
        `failed postgresql://postgres:pw@db.x.supabase.co:5432/postgres for a@b.example.invalid key ${SYNTHETIC_FAKE_BREVO_KEY}`
      )
    );
    expect(message).not.toContain('pw@');
    expect(message).not.toContain('a@b.example.invalid');
    expect(message).not.toContain(SYNTHETIC_FAKE_BREVO_KEY);
  });

  it('default reports contain no recipient names, emails, name-derived slugs, or secrets', async () => {
    const prepared = await prepareFixture('ZZSEC');
    const destination = new MemoryDestination();
    const apply = await applyMigrationPlan({
      plan: prepared.plan,
      archives: prepared.archives,
      assetBytes: prepared.assetBytes,
      destination,
      mode: 'apply',
      allowBlockedRecords: true
    });
    const reconciliation = await reconcile({
      plan: prepared.plan,
      archives: prepared.archives,
      destination,
      mode: 'verify'
    });
    const outputs = [
      JSON.stringify(buildInventory(prepared.manifest, prepared.source)),
      JSON.stringify(buildPlanSummary(prepared.plan)),
      JSON.stringify(apply),
      JSON.stringify(reconciliation),
      renderMarkdownReport({ title: 't', plan: prepared.plan, apply, reconciliation })
    ];
    for (const text of outputs) {
      expect(() => assertNoRecipientData(text, prepared.plan)).not.toThrow();
      expect(text).not.toMatch(/@[a-z.]*example\.invalid/i);
      expect(text).not.toContain(SYNTHETIC_FAKE_BREVO_KEY);
      expect(text).not.toContain('Zoë');
    }
  });

  it('refuses to write report text that leaks recipient data, but allows explicitly private outputs', async () => {
    const prepared = await prepareFixture('ZZSEC');
    const dir = tempDir();
    const manifest = JSON.stringify(buildLegacyUrlManifest(prepared.plan));
    expect(() => writeReportFile(dir, 'leak.json', manifest, prepared.plan)).toThrow(/refusing/);
    expect(() =>
      writeReportFile(dir, 'x.md', 'contact avery@learners.example.invalid', prepared.plan)
    ).toThrow(/refusing/);
    const file = writeReportFile(
      dir,
      'legacy-url-manifest.private.json',
      manifest,
      prepared.plan,
      true
    );
    expect((fs.statSync(file).mode & 0o777).toString(8)).toBe('600');
    expect(() => writeReportFile(dir, '../escape.json', '{}')).toThrow();
  });

  it('keeps private exports out of public storage', async () => {
    const prepared = await prepareFixture('ZZSEC');
    const destination = new MemoryDestination();
    await applyMigrationPlan({
      plan: prepared.plan,
      archives: prepared.archives,
      assetBytes: prepared.assetBytes,
      destination,
      mode: 'apply',
      allowBlockedRecords: true
    });
    const publicObjects = [...destination.objects.entries()].filter(([key]) =>
      key.startsWith('public-assets/')
    );
    const privateObjects = [...destination.objects.entries()].filter(([key]) =>
      key.startsWith('private-assets/')
    );
    expect(privateObjects.length).toBe(prepared.plan.archives.length);
    for (const [key, object] of publicObjects) {
      expect(object.mimeType).toMatch(/^image\//);
      expect(key).toMatch(
        /^public-assets\/zz-synthetic\/legacy-v1\/[a-f0-9]{64}\.(png|svg|jpg|webp)$/
      );
    }
    for (const [, object] of [...destination.objects.entries()]) {
      expect(object.bytes.toString('utf8')).not.toContain(SYNTHETIC_FAKE_BREVO_KEY);
    }
    for (const archive of prepared.plan.archives) expect(archive.objectPath).not.toMatch(/^public/);
  });
});

describe('no side channels', () => {
  const sources = fs
    .readdirSync(moduleDir)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => [f, fs.readFileSync(path.join(moduleDir, f), 'utf8')] as const);
  const runner = fs.readFileSync(
    path.join(repoRoot, 'scripts/v2/legacy-migration-runner.ts'),
    'utf8'
  );
  const all = [...sources, ['legacy-migration-runner.ts', runner] as const];
  const specifiers = (text: string) =>
    [...text.matchAll(/(?:from\s+|import\(\s*|require\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]!);
  // coverage.ts is a static documentation table that names V1 components in prose.
  const stripComments = (text: string) =>
    text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const code = all
    .filter(([file]) => file !== 'coverage.ts')
    .map(([file, text]) => [file, stripComments(text)] as const);

  it('the migration engine has no email capability', () => {
    for (const [file, text] of all) {
      const bad = specifiers(text).filter((s) =>
        /nodemailer|brevo|mailer|modules\/email|award-email/i.test(s)
      );
      expect({ file, bad }).toEqual({ file, bad: [] });
    }
    for (const [file, text] of code) {
      expect({
        file,
        hit: /sendMail\(|sendTransacEmail|api\.brevo\.com|createTransport/i.test(text)
      }).toEqual({ file, hit: false });
    }
  });

  it('the migration engine never uses legacy GitHub synchronization or network fetches', () => {
    for (const [file, text] of all) {
      const bad = specifiers(text).filter((s) =>
        /github|octokit|child_process|node:https?$|^https?$|node:net|lib\//.test(s)
      );
      expect({ file, bad }).toEqual({ file, bad: [] });
    }
    for (const [file, text] of code) {
      expect({
        file,
        hit: /api\.github\.com|GITHUB_TOKEN|badge-data|\bfetch\(/.test(text)
      }).toEqual({ file, hit: false });
    }
  });

  it('keeps legacy_record and recipient data out of every route and the web client', () => {
    const roots = ['apps/api/src', 'apps/web/src', 'shared/src'].map((d) => path.join(repoRoot, d));
    // Phase 5: the staff-only credential engine reads these columns through its
    // repository and maps them into explicit views; its routes never touch them.
    const credentialEngineReaders = new Set(
      [
        'issuance.ts',
        'lifecycle.ts',
        'records.ts',
        'registry.ts',
        'repository.ts',
        'verification.ts',
        'views.ts'
      ].map((f) => path.join(repoRoot, 'apps/api/src/modules/credentials', f))
    );
    const offenders: string[] = [];
    for (const root of roots) {
      for (const rel of fs.readdirSync(root, { recursive: true }).map(String)) {
        if (!/\.(ts|tsx)$/.test(rel)) continue;
        const file = path.join(root, rel);
        if (file.startsWith(moduleDir + path.sep)) continue;
        if (credentialEngineReaders.has(file)) continue;
        // Generated database row types describe columns; they open no data path.
        if (file.endsWith(path.join('infra', 'supabase', 'types.ts'))) continue;
        const text = fs.readFileSync(file, 'utf8');
        if (
          /legacy_record|legacyRecord|recipient_snapshot|recipientSnapshot|modules\/migration/.test(
            text
          )
        ) {
          offenders.push(path.relative(repoRoot, file));
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('migration metadata tables deny anonymous and ordinary authenticated access', () => {
    const sql = fs.readFileSync(
      path.join(resolveMigrationsDir(), '20261221120000_phase4_legacy_migration.sql'),
      'utf8'
    );
    for (const table of ['legacy_migration_runs', 'legacy_migration_records']) {
      expect(sql).toContain(`alter table public.${table} enable row level security`);
      expect(sql).toContain(`alter table public.${table} force row level security`);
      expect(sql).toContain(`revoke all on table public.${table} from anon, authenticated`);
      expect(sql).toMatch(
        new RegExp(
          `create policy \\w+\\s+on public\\.${table} for select\\s+to authenticated\\s+using \\(public\\.is_staff\\(\\)\\)`
        )
      );
    }
    expect(sql).not.toMatch(/grant [^;]* to anon/i);
    expect(sql).not.toMatch(
      /(insert into|update|delete from|alter table)\s+public\.app_schema_meta/i
    );
    expect(sql).not.toMatch(/disable trigger|session_replication_role/i);
    const fix = fs.readFileSync(
      path.join(resolveMigrationsDir(), '20261221120100_phase4_migration_records_key_fix.sql'),
      'utf8'
    );
    expect(fix).toContain('drop constraint if exists legacy_migration_records_source_key_safe');
    expect(fix).toContain('length(source_key) between 1 and 256');
  });

  it('every effective SQL regex repetition bound is within the PostgreSQL limit of 255', () => {
    const superseded =
      /legacy_migration_records_source_key_safe check \(source_key ~ '\^\[A-Za-z0-9\._:\/-\]\{1,256\}\$'\)/;
    for (const file of fs.readdirSync(resolveMigrationsDir()).filter((f) => f.endsWith('.sql'))) {
      const sql = fs
        .readFileSync(path.join(resolveMigrationsDir(), file), 'utf8')
        .replace(superseded, '');
      for (const match of sql.matchAll(/'[^'\n]*\{(\d+)(?:,(\d+))?\}[^'\n]*'/g)) {
        const max = Number(match[2] ?? match[1]);
        expect({ file, bound: match[0], ok: max <= 255 }).toMatchObject({ ok: true });
      }
    }
  });
});
