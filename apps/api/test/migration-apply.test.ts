import { afterEach, describe, expect, it } from 'vitest';
import { applyMigrationPlan, type ApplyOptions } from '../src/modules/migration/apply.js';
import { sha256Hex } from '../src/modules/migration/canonical.js';
import { MemoryDestination } from '../src/modules/migration/destination.js';
import { reconcile } from '../src/modules/migration/verify.js';
import {
  cleanupTempDirs,
  editBadges,
  prepareFixture,
  readJsonFile,
  writeJsonFile,
  type PreparedFixture
} from './migration-helpers.js';

afterEach(cleanupTempDirs);

function options(
  prepared: PreparedFixture,
  destination: MemoryDestination,
  extra: Partial<ApplyOptions> = {}
): ApplyOptions {
  return {
    plan: prepared.plan,
    archives: prepared.archives,
    assetBytes: prepared.assetBytes,
    destination,
    mode: 'apply',
    allowBlockedRecords: true,
    batchSize: 4,
    ...extra
  };
}

const verify = (prepared: PreparedFixture, destination: MemoryDestination) =>
  reconcile({ plan: prepared.plan, archives: prepared.archives, destination, mode: 'verify' });

describe('synthetic import', () => {
  it('imports everything and reconciles with blocked records listed', async () => {
    const prepared = await prepareFixture('ZZAPPLY');
    const destination = new MemoryDestination();
    const result = await applyMigrationPlan(options(prepared, destination));
    expect(result.status).toBe('completed_with_blocked_records');
    expect(result.outcomes.credential!.created).toBe(prepared.plan.credentials.length);
    expect(destination.credentials.size).toBe(prepared.plan.credentials.length);
    expect(destination.artifacts.size).toBe(prepared.plan.counts.plannedArtifacts);
    expect(destination.recipients.size).toBe(prepared.plan.recipients.length);
    for (const id of prepared.snapshot.expected.importableActive)
      expect(destination.credentials.has(id)).toBe(true);
    const report = await verify(prepared, destination);
    expect(report.status).toBe('RECONCILED_WITH_BLOCKED_RECORDS');
    expect(report.accounting.unaccounted).toBe(0);
    expect(report.checks.every((c) => c.pass)).toBe(true);
    expect(report.discrepancies).toEqual([]);
    const blockedRecords = [...destination.records.values()].filter(
      (r) => r.recordKind === 'blocked_credential'
    );
    expect(blockedRecords.map((r) => r.sourceKey).sort()).toEqual(
      [...prepared.snapshot.expected.blockedSourceKeys].sort()
    );
    expect([...destination.runs.values()][0]).toMatchObject({
      status: 'completed_with_blocked_records',
      sourceLabel: 'synthetic'
    });
  });

  it('refuses to apply blocked records without explicit approval and refuses global blockers', async () => {
    const prepared = await prepareFixture('ZZAPPLY');
    const destination = new MemoryDestination();
    await expect(
      applyMigrationPlan(options(prepared, destination, { allowBlockedRecords: false }))
    ).rejects.toMatchObject({
      code: 'plan_has_blocked_records'
    });
    const divergent = await prepareFixture('ZZAPPLY', (files) => {
      files.set('data/badges.json', Buffer.from('[]'));
    });
    await expect(applyMigrationPlan(options(divergent, destination))).rejects.toMatchObject({
      code: 'plan_has_global_blockers'
    });
    expect(destination.credentials.size).toBe(0);
    expect(destination.runs.size).toBe(0);
  });

  it('is idempotent: a repeat run creates nothing and changes nothing', async () => {
    const prepared = await prepareFixture('ZZAPPLY');
    const destination = new MemoryDestination();
    await applyMigrationPlan(options(prepared, destination));
    const before = destination.fingerprint();
    const second = await applyMigrationPlan(options(prepared, destination));
    expect(destination.fingerprint()).toBe(before);
    for (const [kind, counts] of Object.entries(second.outcomes)) {
      if (kind.startsWith('blocked_')) continue;
      expect({ kind, created: counts.created, updated: counts.updated }).toEqual({
        kind,
        created: 0,
        updated: 0
      });
    }
    expect(second.objectsUploaded).toBe(0);
    expect(destination.credentials.size).toBe(prepared.plan.credentials.length);
  });

  it('dry run reports what would change without mutating anything', async () => {
    const prepared = await prepareFixture('ZZAPPLY');
    const destination = new MemoryDestination();
    const before = destination.fingerprint();
    const dry = await reconcile({
      plan: prepared.plan,
      archives: prepared.archives,
      destination,
      mode: 'dry_run'
    });
    expect(destination.fingerprint()).toBe(before);
    expect(dry.categories.credentials_active!.missing).toBe(
      prepared.plan.counts.plannedActiveCredentials
    );
    expect(dry.status).not.toBe('FAILED');
  });

  it('never overwrites conflicting destination records', async () => {
    const prepared = await prepareFixture('ZZAPPLY');
    const destination = new MemoryDestination();
    await applyMigrationPlan(options(prepared, destination));
    const id = prepared.snapshot.expected.importableActive[0]!;
    const tampered = {
      ...destination.credentials.get(id)!,
      status: 'revoked',
      verificationHash: 'f'.repeat(64)
    };
    destination.credentials.set(id, tampered);
    const report = await verify(prepared, destination);
    expect(report.status).toBe('FAILED');
    expect(report.discrepancies).toContainEqual(
      expect.objectContaining({ key: id, code: expect.stringContaining('credential_mismatch') })
    );
    const rerun = await applyMigrationPlan(options(prepared, destination));
    expect(rerun.conflicts).toContainEqual(expect.objectContaining({ key: `credential:${id}` }));
    expect(destination.credentials.get(id)).toEqual(tampered);
  });

  it('detects missing records and asset hash mismatches', async () => {
    const prepared = await prepareFixture('ZZAPPLY');
    const destination = new MemoryDestination();
    await applyMigrationPlan(options(prepared, destination));
    const id = prepared.snapshot.expected.importableActive[1]!;
    destination.credentials.delete(id);
    const asset = prepared.plan.assets[0]!;
    destination.objects.set(`${asset.bucket}/${asset.objectPath}`, {
      bytes: Buffer.from('corrupted'),
      mimeType: asset.mimeType
    });
    const report = await verify(prepared, destination);
    expect(report.status).toBe('FAILED');
    expect(report.discrepancies).toContainEqual({
      category: 'credentials_active',
      key: id,
      code: 'missing'
    });
    expect(report.discrepancies).toContainEqual({
      category: 'assets',
      key: asset.objectPath,
      code: 'storage_object_hash_mismatch'
    });
  });

  it('applies incremental cutover refreshes: new credentials and newly deleted ones, nothing overwritten', async () => {
    const first = await prepareFixture('ZZINC');
    const destination = new MemoryDestination();
    await applyMigrationPlan(options(first, destination));
    const deletedId = first.snapshot.expected.importableActive[2]!;
    const refreshed = await prepareFixture('ZZINC', (files) => {
      let moved: Record<string, unknown> | undefined;
      editBadges(files, (badges) =>
        badges.filter((b) => {
          if (typeof b === 'object' && b && (b as { id?: string }).id === deletedId) {
            moved = b as Record<string, unknown>;
            return false;
          }
          return true;
        })
      );
      const deleted = JSON.parse(
        files.get('data/deleted-badges.json')!.toString('utf8')
      ) as unknown[];
      deleted.push({ ...moved!, deletedAt: '2026-02-01T00:00:00.000Z' });
      files.set('data/deleted-badges.json', Buffer.from(JSON.stringify(deleted)));
      const state = JSON.parse(files.get('data/app-state.json')!.toString('utf8')) as Record<
        string,
        unknown
      >;
      files.set(
        'data/app-state.json',
        Buffer.from(JSON.stringify({ ...state, deletedBadges: deleted }))
      );
    });
    const result = await applyMigrationPlan(options(refreshed, destination));
    expect(result.outcomes.credential!.updated).toBe(1);
    expect(destination.credentials.get(deletedId)).toMatchObject({
      status: 'identifier_reserved',
      deletedAt: '2026-02-01T00:00:00.000Z'
    });
    const report = await verify(refreshed, destination);
    expect(report.discrepancies.filter((d) => d.category.startsWith('credentials'))).toEqual([]);
  });

  it('reconciles every incremental change type without silently overwriting anything', async () => {
    type Rec = Record<string, unknown>;
    const first = await prepareFixture('ZZINC');
    const destination = new MemoryDestination();
    await applyMigrationPlan(options(first, destination));
    const [revokedId, correctedId, , metadataId] = first.snapshot.expected.importableActive;
    const restoredId = first.snapshot.expected.importableDeleted[0]!;
    const emailSettingKey = 'zz_synthetic_zzinc_legacy_v1_email_settings';
    const v2Edited = { ...(destination.settings.get(emailSettingKey) as Rec), editedInV2: true };
    destination.settings.set(emailSettingKey, v2Edited);
    const before = new Map(
      [revokedId!, correctedId!, metadataId!, restoredId].map((id) => [
        id,
        structuredClone(destination.credentials.get(id))
      ])
    );

    const refreshed = await prepareFixture('ZZINC', (files) => {
      const state = readJsonFile(files, 'data/app-state.json') as Rec;
      const deleted = (readJsonFile(files, 'data/deleted-badges.json') as Rec[]).filter((entry) => {
        const record = (entry.badge as Rec | undefined) ?? entry;
        return record.id !== restoredId;
      });
      const restoredEntry = (state.deletedBadges as Rec[]).find(
        (entry) => ((entry.badge as Rec | undefined) ?? entry).id === restoredId
      )!;
      const { deletedAt: _deletedAt, ...restored } =
        (restoredEntry.badge as Rec | undefined) ?? restoredEntry;
      void _deletedAt;
      const badges = (readJsonFile(files, 'data/badges.json') as Rec[]).map((badge) =>
        badge.id === revokedId
          ? { ...badge, status: 'revoked' }
          : badge.id === correctedId
            ? { ...badge, awardeeName: `${String(badge.awardeeName)} Corrected` }
            : badge.id === metadataId
              ? { ...badge, evidenceText: 'Changed after import' }
              : badge
      );
      badges.push(restored);
      const catalog = (readJsonFile(files, 'data/badge-catalog.json') as Rec[]).map((t, i) =>
        i === 0 ? { ...t, description: 'Updated definition after import.' } : t
      );
      const site = {
        ...(readJsonFile(files, 'data/site-config.json') as Rec),
        footerNote: 'Changed footer'
      };
      const png = files.get('docs/assets/uploads/badge-icons/zz-icon-a.png')!;
      files.set(
        'docs/assets/uploads/badge-icons/zz-new-art.png',
        Buffer.concat([png, Buffer.from([0])])
      );
      writeJsonFile(files, 'data/badges.json', badges);
      writeJsonFile(files, 'data/deleted-badges.json', deleted);
      writeJsonFile(files, 'data/badge-catalog.json', catalog);
      writeJsonFile(files, 'data/site-config.json', site);
      writeJsonFile(files, 'data/app-state.json', {
        ...state,
        badges,
        deletedBadges: deleted,
        templates: catalog,
        siteConfig: site
      });
    });

    const result = await applyMigrationPlan(options(refreshed, destination));
    const conflictKeys = result.conflicts.map((c) => c.key);
    for (const id of [revokedId, correctedId, metadataId, restoredId]) {
      expect(conflictKeys).toContain(`credential:${id}`);
      expect(destination.credentials.get(id!)).toEqual(before.get(id!));
    }
    expect(conflictKeys).toContain(`setting:${emailSettingKey}`);
    expect(destination.settings.get(emailSettingKey)).toEqual(v2Edited);

    const siteKey = 'zz_synthetic_zzinc_legacy_v1_site_config';
    expect((destination.settings.get(siteKey) as Rec).footerNote).toBe('Changed footer');

    const templateId = String(
      (readJsonFile(refreshed.snapshot.files, 'data/badge-catalog.json') as Rec[])[0]!.id
    );
    const versions = [...destination.versions.values()].filter(
      (v) => v.templateId === templateId && v.snapshot.provenance === 'catalog_definition'
    );
    expect(versions).toHaveLength(2);
    expect(destination.templates.get(templateId)!.currentVersionId).toBe(
      refreshed.plan.templates.find((t) => t.id === templateId)!.currentVersionId
    );

    const newArt = refreshed.plan.assets.find((a) =>
      a.legacyReferences.includes('assets/uploads/badge-icons/zz-new-art.png')
    )!;
    expect(destination.objects.has(`public-assets/${newArt.objectPath}`)).toBe(true);

    expect(result.status).toBe('completed_with_blocked_records');
    expect((await verify(refreshed, destination)).status).toBe('FAILED');
  });
});

