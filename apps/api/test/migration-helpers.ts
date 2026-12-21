import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareMigration, type PreparedMigration } from '../src/modules/migration/pipeline.js';
import {
  buildSyntheticSnapshot,
  writeSnapshotFiles,
  type SyntheticSnapshot
} from './fixtures/legacy-v1-synthetic.js';

const created: string[] = [];

export function tempDir(prefix = 'ebadges-migration-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  while (created.length) fs.rmSync(created.pop()!, { recursive: true, force: true });
}

export type PreparedFixture = PreparedMigration & { snapshot: SyntheticSnapshot; dir: string };

/** Writes the synthetic snapshot (optionally mutated) to a temp dir and plans it. */
export async function prepareFixture(
  namespace = 'ZZTEST',
  mutate?: (files: Map<string, Buffer>, snapshot: SyntheticSnapshot) => void
): Promise<PreparedFixture> {
  const snapshot = buildSyntheticSnapshot(namespace);
  mutate?.(snapshot.files, snapshot);
  const dir = tempDir();
  writeSnapshotFiles(dir, snapshot.files);
  const prepared = await prepareMigration({
    snapshotDir: dir,
    plan: { sourceLabel: 'synthetic', syntheticNamespace: namespace }
  });
  return { ...prepared, snapshot, dir };
}

export const readJsonFile = (files: Map<string, Buffer>, rel: string): unknown =>
  JSON.parse(files.get(rel)!.toString('utf8'));

export const writeJsonFile = (files: Map<string, Buffer>, rel: string, value: unknown) =>
  files.set(rel, Buffer.from(`${JSON.stringify(value, null, 2)}\n`));

/** Rewrites badges in both badges.json and app-state.json so V1 precedence stays consistent. */
export function editBadges(
  files: Map<string, Buffer>,
  edit: (badges: unknown[]) => unknown[]
): void {
  const badges = edit(readJsonFile(files, 'data/badges.json') as unknown[]);
  writeJsonFile(files, 'data/badges.json', badges);
  const state = readJsonFile(files, 'data/app-state.json') as Record<string, unknown>;
  writeJsonFile(files, 'data/app-state.json', { ...state, badges });
}
