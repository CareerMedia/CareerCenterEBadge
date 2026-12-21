import { randomUUID } from 'node:crypto';
import type { MaterializedArchive } from './archives.js';
import { hashCanonical, sha256Hex } from './canonical.js';
import {
  credentialDestinationHash,
  credentialSourceHash,
  isConflictResolved,
  recipientDestinationHash,
  recipientSourceHash,
  templateDestinationHash,
  valueHash
} from './conflict-hashes.js';
import type {
  ArtifactRow,
  CredentialRow,
  DestinationTx,
  MigrationDestination,
  RecordOutcome,
  RunRow,
  RunStatus
} from './destination.js';
import {
  errorCode,
  InjectedInterruption,
  MigrationError,
  sanitizeMigrationMessage
} from './errors.js';
import { CREDENTIAL_ID_PATTERN } from './plan.js';
import type {
  MigrationPlan,
  PlannedArtifact,
  PlannedAsset,
  PlannedCredential,
  PlannedLayout,
  PlannedTemplate
} from './types.js';

export const APPLY_STAGES = [
  'assets',
  'layouts',
  'templates',
  'credentials',
  'settings',
  'archives'
] as const;
export type ApplyStage = (typeof APPLY_STAGES)[number];

export type InterruptionPoint = {
  stage: ApplyStage;
  /** Throw after this many items of the stage have been committed. */
  afterItems: number;
  /** When true, throw inside the open transaction (exercises rollback). */
  insideTransaction?: boolean;
};

export type ApplyOptions = {
  plan: MigrationPlan;
  archives: MaterializedArchive[];
  /** Asset id → verified snapshot bytes (see loadAssetBytes). */
  assetBytes: Map<string, Buffer>;
  destination: MigrationDestination;
  mode: 'apply' | 'resume';
  allowBlockedRecords?: boolean;
  batchSize?: number;
  interruptAt?: InterruptionPoint;
  onProgress?: (event: { stage: ApplyStage; processed: number; total: number }) => void;
};

export type StageMetrics = { stage: ApplyStage; items: number; durationMs: number };

export type ApplyResult = {
  runId: string;
  status: RunStatus;
  attempt: number;
  outcomes: Record<string, Record<RecordOutcome, number>>;
  conflicts: Array<{ kind: string; key: string; code: string }>;
  stageMetrics: StageMetrics[];
  bytesUploaded: number;
  objectsUploaded: number;
  durationMs: number;
};

/** Record-level blocking codes. Any other blocking issue blocks the whole run. */
export function globalBlockingIssues(plan: MigrationPlan) {
  const recordCodes = new Set(plan.blocked.flatMap((b) => b.codes));
  return plan.issues.filter(
    (issue) => issue.severity === 'blocking' && !recordCodes.has(issue.code)
  );
}

const sameJson = (a: unknown, b: unknown) => hashCanonical(a ?? null) === hashCanonical(b ?? null);

export function credentialRowFromPlan(c: PlannedCredential): CredentialRow {
  return {
    id: c.id,
    slug: c.slug,
    recipientId: c.recipientId,
    recipientSnapshot: c.recipientSnapshot,
    templateId: c.templateId,
    templateVersionId: c.templateVersionId,
    templateSnapshot: c.templateSnapshot,
    status: c.status,
    neverExpires: c.neverExpires,
    issuanceSource: c.issuanceSource,
    verificationHash: c.verificationHash,
    issueDate: c.issueDate,
    issuedAt: c.issuedAt,
    publicPath: c.publicPath,
    deletedAt: c.deletedAt,
    legacyRecord: c.legacyRecord,
    expiration: c.expiration
  };
}

/** V1 identifier carried by a blocked credential source key (`badges:3:ID` / `deleted:0:ID`). */
export function blockedCredentialId(sourceKey: string): string | null {
  const match = /^(?:badges|deleted):\d+:(.+)$/.exec(sourceKey);
  return match && CREDENTIAL_ID_PATTERN.test(match[1]!) ? match[1]! : null;
}

const IMMUTABLE_CREDENTIAL_FIELDS: Array<keyof CredentialRow> = [
  'slug',
  'recipientId',
  'recipientSnapshot',
  'templateId',
  'templateVersionId',
  'templateSnapshot',
  'neverExpires',
  'expiration',
  'issuanceSource',
  'verificationHash',
  'issueDate',
  'issuedAt',
  'publicPath',
  'legacyRecord'
];

