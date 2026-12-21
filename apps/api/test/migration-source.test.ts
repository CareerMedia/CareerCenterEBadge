import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MigrationError } from '../src/modules/migration/errors.js';
import { prepareMigration } from '../src/modules/migration/pipeline.js';
import {
  assertManifestUnchanged,
  buildSourceManifest,
  classifySnapshotPath,
  readVerifiedFile
} from '../src/modules/migration/snapshot.js';
import { loadLegacySource } from '../src/modules/migration/source.js';
import { buildSyntheticSnapshot, writeSnapshotFiles } from './fixtures/legacy-v1-synthetic.js';
import {
  cleanupTempDirs,
  editBadges,
  prepareFixture,
  readJsonFile,
  tempDir,
  writeJsonFile
} from './migration-helpers.js';

afterEach(cleanupTempDirs);

const repoRoot = path.resolve(import.meta.dirname, '../../..');

function writeFixture(namespace = 'ZZSRC', mutate?: (files: Map<string, Buffer>) => void): string {
  const snapshot = buildSyntheticSnapshot(namespace);
  mutate?.(snapshot.files);
  const dir = tempDir();
  writeSnapshotFiles(dir, snapshot.files);
  return dir;
}

const codes = (issues: Array<{ code: string }>) => issues.map((i) => i.code);