describe('blocked templates', () => {
  it('records invalid catalog templates and their credentials as blocked without importing them', async () => {
    const prepared = await prepareFixture('ZZBT', (files) => {
      const catalog = JSON.parse(files.get('data/badge-catalog.json')!.toString('utf8')) as Array<
        Record<string, unknown>
      >;
      catalog.push({ id: 'Bad Template Id!', title: 'Invalid' });
      catalog[2] = { ...catalog[2], title: '' };
      files.set('data/badge-catalog.json', Buffer.from(JSON.stringify(catalog)));
      const state = JSON.parse(files.get('data/app-state.json')!.toString('utf8')) as Record<
        string,
        unknown
      >;
      files.set(
        'data/app-state.json',
        Buffer.from(JSON.stringify({ ...state, templates: catalog }))
      );
    });
    const blockedTemplates = prepared.plan.blocked.filter((b) => b.kind === 'template');
    expect(blockedTemplates.map((b) => b.sourceKey).sort()).toEqual([
      'templates:2:zz-synthetic-resume',
      'templates:4'
    ]);
    expect(prepared.plan.blocked).toContainEqual(
      expect.objectContaining({ codes: ['credential_template_blocked'] })
    );
    const destination = new MemoryDestination();
    await applyMigrationPlan(options(prepared, destination));
    expect(destination.templates.has('zz-synthetic-resume')).toBe(false);
    const recorded = [...destination.records.values()]
      .filter((r) => r.recordKind === 'blocked_template')
      .map((r) => r.sourceKey);
    expect(recorded.sort()).toEqual(['templates:2:zz-synthetic-resume', 'templates:4']);
    const report = await verify(prepared, destination);
    expect(report.accounting.unaccounted).toBe(0);
    expect(report.checks.find((c) => c.name === 'every_catalog_template_accounted_for')!.pass).toBe(
      true
    );
  });
});