export function diffCredential(existing: CredentialRow, planned: CredentialRow): string[] {
  const fields: Array<keyof CredentialRow> = [
    ...IMMUTABLE_CREDENTIAL_FIELDS,
    'status',
    'deletedAt'
  ];
  return fields.filter((field) => {
    const a = existing[field];
    const b = planned[field];
    if (field === 'issuedAt' || field === 'deletedAt') {
      const norm = (v: unknown) => (v ? new Date(String(v)).toISOString() : null);
      return norm(a) !== norm(b);
    }
    return !sameJson(a, b);
  });
}

export function compareLayout(
  existing: { name: string; config: unknown; backgroundAssetId: string | null },
  planned: PlannedLayout
) {
  return (
    existing.name === planned.name &&
    sameJson(existing.config, planned.config) &&
    existing.backgroundAssetId === planned.backgroundAssetId
  );
}

/**
 * Compares a planned (migrated) artifact with the destination. After an
 * audited correction the live artifact is regenerated, and the migrated
 * original must survive unchanged in credential_artifact_revisions.
 */
export async function compareArtifact(
  tx: DestinationTx,
  credentialId: string,
  found: ArtifactRow,
  artifact: PlannedArtifact
): Promise<'same' | 'superseded' | 'conflict'> {
  const matches = (row: ArtifactRow) =>
    row.contentHash === artifact.contentHash && sameJson(row.content, artifact.content);
  if (matches(found) && (found.credentialRevision ?? 0) === 0) return 'same';
  if ((found.credentialRevision ?? 0) > 0) {
    const original = await tx.getPreservedArtifact(credentialId, artifact.kind, 0);
    return original && matches(original) ? 'superseded' : 'conflict';
  }
  return 'conflict';
}

function emptyOutcomes(): Record<RecordOutcome, number> {
  return { created: 0, already_present: 0, updated: 0, blocked: 0, failed: 0 };
}

/**
 * Applies a plan idempotently. Every write is keyed by a deterministic
 * identifier, compared against existing rows, and never overwrites history.
 * Progress is committed per batch together with run records, so an
 * interrupted run resumes from durable state.
 */