describe('snapshot manifest', () => {
  it('hashes every file deterministically and classifies V1 paths', async () => {
    const dir = writeFixture();
    const a = await buildSourceManifest({ snapshotDir: dir });
    const b = await buildSourceManifest({ snapshotDir: dir });
    expect(a.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(b.manifestHash).toBe(a.manifestHash);
    expect(a.entries.map((e) => e.path)).toEqual([...a.entries.map((e) => e.path)].sort());
    expect(a.totals.files).toBe(a.entries.length);
    expect(a.provenance.sourceKind).toBe('synthetic');
    expect(classifySnapshotPath('data/badges.json')).toBe('data_core');
    expect(classifySnapshotPath('data/email-log.ndjson')).toBe('data_log');
    expect(classifySnapshotPath('data/backups/x/app-state.json')).toBe('data_backup');
    expect(classifySnapshotPath('docs/assets/uploads/badge-icons/a.png')).toBe('uploaded_asset');
    expect(classifySnapshotPath('docs/badges/a-b/details.json')).toBe('generated_artifact');
    expect(classifySnapshotPath('notes/x.txt')).toBe('unrecognized');
  });

  it('a single changed byte changes the manifest hash, and verified reads detect tampering', async () => {
    const dir = writeFixture();
    const manifest = await buildSourceManifest({ snapshotDir: dir });
    const entry = manifest.entries.find((e) => e.path === 'data/badges.json')!;
    expect(readVerifiedFile(dir, entry).length).toBe(entry.size);
    const file = path.join(dir, 'data/badges.json');
    fs.writeFileSync(
      file,
      fs.readFileSync(file, 'utf8').replace('Avery Synthetic', 'Avery Synthetiq')
    );
    expect(() => readVerifiedFile(dir, entry)).toThrow(MigrationError);
    await expect(
      assertManifestUnchanged({ snapshotDir: dir }, manifest.manifestHash)
    ).rejects.toMatchObject({ code: 'snapshot_changed' });
    await expect(
      prepareMigration({
        snapshotDir: dir,
        plan: { sourceLabel: 'synthetic', syntheticNamespace: 'ZZSRC' },
        expectedManifestHash: manifest.manifestHash
      })
    ).rejects.toMatchObject({ code: 'snapshot_changed' });
  });

  it('rejects symlinks, sensitive files, and unsafe paths', async () => {
    const withLink = writeFixture();
    fs.symlinkSync('/etc/hosts', path.join(withLink, 'data', 'linked.json'));
    await expect(buildSourceManifest({ snapshotDir: withLink })).rejects.toBeInstanceOf(
      MigrationError
    );

    const withEnv = writeFixture();
    fs.writeFileSync(path.join(withEnv, '.env'), 'SECRET=1\n');
    await expect(buildSourceManifest({ snapshotDir: withEnv })).rejects.toMatchObject({
      code: expect.stringMatching(/sensitive/)
    });

    const withKey = writeFixture();
    fs.writeFileSync(path.join(withKey, 'data', 'deploy.pem'), 'x');
    await expect(buildSourceManifest({ snapshotDir: withKey })).rejects.toBeInstanceOf(
      MigrationError
    );

    const withBadName = writeFixture();
    fs.writeFileSync(path.join(withBadName, 'data', 'bad;name.json'), '{}');
    await expect(buildSourceManifest({ snapshotDir: withBadName })).rejects.toMatchObject({
      code: 'snapshot_path_unsafe'
    });

    const linkRoot = tempDir();
    const target = writeFixture();
    fs.rmSync(linkRoot, { recursive: true });
    fs.symlinkSync(target, linkRoot);
    await expect(buildSourceManifest({ snapshotDir: linkRoot })).rejects.toBeInstanceOf(
      MigrationError
    );
  });

  it('refuses snapshots inside the repository unless under an ignored work directory', async () => {
    await expect(
      buildSourceManifest({ snapshotDir: path.join(repoRoot, 'data'), repoRoot })
    ).rejects.toBeInstanceOf(MigrationError);
    await expect(
      buildSourceManifest({ snapshotDir: path.join(repoRoot, 'does-not-exist'), repoRoot })
    ).rejects.toMatchObject({
      code: 'snapshot_missing'
    });
    const gitignore = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8');
    expect(gitignore).toMatch(/^migration-snapshots\/$/m);
    expect(gitignore).toMatch(/^\.migration-work\/$/m);
  });
});

describe('legacy source loading', () => {
  it('uses app-state precedence and reports agreement between sources', async () => {
    const dir = writeFixture();
    const manifest = await buildSourceManifest({ snapshotDir: dir });
    const source = loadLegacySource(manifest, dir);
    expect(source.badgesOrigin).toBe('app_state');
    expect(source.templatesOrigin).toBe('app_state');
    expect(codes(source.issues)).not.toContain('source_divergence_badges');
    expect(source.emailConfigRaw.emailBrevoApiKey).toBeDefined();
    expect(source.siteBlob.emailBrevoApiKey).toBeUndefined();
    expect(source.logs.get('data/app-error-log.ndjson')!.unparseableLines).toHaveLength(1);
  });

  it('blocks when app-state.json and badges.json diverge', async () => {
    const prepared = await prepareFixture('ZZSRC', (files) => {
      const badges = readJsonFile(files, 'data/badges.json') as unknown[];
      writeJsonFile(files, 'data/badges.json', badges.slice(1));
    });
    expect(prepared.plan.issues).toContainEqual(
      expect.objectContaining({ code: 'source_divergence_badges', severity: 'blocking' })
    );
  });

  it('reports malformed JSON and missing required files as blocking', async () => {
    const malformed = await prepareFixture('ZZSRC', (files) => {
      files.set('data/app-state.json', Buffer.from('{ not json'));
    });
    expect(malformed.plan.issues).toContainEqual(
      expect.objectContaining({ code: 'source_file_unparseable', severity: 'blocking' })
    );

    const missing = await prepareFixture('ZZSRC', (files) => {
      files.delete('data/app-state.json');
      files.delete('data/badges.json');
    });
    expect(missing.plan.issues).toContainEqual(
      expect.objectContaining({ code: 'source_credentials_absent', severity: 'blocking' })
    );
  });

  it('accepts V1 schema variations (missing optional fields, wrapped deletions, legacy flat email templates)', async () => {
    const prepared = await prepareFixture('ZZSRC', (files) => {
      editBadges(files, (badges) =>
        badges.map((b, i) => {
          if (i !== 0 || typeof b !== 'object' || !b) return b;
          const {
            verificationSections: _v,
            pathwayItems: _p,
            ...rest
          } = b as Record<string, unknown>;
          void _v;
          void _p;
          return rest;
        })
      );
      const email = readJsonFile(files, 'data/email-config.json') as Record<string, unknown>;
      writeJsonFile(files, 'data/email-config.json', {
        ...email,
        emailAwardSubjectTemplate: 'Legacy flat subject'
      });
    });
    const ids = prepared.plan.credentials.map((c) => c.id);
    expect(ids).toContain(prepared.snapshot.expected.importableActive[0]);
    expect(ids).toContain(prepared.snapshot.expected.importableDeleted[1]);
  });

  it('flags unsupported record shapes without discarding them', async () => {
    const prepared = await prepareFixture('ZZSRC');
    for (const key of prepared.snapshot.expected.blockedSourceKeys) {
      expect(prepared.plan.blocked.map((b) => b.sourceKey)).toContain(key);
    }
  });
});
