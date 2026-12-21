import type { MaterializedArchive } from './archives.js';
import { sha256Hex } from './canonical.js';
import { MigrationError } from './errors.js';
import { buildMigrationPlan, type PlanOptions } from './plan.js';
import { buildSourceManifest, type SourceManifest } from './snapshot.js';
import { loadLegacySource, readBytes, type LoadedSource } from './source.js';
import type { MigrationPlan } from './types.js';

export type PreparedMigration = {
  manifest: SourceManifest;
  source: LoadedSource;
  plan: MigrationPlan;
  archives: MaterializedArchive[];
  assetBytes: Map<string, Buffer>;
  timings: { manifestMs: number; loadMs: number; planMs: number };
};

export function loadAssetBytes(source: LoadedSource, plan: MigrationPlan): Map<string, Buffer> {
  const map = new Map<string, Buffer>();
  for (const asset of plan.assets) {
    const bytes = readBytes(source, asset.sourcePath);
    if (!bytes || sha256Hex(bytes) !== asset.contentHash) {
      throw new MigrationError('snapshot_changed', 'Asset bytes changed after planning.');
    }
    map.set(asset.id, bytes);
  }
  return map;
}

/** Snapshot → manifest → effective V1 state → deterministic plan (read-only). */
export async function prepareMigration(options: {
  snapshotDir: string;
  repoRoot?: string;
  plan: PlanOptions;
  expectedManifestHash?: string;
  expectedPlanHash?: string;
}): Promise<PreparedMigration> {
  const t0 = Date.now();
  const manifest = await buildSourceManifest({
    snapshotDir: options.snapshotDir,
    ...(options.repoRoot ? { repoRoot: options.repoRoot } : {})
  });
  if (options.expectedManifestHash && manifest.manifestHash !== options.expectedManifestHash) {
    throw new MigrationError(
      'snapshot_changed',
      'Snapshot manifest hash differs from the approved manifest.'
    );
  }
  const t1 = Date.now();
  const source = loadLegacySource(manifest, options.snapshotDir);
  const t2 = Date.now();
  const { plan, archives } = buildMigrationPlan(source, options.plan);
  if (options.expectedPlanHash && plan.planHash !== options.expectedPlanHash) {
    throw new MigrationError(
      'plan_hash_mismatch',
      'Computed plan hash differs from the approved plan hash; re-run plan and review before applying.'
    );
  }
  const assetBytes = loadAssetBytes(source, plan);
  const t3 = Date.now();
  return {
    manifest,
    source,
    plan,
    archives,
    assetBytes,
    timings: { manifestMs: t1 - t0, loadMs: t2 - t1, planMs: t3 - t2 }
  };
}
