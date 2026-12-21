import { afterEach, describe, expect, it } from 'vitest';
import { applyMigrationPlan } from '../src/modules/migration/apply.js';
import { COVERAGE_MATRIX } from '../src/modules/migration/coverage.js';
import { MemoryDestination } from '../src/modules/migration/destination.js';
import {
  buildCertificationSummary,
  buildPlanSummary,
  renderCoverageMatrixMarkdown,
  renderMarkdownReport
} from '../src/modules/migration/reports.js';
import { reconcile } from '../src/modules/migration/verify.js';
import { cleanupTempDirs, prepareFixture } from './migration-helpers.js';

afterEach(cleanupTempDirs);

describe('reconciliation', () => {
  it('accounts for every source record: planned + blocked = source', async () => {
    const prepared = await prepareFixture('ZZREC');
    const report = await reconcile({
      plan: prepared.plan,
      archives: prepared.archives,
      destination: new MemoryDestination(),
      mode: 'dry_run'
    });
    expect(report.accounting).toMatchObject({
      sourceCredentialRecords: 26,
      plannedCredentials: 16,
      blockedCredentials: 10,
      unaccounted: 0,
      sourceTemplates: 4,
      plannedCatalogTemplates: 4
    });
    expect(
      report.checks.find((c) => c.name === 'every_source_credential_accounted_for')!.pass
    ).toBe(true);
  });

  it('reports duplicates as blocked records rather than merging or dropping them', async () => {
    const prepared = await prepareFixture('ZZREC');
    const duplicates = prepared.plan.blocked.filter((b) =>
      b.codes.some((c) => c.includes('duplicate'))
    );
    expect(duplicates).toHaveLength(4);
    expect(prepared.plan.credentials.some((c) => c.id === 'ZZREC-2025-0020')).toBe(false);
  });

  it('reports deferred historical data with its preservation location', async () => {
    const prepared = await prepareFixture('ZZREC');
    const summary = buildPlanSummary(prepared.plan);
    const preserved = summary.dispositions.preservedForLaterMigration.map((p) => p.category);
    expect(preserved).toEqual(
      expect.arrayContaining([
        'email_delivery_log',
        'analytics_events',
        'audit_log',
        'bulk_issue_jobs'
      ])
    );
    const markdown = renderMarkdownReport({ title: 'Plan', plan: prepared.plan });
    expect(markdown).toContain('Preserved for later migration (private-assets)');
    expect(markdown).toContain('email_delivery_log');
  });

  it('records failed runs with a sanitized status and reconciles as FAILED', async () => {
    const prepared = await prepareFixture('ZZREC');
    const destination = new MemoryDestination();
    destination.failNextPut = true;
    await expect(
      applyMigrationPlan({
        plan: prepared.plan,
        archives: prepared.archives,
        assetBytes: prepared.assetBytes,
        destination,
        mode: 'apply',
        allowBlockedRecords: true
      })
    ).rejects.toThrow();
    const run = [...destination.runs.values()][0]!;
    expect(run).toMatchObject({
      status: 'failed',
      errorCode: 'storage_upload_failed',
      stage: 'assets'
    });
    expect(run.errorMessage).not.toMatch(/@/);
    const report = await reconcile({
      plan: prepared.plan,
      archives: prepared.archives,
      destination,
      mode: 'verify'
    });
    expect(report.status).toBe('FAILED');
    expect(report.checks.find((c) => c.name === 'destination_matches_plan')!.pass).toBe(false);
  });

  it('detects mismatched templates, versions, settings, and artifacts', async () => {
    const prepared = await prepareFixture('ZZREC');
    const destination = new MemoryDestination();
    await applyMigrationPlan({
      plan: prepared.plan,
      archives: prepared.archives,
      assetBytes: prepared.assetBytes,
      destination,
      mode: 'apply',
      allowBlockedRecords: true
    });
    const template = [...destination.templates.values()][0]!;
    destination.templates.set(template.id, { ...template, title: 'Changed' });
    const settingKey = [...destination.settings.keys()][0]!;
    destination.settings.set(settingKey, { changed: true });
    const artifactKey = [...destination.artifacts.keys()][0]!;
    const artifact = destination.artifacts.get(artifactKey)!;
    destination.artifacts.set(artifactKey, {
      ...artifact,
      content: { ...artifact.content, awardeeEmail: 'leak@x.example.invalid' }
    });
    const report = await reconcile({
      plan: prepared.plan,
      archives: prepared.archives,
      destination,
      mode: 'verify'
    });
    const codes = report.discrepancies.map((d) => d.code);
    expect(codes).toEqual(
      expect.arrayContaining(['template_mismatch', 'setting_mismatch', 'artifact_mismatch'])
    );
    expect(
      report.checks.find((c) => c.name === 'no_recipient_email_in_public_artifacts')!.pass
    ).toBe(false);
    expect(report.status).toBe('FAILED');
  });
});