export async function applyMigrationPlan(options: ApplyOptions): Promise<ApplyResult> {
  const { plan, destination } = options;
  const started = Date.now();
  const batchSize = options.batchSize ?? 50;

  const global = globalBlockingIssues(plan);
  if (global.length) {
    throw new MigrationError(
      'plan_has_global_blockers',
      `Plan has ${global.length} blocking source issue(s) (${[...new Set(global.map((g) => g.code))].join(', ')}); resolve them before apply.`
    );
  }
  if (plan.blocked.length && !options.allowBlockedRecords) {
    throw new MigrationError(
      'plan_has_blocked_records',
      `Plan has ${plan.blocked.length} blocked record(s). Resolve them, or pass --allow-blocked-records to import the rest and leave them recorded as blocked.`
    );
  }
  const archiveHashes = new Map(options.archives.map((a) => [a.objectPath, a.contentHash]));
  for (const planned of plan.archives) {
    if (archiveHashes.get(planned.objectPath) !== planned.contentHash) {
      throw new MigrationError(
        'archive_plan_mismatch',
        'Materialized archives do not match the plan.'
      );
    }
  }

  if (!(await destination.tryLock(plan.planHash))) {
    throw new MigrationError(
      'run_in_progress',
      'Another migration process holds the lock for this plan.'
    );
  }

  let run: RunRow;
  const outcomes: Record<string, Record<RecordOutcome, number>> = {};
  const conflicts: ApplyResult['conflicts'] = [];
  const stageMetrics: StageMetrics[] = [];
  let bytesUploaded = 0;
  let objectsUploaded = 0;

  try {
    const runs = await destination.getRunsForPlan(plan.planHash);
    const incomplete = runs.find(
      (r) => r.status === 'running' || r.status === 'interrupted' || r.status === 'failed'
    );
    if (options.mode === 'apply') {
      if (incomplete) {
        throw new MigrationError(
          'incomplete_run_exists',
          'An incomplete run exists for this plan; use resume instead of apply.'
        );
      }
      run = {
        id: randomUUID(),
        status: 'running',
        planHash: plan.planHash,
        manifestHash: plan.manifestHash,
        engineVersion: plan.engineVersion,
        sourceLabel: plan.sourceLabel,
        syntheticNamespace: plan.syntheticNamespace,
        stage: 'preflight',
        attempt: 1,
        summary: {},
        errorCode: null,
        errorMessage: null,
        startedAt: new Date().toISOString(),
        finishedAt: null
      };
      await destination.insertRun(run);
    } else {
      if (!incomplete) {
        throw new MigrationError(
          'nothing_to_resume',
          'No interrupted or failed run exists for this plan.'
        );
      }
      run = {
        ...incomplete,
        status: 'running',
        attempt: incomplete.attempt + 1,
        errorCode: null,
        errorMessage: null
      };
      await destination.updateRun(run.id, {
        status: 'running',
        attempt: run.attempt,
        errorCode: null,
        errorMessage: null,
        finishedAt: null
      });
    }
  } catch (error) {
    await destination.unlock(plan.planHash);
    throw error;
  }

  const runId = run.id;
  const done = new Set(
    (await destination.listRunRecords(runId))
      .filter(
        (r) => r.outcome === 'created' || r.outcome === 'already_present' || r.outcome === 'updated'
      )
      .map((r) => `${r.recordKind}|${r.sourceKey}`)
  );

  const tally = (kind: string, outcome: RecordOutcome) => {
    (outcomes[kind] ??= emptyOutcomes())[outcome] += 1;
  };
  const record = async (
    tx: DestinationTx,
    kind: string,
    sourceKey: string,
    outcome: RecordOutcome,
    extra: { table?: string; key?: string; hash?: string | null; detail?: string | null } = {}
  ) => {
    tally(kind, outcome);
    if (outcome === 'blocked' && !kind.startsWith('blocked_'))
      conflicts.push({ kind, key: sourceKey, code: extra.detail ?? 'blocked' });
    await tx.recordOutcome(runId, {
      recordKind: kind,
      sourceKey,
      destinationTable: extra.table ?? null,
      destinationKey: extra.key ?? null,
      sourceHash: extra.hash ?? null,
      outcome,
      detailCode: extra.detail ?? null
    });
  };

  let stageCount = 0;
  const checkInterrupt = (stage: ApplyStage, inside: boolean) => {
    const point = options.interruptAt;
    if (!point || point.stage !== stage) return;
    if (Boolean(point.insideTransaction) !== inside) return;
    if (stageCount >= point.afterItems) throw new InjectedInterruption(stage);
  };

  const runStage = async (stage: ApplyStage, total: number, body: () => Promise<void>) => {
    const t0 = Date.now();
    stageCount = 0;
    await destination.updateRun(runId, { stage });
    await body();
    stageMetrics.push({ stage, items: total, durationMs: Date.now() - t0 });
  };

  const blockedAssets = new Set<string>();

  const applyAsset = async (asset: PlannedAsset, bytes: Buffer, kind: string) => {
    const key = `${kind}:${asset.bucket}/${asset.objectPath}`.slice(0, 256);
    if (sha256Hex(bytes) !== asset.contentHash) {
      throw new MigrationError('asset_bytes_changed', 'Asset bytes no longer match the plan.');
    }
    const put = await destination.putObject(asset.bucket, asset.objectPath, bytes, asset.mimeType);
    if (put === 'created') {
      bytesUploaded += bytes.byteLength;
      objectsUploaded += 1;
    } else {
      const existingBytes = await destination.getObject(asset.bucket, asset.objectPath);
      if (!existingBytes || sha256Hex(existingBytes) !== asset.contentHash) {
        blockedAssets.add(asset.id);
        await destination.transaction((tx) =>
          record(tx, kind, key, 'blocked', {
            table: 'storage.objects',
            key: asset.objectPath,
            detail: 'storage_object_conflict'
          })
        );
        return;
      }
    }
    await destination.transaction(async (tx) => {
      const existing = await tx.getAssetByPath(asset.bucket, asset.objectPath);
      if (existing) {
        const same =
          existing.id === asset.id &&
          existing.contentHash === asset.contentHash &&
          Number(existing.byteSize) === asset.byteSize &&
          existing.mimeType === asset.mimeType;
        if (!same) blockedAssets.add(asset.id);
        await record(tx, kind, key, same ? 'already_present' : 'blocked', {
          table: 'assets',
          key: existing.id,
          hash: asset.contentHash,
          detail: same ? null : 'asset_row_conflict'
        });
        return;
      }
      await tx.insertAsset({
        id: asset.id,
        bucket: asset.bucket,
        objectPath: asset.objectPath,
        mimeType: asset.mimeType,
        byteSize: asset.byteSize,
        contentHash: asset.contentHash,
        originalFilename: asset.originalFilename
      });
      await record(tx, kind, key, 'created', {
        table: 'assets',
        key: asset.id,
        hash: asset.contentHash,
        detail: put === 'exists' ? 'object_preexisting_verified' : null
      });
    });
  };

  try {
    // ------------------------------------------------------------ assets
    await runStage('assets', plan.assets.length, async () => {
      for (const asset of plan.assets) {
        const bytes = options.assetBytes.get(asset.id);
        if (!bytes) throw new MigrationError('asset_bytes_missing', 'Asset bytes were not loaded.');
        await applyAsset(asset, bytes, 'asset');
        stageCount += 1;
        checkInterrupt('assets', false);
      }
    });

    // ----------------------------------------------------------- layouts
    await runStage('layouts', plan.layouts.length, async () => {
      for (const layout of plan.layouts) {
        await destination.transaction(async (tx) => {
          const key = `layout:${layout.configHash}`;
          const existing = await tx.getLayout(layout.id);
          if (existing) {
            const same = compareLayout(existing, layout);
            await record(tx, 'layout', key, same ? 'already_present' : 'blocked', {
              table: 'certificate_layouts',
              key: layout.id,
              hash: layout.configHash,
              detail: same ? null : 'layout_conflict'
            });
            return;
          }
          const background =
            layout.backgroundAssetId && !blockedAssets.has(layout.backgroundAssetId)
              ? layout.backgroundAssetId
              : null;
          await tx.insertLayout({
            id: layout.id,
            name: layout.name,
            config: layout.config,
            backgroundAssetId: background
          });
          await record(tx, 'layout', key, 'created', {
            table: 'certificate_layouts',
            key: layout.id,
            hash: layout.configHash
          });
        });
        stageCount += 1;
        checkInterrupt('layouts', false);
      }
    });

    // --------------------------------------------------------- templates
    await runStage('templates', plan.templates.length, async () => {
      for (const template of plan.templates) {
        await destination.transaction((tx) => applyTemplate(tx, template));
        stageCount += 1;
        checkInterrupt('templates', false);
      }
    });

    // ------------------------------------------------------- credentials
    const recipientsById = new Map(plan.recipients.map((r) => [r.id, r]));
    const pending = plan.credentials.filter((c) => !done.has(`credential|credential:${c.id}`));
    const verifiedRecipients = new Set<string>();
    await runStage('credentials', plan.credentials.length, async () => {
      for (let offset = 0; offset < pending.length; offset += batchSize) {
        const batch = pending.slice(offset, offset + batchSize);
        const batchRecipients = new Set<string>();
        await destination.transaction(async (tx) => {
          for (const credential of batch) {
            const recipient = recipientsById.get(credential.recipientId);
            if (!recipient)
              throw new MigrationError(
                'plan_inconsistent',
                'Credential references an unplanned recipient.'
              );
            const existingRecipient =
              verifiedRecipients.has(recipient.id) || batchRecipients.has(recipient.id)
                ? 'verified'
                : await tx.getRecipient(recipient.id);
            batchRecipients.add(recipient.id);
            if (existingRecipient === 'verified') {
              // Already created or verified earlier in this run.
            } else if (!existingRecipient) {
              await tx.insertRecipient({
                id: recipient.id,
                displayName: recipient.displayName,
                emailOriginal: recipient.emailOriginal,
                emailNormalized: recipient.emailNormalized
              });
              await record(tx, 'recipient', recipient.sourceKey, 'created', {
                table: 'recipients',
                key: recipient.id
              });
            } else if (
              (existingRecipient.displayName !== recipient.displayName ||
                existingRecipient.emailOriginal !== recipient.emailOriginal ||
                existingRecipient.emailNormalized !== recipient.emailNormalized) &&
              (await isConflictResolved(
                tx,
                'recipient',
                recipient.id,
                recipientSourceHash(recipient),
                recipientDestinationHash(existingRecipient)
              ))
            ) {
              await record(tx, 'recipient', recipient.sourceKey, 'already_present', {
                table: 'recipients',
                key: recipient.id,
                detail: 'conflict_resolved'
              });
            } else if (
              existingRecipient.displayName !== recipient.displayName ||
              existingRecipient.emailOriginal !== recipient.emailOriginal ||
              existingRecipient.emailNormalized !== recipient.emailNormalized
            ) {
              await record(tx, 'recipient', recipient.sourceKey, 'blocked', {
                table: 'recipients',
                key: recipient.id,
                detail: 'recipient_conflict'
              });
              await record(tx, 'credential', `credential:${credential.id}`, 'blocked', {
                table: 'credentials',
                key: credential.id,
                hash: credential.sourceHash,
                detail: 'recipient_conflict'
              });
              continue;
            } else {
              await record(tx, 'recipient', recipient.sourceKey, 'already_present', {
                table: 'recipients',
                key: recipient.id
              });
            }
            await applyCredential(tx, credential);
            stageCount += 1;
            checkInterrupt('credentials', true);
          }
        });
        for (const id of batchRecipients) verifiedRecipients.add(id);
        checkInterrupt('credentials', false);
        options.onProgress?.({
          stage: 'credentials',
          processed: Math.min(offset + batchSize, pending.length),
          total: pending.length
        });
      }
      if (plan.blocked.length) {
        await destination.transaction(async (tx) => {
          for (const entry of plan.blocked) {
            await record(tx, `blocked_${entry.kind}`, entry.sourceKey, 'blocked', {
              detail: entry.codes.join('+').slice(0, 120)
            });
            // A V1 identifier that cannot be imported must still never be reallocated.
            const id = entry.kind === 'credential' ? blockedCredentialId(entry.sourceKey) : null;
            if (!id || (await tx.getCredential(id))) continue;
            const reserved = await tx.reserveIdentifier(id, entry.sourceKey);
            await record(
              tx,
              'identifier_reservation',
              `reservation:${id}`,
              reserved === 'created' ? 'created' : 'already_present',
              {
                table: 'credential_identifier_reservations',
                key: id
              }
            );
          }
        });
      }
    });

    // ---------------------------------------------------------- settings
    await runStage('settings', plan.settings.length, async () => {
      for (const setting of plan.settings) {
        await destination.transaction(async (tx) => {
          const existing = await tx.getSetting(setting.key);
          const key = `setting:${setting.key}`;
          if (existing && sameJson(existing.value, setting.value)) {
            await record(tx, 'setting', key, 'already_present', {
              table: 'app_settings',
              key: setting.key
            });
            return;
          }
          if (
            existing &&
            (await isConflictResolved(
              tx,
              'setting',
              setting.key,
              valueHash(setting.value),
              valueHash(existing.value)
            ))
          ) {
            await record(tx, 'setting', key, 'already_present', {
              table: 'app_settings',
              key: setting.key,
              detail: 'conflict_resolved'
            });
            return;
          }
          if (
            existing &&
            !(await tx.wasWrittenByMigration('setting', setting.key, hashCanonical(existing.value)))
          ) {
            await record(tx, 'setting', key, 'blocked', {
              table: 'app_settings',
              key: setting.key,
              hash: hashCanonical(setting.value),
              detail: 'setting_conflict'
            });
            return;
          }
          await tx.upsertSetting(setting.key, setting.value);
          await record(tx, 'setting', key, existing ? 'updated' : 'created', {
            table: 'app_settings',
            key: setting.key,
            hash: hashCanonical(setting.value)
          });
        });
        stageCount += 1;
        checkInterrupt('settings', false);
      }
    });

    // ---------------------------------------------------------- archives
    await runStage('archives', options.archives.length, async () => {
      for (const archive of options.archives) {
        await applyAsset(
          {
            id: archive.assetId,
            bucket: 'private-assets',
            objectPath: archive.objectPath,
            mimeType: archive.mimeType,
            byteSize: archive.byteSize,
            contentHash: archive.contentHash,
            sourcePath: '',
            legacyReferences: [],
            originalFilename: `legacy-v1-preservation:${archive.category}`
          },
          archive.bytes,
          'archive'
        );
        stageCount += 1;
        checkInterrupt('archives', false);
      }
    });

    const anyBlocked = conflicts.length > 0 || plan.blocked.length > 0;
    const status: RunStatus = anyBlocked ? 'completed_with_blocked_records' : 'completed';
    const durationMs = Date.now() - started;
    await destination.updateRun(runId, {
      status,
      stage: 'finished',
      finishedAt: new Date().toISOString(),
      summary: {
        outcomes,
        conflicts: conflicts.length,
        blockedSourceRecords: plan.blocked.length,
        bytesUploaded,
        objectsUploaded,
        durationMs,
        stageMetrics
      }
    });
    return {
      runId,
      status,
      attempt: run.attempt,
      outcomes,
      conflicts,
      stageMetrics,
      bytesUploaded,
      objectsUploaded,
      durationMs
    };
  } catch (error) {
    const interrupted = error instanceof InjectedInterruption;
    await destination
      .updateRun(runId, {
        status: interrupted ? 'interrupted' : 'failed',
        errorCode: errorCode(error),
        errorMessage: sanitizeMigrationMessage(error)
      })
      .catch(() => undefined);
    throw error;
  } finally {
    await destination.unlock(plan.planHash);
  }

  async function applyTemplate(tx: DestinationTx, template: PlannedTemplate) {
    const key = `template:${template.id}`;
    let existing = await tx.getTemplate(template.id, true);
    let created = false;
    if (!existing) {
      existing = {
        id: template.id,
        title: template.title,
        status: template.status,
        currentVersionId: null
      };
      await tx.insertTemplate(existing);
      created = true;
    }
    const versions = await tx.listVersions(template.id);
    const legacyOwned =
      created ||
      versions.length === 0 ||
      (existing.currentVersionId === null &&
        versions.every((v) => v.snapshot.schema === 'legacy-v1-template-version/1')) ||
      versions.some(
        (v) =>
          v.id === existing!.currentVersionId &&
          v.snapshot.schema === 'legacy-v1-template-version/1'
      );
    let nextNumber = versions.reduce((max, v) => Math.max(max, v.versionNumber), 0) + 1;
    let versionConflict = false;
    for (const version of [...template.versions].sort((a, b) => a.order - b.order)) {
      const vkey = `version:${version.id}`;
      const found = versions.find((v) => v.id === version.id);
      if (found) {
        const same =
          found.templateId === version.templateId &&
          found.snapshot.contentHash === version.contentHash &&
          sameJson(found.snapshot, version.snapshot) === true &&
          found.isPublished === true &&
          found.artworkAssetId ===
            (version.artworkAssetId && !blockedAssets.has(version.artworkAssetId)
              ? version.artworkAssetId
              : null) &&
          found.certificateLayoutId === version.certificateLayoutId;
        if (!same) versionConflict = true;
        await record(tx, 'template_version', vkey, same ? 'already_present' : 'blocked', {
          table: 'badge_template_versions',
          key: version.id,
          hash: version.contentHash,
          detail: same ? null : 'version_conflict'
        });
        continue;
      }
      await tx.insertVersion({
        id: version.id,
        templateId: version.templateId,
        versionNumber: nextNumber,
        isPublished: true,
        snapshot: version.snapshot,
        artworkAssetId:
          version.artworkAssetId && !blockedAssets.has(version.artworkAssetId)
            ? version.artworkAssetId
            : null,
        certificateLayoutId: version.certificateLayoutId,
        publishedAt: version.publishedAt
      });
      nextNumber += 1;
      await record(tx, 'template_version', vkey, 'created', {
        table: 'badge_template_versions',
        key: version.id,
        hash: version.contentHash
      });
    }

    const desired = {
      id: template.id,
      title: template.title,
      status: template.status,
      currentVersionId: template.currentVersionId
    } as const;
    const differs =
      existing.title !== desired.title ||
      existing.status !== desired.status ||
      existing.currentVersionId !== desired.currentVersionId;
    if (!differs) {
      await record(tx, 'template', key, created ? 'created' : 'already_present', {
        table: 'badge_templates',
        key: template.id
      });
      return;
    }
    if (
      !versionConflict &&
      (await isConflictResolved(
        tx,
        'template',
        template.id,
        valueHash(desired),
        templateDestinationHash(existing)
      ))
    ) {
      await record(tx, 'template', key, 'already_present', {
        table: 'badge_templates',
        key: template.id,
        detail: 'conflict_resolved'
      });
      return;
    }
    if (!legacyOwned || versionConflict) {
      await record(tx, 'template', key, 'blocked', {
        table: 'badge_templates',
        key: template.id,
        detail: 'template_conflict'
      });
      return;
    }
    await tx.updateTemplate(desired);
    await record(tx, 'template', key, created ? 'created' : 'updated', {
      table: 'badge_templates',
      key: template.id
    });
  }

  async function applyCredential(tx: DestinationTx, credential: PlannedCredential) {
    const key = `credential:${credential.id}`;
    const planned = credentialRowFromPlan(credential);
    const existing = await tx.getCredential(credential.id);
    if (existing) {
      const diff = diffCredential(existing, planned);
      if (!diff.length) {
        await record(tx, 'credential', key, 'already_present', {
          table: 'credentials',
          key: credential.id,
          hash: credential.sourceHash
        });
      } else if (
        diff.every((field) => field === 'status' || field === 'deletedAt') &&
        existing.deletedAt === null &&
        credential.collection === 'deleted' &&
        credential.deletedAt
      ) {
        await tx.markCredentialDeleted(credential.id, credential.deletedAt);
        await record(tx, 'credential', key, 'updated', {
          table: 'credentials',
          key: credential.id,
          hash: credential.sourceHash,
          detail: 'deleted_in_v1_since_previous_run'
        });
      } else if (
        await isConflictResolved(
          tx,
          'credential',
          credential.id,
          credentialSourceHash(planned),
          credentialDestinationHash(existing)
        )
      ) {
        await record(tx, 'credential', key, 'already_present', {
          table: 'credentials',
          key: credential.id,
          hash: credential.sourceHash,
          detail: 'conflict_resolved'
        });
      } else {
        await record(tx, 'credential', key, 'blocked', {
          table: 'credentials',
          key: credential.id,
          hash: credential.sourceHash,
          detail: `credential_conflict:${diff.join(',')}`.slice(0, 120)
        });
        return;
      }
    } else {
      const slugOwner = await tx.getCredentialIdBySlug(credential.slug);
      if (slugOwner) {
        await record(tx, 'credential', key, 'blocked', {
          table: 'credentials',
          key: credential.id,
          hash: credential.sourceHash,
          detail: 'slug_owned_by_other_credential'
        });
        return;
      }
      await tx.insertCredential(planned);
      await record(tx, 'credential', key, 'created', {
        table: 'credentials',
        key: credential.id,
        hash: credential.sourceHash
      });
    }

    if (!credential.artifacts.length) return;
    const existingArtifacts = await tx.listArtifacts(credential.id);
    for (const artifact of credential.artifacts) {
      const akey = `artifact:${credential.id}:${artifact.kind}`;
      const found = existingArtifacts.find((a) => a.kind === artifact.kind);
      if (found) {
        const outcome = await compareArtifact(tx, credential.id, found, artifact);
        await record(tx, 'artifact', akey, outcome === 'conflict' ? 'blocked' : 'already_present', {
          table: 'credential_artifacts',
          key: `${credential.id}/${artifact.kind}`,
          hash: artifact.contentHash,
          detail:
            outcome === 'conflict'
              ? 'artifact_conflict'
              : outcome === 'superseded'
                ? 'artifact_superseded_by_correction'
                : null
        });
        continue;
      }
      await tx.insertArtifact({
        credentialId: credential.id,
        kind: artifact.kind,
        content: artifact.content,
        contentHash: artifact.contentHash
      });
      await record(tx, 'artifact', akey, 'created', {
        table: 'credential_artifacts',
        key: `${credential.id}/${artifact.kind}`,
        hash: artifact.contentHash
      });
    }
  }
}
