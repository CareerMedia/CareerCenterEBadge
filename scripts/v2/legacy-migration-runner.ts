/**
 * Legacy V1 → V2 migration CLI (Phases 4-5). Invoked via scripts/v2/legacy-migration.mjs.
 *
 * Offline (no network): fixture, inventory, validate, plan.
 * Hosted (staging only, --confirm-target required): dry-run, apply, resume, verify, cleanup-synthetic,
 * conflicts, resolve-conflicts.
 *
 * Never prints secrets, connection strings, recipient names, or emails.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  applyMigrationPlan,
  globalBlockingIssues
} from '../../apps/api/src/modules/migration/apply.js';
import {
  applyResolutionPlan,
  assessCutoverReadiness,
  buildResolutionTemplate,
  reviewConflicts,
  summarizeReview
} from '../../apps/api/src/modules/migration/conflicts.js';
import {
  MigrationError,
  sanitizeMigrationMessage
} from '../../apps/api/src/modules/migration/errors.js';
import {
  openVerifiedDestination,
  verifyMigrationTarget
} from '../../apps/api/src/modules/migration/guard.js';
import {
  prepareMigration,
  type PreparedMigration
} from '../../apps/api/src/modules/migration/pipeline.js';
import {
  buildCertificationSummary,
  buildInventory,
  buildLegacyUrlManifest,
  buildPlanSummary,
  estimateFreeTier,
  renderCoverageMatrixMarkdown,
  renderMarkdownReport,
  writeReportFile
} from '../../apps/api/src/modules/migration/reports.js';
import type { SourceLabel } from '../../apps/api/src/modules/migration/types.js';
import { reconcile } from '../../apps/api/src/modules/migration/verify.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function loadDotEnv(): void {
  const filePath = path.join(root, '.env');
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

type Args = { command: string; flags: Map<string, string | true> };

function parseArgs(argv: string[]): Args {
  const [command = 'help', ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (!token.startsWith('--'))
      throw new MigrationError('cli_argument_invalid', `Unexpected argument: ${token}`);
    const eq = token.indexOf('=');
    if (eq > 0) flags.set(token.slice(2, eq), token.slice(eq + 1));
    else if (rest[i + 1] && !rest[i + 1]!.startsWith('--')) flags.set(token.slice(2), rest[++i]!);
    else flags.set(token.slice(2), true);
  }
  return { command, flags };
}

const str = (args: Args, name: string): string | undefined => {
  const v = args.flags.get(name);
  return typeof v === 'string' ? v : undefined;
};
const required = (args: Args, name: string): string => {
  const v = str(args, name);
  if (!v) throw new MigrationError('cli_argument_missing', `--${name} is required.`);
  return v;
};

const HELP = `Legacy V1 → V2 migration (Phases 4-5)

Offline commands (read the snapshot only):
  fixture   --out <dir> --namespace ZZ<ID>           Write a synthetic V1 snapshot
  inventory --snapshot <dir>                         Manifest + inventory report
  validate  --snapshot <dir> --source <label> [--namespace ZZ<ID>]
  plan      --snapshot <dir> --source <label> [--namespace ZZ<ID>] [--write-private]

Hosted commands (authoritative staging only; require --confirm-target <staging-ref>):
  dry-run   --snapshot <dir> --source <label> [--namespace ...]
  apply     --snapshot <dir> --source synthetic --namespace ZZ<ID> --expect-plan-hash <hash> [--allow-blocked-records]
  resume    (same flags as apply; continues an interrupted run)
  verify    --snapshot <dir> --source <label> [--namespace ...]
  cleanup-synthetic --namespace ZZ<ID>
  conflicts --snapshot <dir> --source <label> [--namespace ...]
            Read-only conflict review; writes a private review, a resolution-plan template
            (every decision starts undecided and unconfirmed), and cutover readiness
            (any unresolved conflict blocks cutover).
  resolve-conflicts --snapshot <dir> --source synthetic --namespace ZZ<ID> --expect-plan-hash <hash>
            --resolution <file> --staff-id <active staff uuid> --confirm
            Applies reviewed decisions atomically; stale plans are rejected. Synthetic only (Phase 5).

Common: --out <dir> (reports; default .migration-work/reports/<timestamp>-<command>)
<label> is "synthetic" or "authorized_snapshot". Applying an authorized snapshot is disabled until the Phase 16 production migration is authorized.`;

function reportDir(args: Args, command: string): string {
  const explicit = str(args, 'out');
  if (explicit) return path.resolve(explicit);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(root, '.migration-work', 'reports', `${stamp}-${command}`);
}

function sourceOptions(args: Args): {
  sourceLabel: SourceLabel;
  syntheticNamespace: string | null;
} {
  const label = required(args, 'source');
  if (label !== 'synthetic' && label !== 'authorized_snapshot') {
    throw new MigrationError(
      'cli_argument_invalid',
      '--source must be "synthetic" or "authorized_snapshot".'
    );
  }
  return { sourceLabel: label, syntheticNamespace: str(args, 'namespace') ?? null };
}

async function prepare(
  args: Args,
  extra: { expectedPlanHash?: string } = {}
): Promise<PreparedMigration> {
  return prepareMigration({
    snapshotDir: required(args, 'snapshot'),
    repoRoot: root,
    plan: sourceOptions(args),
    ...(str(args, 'expect-manifest-hash')
      ? { expectedManifestHash: str(args, 'expect-manifest-hash')! }
      : {}),
    ...(extra.expectedPlanHash ? { expectedPlanHash: extra.expectedPlanHash } : {})
  });
}

function writeJson(
  dir: string,
  name: string,
  value: unknown,
  prepared?: PreparedMigration,
  sensitive = false
) {
  return writeReportFile(
    dir,
    name,
    `${JSON.stringify(value, null, 2)}\n`,
    prepared?.plan,
    sensitive
  );
}

function print(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}

async function main(): Promise<number> {
  loadDotEnv();
  const args = parseArgs(process.argv.slice(2));
  const { command } = args;
  if (command === 'help' || args.flags.has('help')) {
    console.log(HELP);
    return 0;
  }

  if (command === 'fixture') {
    const { writeSyntheticSnapshot } =
      await import('../../apps/api/test/fixtures/legacy-v1-synthetic.js');
    const out = path.resolve(required(args, 'out'));
    const info = writeSyntheticSnapshot(out, { namespace: required(args, 'namespace') });
    print({ ok: true, snapshotDir: path.relative(root, out), ...info });
    return 0;
  }

  if (command === 'inventory') {
    const { buildSourceManifest } =
      await import('../../apps/api/src/modules/migration/snapshot.js');
    const { loadLegacySource } = await import('../../apps/api/src/modules/migration/source.js');
    const snapshotDir = required(args, 'snapshot');
    const manifest = await buildSourceManifest({ snapshotDir, repoRoot: root });
    const inventory = buildInventory(manifest, loadLegacySource(manifest, snapshotDir));
    const dir = reportDir(args, command);
    // Artifact paths embed name-derived slugs, so the full manifest is private.
    writeReportFile(dir, 'source-manifest.private.json', `${JSON.stringify(manifest, null, 2)}\n`);
    writeReportFile(dir, 'inventory.json', `${JSON.stringify(inventory, null, 2)}\n`);
    print({
      ok: true,
      manifestHash: manifest.manifestHash,
      files: manifest.totals.files,
      records: inventory.records,
      reports: path.relative(root, dir)
    });
    return 0;
  }

  if (command === 'validate' || command === 'plan') {
    const prepared = await prepare(args);
    const { plan } = prepared;
    const dir = reportDir(args, command);
    const globalBlockers = globalBlockingIssues(plan);
    writeJson(dir, 'plan-summary.json', buildPlanSummary(plan), prepared);
    writeReportFile(
      dir,
      'plan.md',
      renderMarkdownReport({
        title: `Migration ${command} report`,
        plan,
        timings: prepared.timings,
        peakRssBytes: process.memoryUsage().rss
      }),
      plan
    );
    writeJson(dir, 'free-tier-estimate.json', estimateFreeTier(plan), prepared);
    if (command === 'plan') {
      writeReportFile(dir, 'coverage-matrix.md', `${renderCoverageMatrixMarkdown()}\n`);
      writeJson(
        dir,
        'legacy-url-manifest.private.json',
        buildLegacyUrlManifest(plan),
        prepared,
        true
      );
      if (args.flags.has('write-private'))
        writeJson(dir, 'plan.private.json', plan, prepared, true);
    }
    print({
      ok: globalBlockers.length === 0,
      manifestHash: plan.manifestHash,
      planHash: plan.planHash,
      counts: plan.counts,
      globalBlockingIssues: globalBlockers.map((i) => ({ code: i.code, subject: i.subject })),
      blockedRecords: plan.blocked.length,
      reports: path.relative(root, dir)
    });
    return globalBlockers.length === 0 ? 0 : 3;
  }

  const hosted = [
    'dry-run',
    'apply',
    'resume',
    'verify',
    'cleanup-synthetic',
    'conflicts',
    'resolve-conflicts'
  ];
  if (!hosted.includes(command)) {
    console.error(HELP);
    return 2;
  }

  if (command === 'conflicts' || command === 'resolve-conflicts') {
    const resolving = command === 'resolve-conflicts';
    const { sourceLabel } = sourceOptions(args);
    if (resolving && sourceLabel !== 'synthetic') {
      throw new MigrationError(
        'resolution_requires_synthetic',
        'Conflict resolution is limited to synthetic namespaces in Phase 5.'
      );
    }
    const target = verifyMigrationTarget({
      env: process.env,
      confirmTarget: str(args, 'confirm-target'),
      intent: resolving ? 'write' : 'read',
      sourceLabel
    });
    const expectedPlanHash = resolving
      ? required(args, 'expect-plan-hash')
      : str(args, 'expect-plan-hash');
    const prepared = await prepare(args, expectedPlanHash ? { expectedPlanHash } : {});
    const dir = reportDir(args, command);
    const destination = openVerifiedDestination(target);
    try {
      if (!resolving) {
        const review = await reviewConflicts(prepared.plan, destination);
        writeJson(dir, 'conflict-review.private.json', review, prepared, true);
        writeJson(
          dir,
          'resolution-plan.template.private.json',
          buildResolutionTemplate(review),
          prepared,
          true
        );
        const cutover = assessCutoverReadiness(review);
        writeJson(dir, 'cutover-readiness.json', cutover, prepared);
        print({
          ok: true,
          ...summarizeReview(review),
          cutover: {
            ready: cutover.ready,
            blockingConflicts: cutover.blockingConflicts,
            byKind: cutover.byKind
          },
          reports: path.relative(root, dir)
        });
        return 0;
      }
      if (!args.flags.has('confirm')) {
        throw new MigrationError(
          'cli_confirmation_required',
          '--confirm is required to apply decisions.'
        );
      }
      const staffId = required(args, 'staff-id');
      if (!/^[0-9a-f-]{36}$/i.test(staffId)) {
        throw new MigrationError('cli_argument_invalid', '--staff-id must be a staff uuid.');
      }
      const resolution = JSON.parse(
        fs.readFileSync(path.resolve(required(args, 'resolution')), 'utf8')
      );
      const result = await applyResolutionPlan({
        plan: prepared.plan,
        resolution,
        destination,
        actorStaffId: staffId,
        requestId: `cli-${randomUUID()}`
      });
      const report = await reconcile({
        plan: prepared.plan,
        archives: prepared.archives,
        destination,
        mode: 'verify'
      });
      writeJson(dir, 'resolve-conflicts-result.json', result, prepared);
      writeJson(dir, 'resolve-conflicts-reconciliation.json', report, prepared);
      print({
        ok: true,
        resolutionPlanHash: result.resolutionPlanHash,
        applied: result.applied,
        summary: result.summary,
        unresolved: result.unresolved,
        reconciliation: report.status,
        resolvedConflicts: report.resolvedConflicts,
        reports: path.relative(root, dir)
      });
      return 0;
    } finally {
      await destination.close();
    }
  }

  if (command === 'cleanup-synthetic') {
    const namespace = required(args, 'namespace');
    const target = verifyMigrationTarget({
      env: process.env,
      confirmTarget: str(args, 'confirm-target'),
      intent: 'write',
      sourceLabel: 'synthetic'
    });
    const destination = openVerifiedDestination(target);
    try {
      const result = await destination.cleanupSyntheticNamespace(namespace);
      print({ ok: true, target: target.projectRef, namespace, ...result });
      return 0;
    } finally {
      await destination.close();
    }
  }

  const writes = command === 'apply' || command === 'resume';
  const { sourceLabel } = sourceOptions(args);
  const target = verifyMigrationTarget({
    env: process.env,
    confirmTarget: str(args, 'confirm-target'),
    intent: writes ? 'write' : 'read',
    sourceLabel
  });
  const expectedPlanHash = writes
    ? required(args, 'expect-plan-hash')
    : str(args, 'expect-plan-hash');
  const prepared = await prepare(args, expectedPlanHash ? { expectedPlanHash } : {});
  const { plan, archives, assetBytes } = prepared;
  const dir = reportDir(args, command);
  const destination = openVerifiedDestination(target);
  try {
    if (!writes) {
      const report = await reconcile({
        plan,
        archives,
        destination,
        mode: command === 'verify' ? 'verify' : 'dry_run'
      });
      writeJson(dir, `${command}-reconciliation.json`, report, prepared);
      writeJson(
        dir,
        `${command}-certification.json`,
        buildCertificationSummary({ plan, reconciliation: report, destination: destination.label }),
        prepared
      );
      writeReportFile(
        dir,
        `${command}.md`,
        renderMarkdownReport({
          title: `Migration ${command} report`,
          plan,
          reconciliation: report,
          destination: destination.label,
          timings: prepared.timings,
          peakRssBytes: process.memoryUsage().rss
        }),
        plan
      );
      print({
        ok: true,
        status: report.status,
        planHash: plan.planHash,
        categories: report.categories,
        checks: report.checks.filter((c) => !c.pass),
        reports: path.relative(root, dir)
      });
      return command === 'verify' && report.status === 'FAILED' ? 4 : 0;
    }

    const result = await applyMigrationPlan({
      plan,
      archives,
      assetBytes,
      destination,
      mode: command === 'resume' ? 'resume' : 'apply',
      allowBlockedRecords: args.flags.has('allow-blocked-records'),
      onProgress: ({ stage, processed, total }) => {
        if (processed === total || processed % 200 === 0)
          console.error(`[${stage}] ${processed}/${total}`);
      }
    });
    const report = await reconcile({ plan, archives, destination, mode: 'verify' });
    writeJson(dir, `${command}-result.json`, result, prepared);
    writeJson(dir, `${command}-reconciliation.json`, report, prepared);
    writeJson(
      dir,
      `${command}-certification.json`,
      buildCertificationSummary({
        plan,
        apply: result,
        reconciliation: report,
        destination: destination.label
      }),
      prepared
    );
    writeReportFile(
      dir,
      `${command}.md`,
      renderMarkdownReport({
        title: `Migration ${command} report`,
        plan,
        apply: result,
        reconciliation: report,
        destination: destination.label,
        timings: prepared.timings,
        peakRssBytes: process.memoryUsage().rss
      }),
      plan
    );
    print({
      ok: report.status !== 'FAILED',
      runId: result.runId,
      runStatus: result.status,
      attempt: result.attempt,
      reconciliation: report.status,
      outcomes: result.outcomes,
      conflicts: result.conflicts.length,
      reports: path.relative(root, dir)
    });
    return report.status === 'FAILED' ? 4 : 0;
  } finally {
    await destination.close();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    const code = error instanceof MigrationError ? error.code : 'unexpected_error';
    console.error(
      JSON.stringify({
        ok: false,
        code,
        message: sanitizeMigrationMessage(error instanceof Error ? error.message : String(error))
      })
    );
    process.exit(1);
  });