describe('interruption and recovery', () => {
  it.each([
    ['assets', 1],
    ['layouts', 1],
    ['templates', 2],
    ['credentials', 1],
    ['settings', 2],
    ['archives', 3]
  ] as const)(
    'resumes after an interruption in %s without duplicates',
    async (stage, afterItems) => {
      const prepared = await prepareFixture('ZZRESUME');
      const destination = new MemoryDestination();
      await expect(
        applyMigrationPlan(options(prepared, destination, { interruptAt: { stage, afterItems } }))
      ).rejects.toMatchObject({
        code: 'injected_interruption'
      });
      const run = [...destination.runs.values()][0]!;
      expect(run.status).toBe('interrupted');
      await expect(applyMigrationPlan(options(prepared, destination))).rejects.toMatchObject({
        code: 'incomplete_run_exists'
      });
      const resumed = await applyMigrationPlan(options(prepared, destination, { mode: 'resume' }));
      expect(resumed.runId).toBe(run.id);
      expect(resumed.attempt).toBe(2);
      expect(destination.runs.size).toBe(1);
      const report = await verify(prepared, destination);
      expect(report.discrepancies).toEqual([]);
      expect(destination.credentials.size).toBe(prepared.plan.credentials.length);
      await expect(
        applyMigrationPlan(options(prepared, destination, { mode: 'resume' }))
      ).rejects.toMatchObject({ code: 'nothing_to_resume' });
    }
  );

  it('rolls back a partially written credential batch', async () => {
    const prepared = await prepareFixture('ZZROLL');
    const destination = new MemoryDestination();
    await expect(
      applyMigrationPlan(
        options(prepared, destination, {
          interruptAt: { stage: 'credentials', afterItems: 6, insideTransaction: true }
        })
      )
    ).rejects.toMatchObject({ code: 'injected_interruption' });
    // Batch size 4: the first batch committed, the second rolled back entirely.
    expect(destination.credentials.size).toBe(4);
    const committed = [...destination.records.values()].filter(
      (r) => r.recordKind === 'credential'
    );
    expect(committed).toHaveLength(4);
    await applyMigrationPlan(options(prepared, destination, { mode: 'resume' }));
    expect(destination.credentials.size).toBe(prepared.plan.credentials.length);
  });

  it('recovers from a failed storage upload and from objects uploaded without a database row', async () => {
    const prepared = await prepareFixture('ZZPART');
    const destination = new MemoryDestination();
    destination.failNextPut = true;
    await expect(applyMigrationPlan(options(prepared, destination))).rejects.toMatchObject({
      code: 'storage_upload_failed'
    });
    expect([...destination.runs.values()][0]!.status).toBe('failed');

    // Simulate a crash between upload and row insert for the next asset.
    const asset = prepared.plan.assets[1]!;
    destination.objects.set(`${asset.bucket}/${asset.objectPath}`, {
      bytes: prepared.assetBytes.get(asset.id)!,
      mimeType: asset.mimeType
    });
    const resumed = await applyMigrationPlan(options(prepared, destination, { mode: 'resume' }));
    expect(resumed.status).toBe('completed_with_blocked_records');
    const rec = [...destination.records.values()].find((r) => r.destinationKey === asset.id);
    expect(rec).toMatchObject({ outcome: 'created', detailCode: 'object_preexisting_verified' });
    expect((await verify(prepared, destination)).discrepancies).toEqual([]);
  });

  it('protects existing objects whose bytes differ and blocks instead of overwriting', async () => {
    const prepared = await prepareFixture('ZZPROT');
    const destination = new MemoryDestination();
    const asset = prepared.plan.assets[0]!;
    const foreign = Buffer.from('pre-existing different object');
    destination.objects.set(`${asset.bucket}/${asset.objectPath}`, {
      bytes: foreign,
      mimeType: asset.mimeType
    });
    const result = await applyMigrationPlan(options(prepared, destination));
    expect(result.conflicts).toContainEqual(
      expect.objectContaining({ code: 'storage_object_conflict' })
    );
    expect(sha256Hex(destination.objects.get(`${asset.bucket}/${asset.objectPath}`)!.bytes)).toBe(
      sha256Hex(foreign)
    );
    expect(destination.assets.has(asset.id)).toBe(false);
    const report = await verify(prepared, destination);
    expect(report.status).toBe('FAILED');
  });

  it('allows only one concurrent run per plan', async () => {
    const prepared = await prepareFixture('ZZLOCK');
    const destination = new MemoryDestination();
    await destination.tryLock(prepared.plan.planHash);
    await expect(applyMigrationPlan(options(prepared, destination))).rejects.toMatchObject({
      code: 'run_in_progress'
    });
    expect(destination.runs.size).toBe(0);
  });

  it('refuses a plan whose archives do not match', async () => {
    const prepared = await prepareFixture('ZZARCH');
    const destination = new MemoryDestination();
    const archives = prepared.archives.map((a, i) =>
      i === 0 ? { ...a, contentHash: '0'.repeat(64) } : a
    );
    await expect(
      applyMigrationPlan(options(prepared, destination, { archives }))
    ).rejects.toMatchObject({ code: 'archive_plan_mismatch' });
  });
});

describe('immutability', () => {
  it('never mutates published versions, credential identity, or snapshots on rerun after source edits', async () => {
    const first = await prepareFixture('ZZIMM');
    const destination = new MemoryDestination();
    await applyMigrationPlan(options(first, destination));
    const id = first.snapshot.expected.importableActive[0]!;
    const original = structuredClone(destination.credentials.get(id)!);
    const versionsBefore = structuredClone([...destination.versions.values()]);
    const edited = await prepareFixture('ZZIMM', (files) => {
      editBadges(files, (badges) =>
        badges.map((b) =>
          typeof b === 'object' && b && (b as { id?: string }).id === id
            ? { ...b, awardeeName: 'Renamed Person' }
            : b
        )
      );
    });
    const result = await applyMigrationPlan(options(edited, destination));
    expect(result.conflicts).toContainEqual(expect.objectContaining({ key: `credential:${id}` }));
    expect(destination.credentials.get(id)).toEqual(original);
    for (const version of versionsBefore)
      expect(destination.versions.get(version.id)).toEqual(version);
  });
});