describe('certification summary', () => {
  it('counts per-field credential mismatches and summarizes the run without PII', async () => {
    const prepared = await prepareFixture('ZZSUM');
    const destination = new MemoryDestination();
    const apply = await applyMigrationPlan({
      plan: prepared.plan,
      archives: prepared.archives,
      assetBytes: prepared.assetBytes,
      destination,
      mode: 'apply',
      allowBlockedRecords: true
    });
    const clean = await reconcile({
      plan: prepared.plan,
      archives: prepared.archives,
      destination,
      mode: 'verify'
    });
    const summary = buildCertificationSummary({
      plan: prepared.plan,
      apply,
      reconciliation: clean,
      destination: 'memory'
    });
    expect(summary).toMatchObject({
      conflicts: 0,
      duplicates: 4,
      migrationFailures: 0,
      unintendedEmails: 0,
      missingCredentials: 0,
      portableArtifactDiscrepancies: 0,
      overallResult: 'RECONCILED_WITH_BLOCKED_RECORDS'
    });
    expect(Object.values(summary.credentialFieldMismatches!).every((n) => n === 0)).toBe(true);
    expect(summary.importedRecords).toBeGreaterThan(prepared.plan.credentials.length);

    const [a, b] = prepared.plan.credentials;
    destination.credentials.set(a!.id, {
      ...destination.credentials.get(a!.id)!,
      slug: 'zz-other-slug',
      issueDate: '1999-01-01'
    });
    destination.credentials.set(b!.id, {
      ...destination.credentials.get(b!.id)!,
      neverExpires: !b!.neverExpires,
      verificationHash: null
    });
    const dirty = await reconcile({
      plan: prepared.plan,
      archives: prepared.archives,
      destination,
      mode: 'verify'
    });
    expect(dirty.credentialFieldMismatches).toMatchObject({
      slug: 1,
      issueDate: 1,
      neverExpires: 1,
      verificationHash: 1,
      status: 0
    });
    expect(dirty.status).toBe('FAILED');
    expect(
      renderMarkdownReport({ title: 'x', plan: prepared.plan, apply, reconciliation: dirty })
    ).toContain('Credential field mismatches');
  });
});

describe('coverage matrix', () => {
  it('classifies every V1 category with an allowed disposition, phase, and outstanding requirement', () => {
    const allowed = new Set(['Direct', 'Deferred', 'Derived', 'Retired', 'Requires owner review']);
    expect(COVERAGE_MATRIX.length).toBeGreaterThanOrEqual(30);
    for (const row of COVERAGE_MATRIX) {
      expect(allowed.has(row.disposition)).toBe(true);
      expect(row.destination.length).toBeGreaterThan(0);
      expect(row.phase.length).toBeGreaterThan(0);
      expect(row.outstanding.length).toBeGreaterThan(0);
    }
    const categories = COVERAGE_MATRIX.map((r) => r.category.toLowerCase()).join('\n');
    for (const needle of [
      'email delivery',
      'bulk',
      'analytics',
      'audit',
      'backup',
      'certificate',
      'artwork',
      'site configuration',
      'award email',
      'brevo',
      'deleted'
    ]) {
      expect(categories).toContain(needle);
    }
    expect(renderCoverageMatrixMarkdown().split('\n')).toHaveLength(COVERAGE_MATRIX.length + 2);
  });

  it('assigns every deferred category to a numbered phase and none remain unassigned', () => {
    expect(COVERAGE_MATRIX).toHaveLength(38);
    for (const row of COVERAGE_MATRIX) {
      expect(row.phase).not.toMatch(/unassigned/i);
      if (row.disposition === 'Deferred') expect(row.phase).toMatch(/^Phase \d+/);
    }
    const phaseOf = (needle: string) =>
      COVERAGE_MATRIX.find((r) => r.category.toLowerCase().includes(needle))!.phase;
    expect(phaseOf('bulk issuance')).toBe('Phase 10');
    for (const needle of [
      'analytics events',
      'analytics summary',
      'audit log',
      'error',
      'backup'
    ]) {
      expect(phaseOf(needle)).toBe('Phase 14');
    }
    expect(phaseOf('award email')).toBe('Phase 13');
    expect(phaseOf('email sender')).toBe('Phase 13');
    expect(phaseOf('email delivery')).toBe('Phase 13');
    expect(phaseOf('expiration')).toMatch(/Phase 5/);
  });
});
