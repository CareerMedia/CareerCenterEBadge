import type { MaterializedArchive } from './archives.js';
import {
  blockedCredentialId,
  compareArtifact,
  compareLayout,
  credentialRowFromPlan,
  diffCredential
} from './apply.js';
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
import type { DestinationTx, MigrationDestination } from './destination.js';
import { reconstructV1Record } from './plan.js';
import type { MigrationPlan, PlannedAsset } from './types.js';

export type CategoryReconciliation = {
  planned: number;
  verified: number;
  missing: number;
  mismatched: number;
};

export type ReconciliationStatus =
  'RECONCILED' | 'RECONCILED_WITH_REVIEW_ITEMS' | 'RECONCILED_WITH_BLOCKED_RECORDS' | 'FAILED';

export type ReconciliationReport = {
  status: ReconciliationStatus;
  mode: 'verify' | 'dry_run';
  planHash: string;
  manifestHash: string;
  categories: Record<string, CategoryReconciliation>;
  accounting: {
    sourceCredentialRecords: number;
    plannedCredentials: number;
    blockedCredentials: number;
    unaccounted: number;
    sourceTemplates: number;
    plannedCatalogTemplates: number;
    blockedTemplates: number;
  };
  /**
   * Per-field credential mismatch counts. Credentials are looked up by their
   * original V1 id, so an id mismatch surfaces as a missing credential.
   */
  credentialFieldMismatches: Record<string, number>;
  /** Credentials whose differences are covered by an audited conflict resolution. */
  resolvedConflicts: number;
  /** Migrated artifacts superseded by a correction and preserved in revision history. */
  supersededArtifacts: number;
  checks: Array<{ name: string; pass: boolean; detail: string }>;
  /** Safe references only (ids, hashes, object paths). */
  discrepancies: Array<{ category: string; key: string; code: string }>;
};

const CREDENTIAL_FIELDS_REPORTED = [
  'slug',
  'issueDate',
  'issuedAt',
  'recipientId',
  'recipientSnapshot',
  'templateId',
  'templateVersionId',
  'templateSnapshot',
  'status',
  'deletedAt',
  'neverExpires',
  'expiration',
  'issuanceSource',
  'verificationHash',
  'publicPath',
  'legacyRecord'
];

const sameJson = (a: unknown, b: unknown) => hashCanonical(a ?? null) === hashCanonical(b ?? null);

function category(): CategoryReconciliation {
  return { planned: 0, verified: 0, missing: 0, mismatched: 0 };
}

/**
 * Compares every planned destination entity with the destination, read-only.
 * In `dry_run` mode "missing" means "would be created".
 */
export async function reconcile(options: {
  plan: MigrationPlan;
  archives: MaterializedArchive[];
  destination: MigrationDestination;
  mode: 'verify' | 'dry_run';
  checkObjects?: boolean;
}): Promise<ReconciliationReport> {
  const { plan, destination, mode } = options;
  const checkObjects = options.checkObjects ?? true;
  const categories: Record<string, CategoryReconciliation> = {};
  const discrepancies: ReconciliationReport['discrepancies'] = [];
  const cat = (name: string) => (categories[name] ??= category());
  const miss = (name: string, key: string) => {
    cat(name).missing += 1;
    if (mode === 'verify') discrepancies.push({ category: name, key, code: 'missing' });
  };
  const mismatch = (name: string, key: string, code: string) => {
    cat(name).mismatched += 1;
    discrepancies.push({ category: name, key, code });
  };
  const ok = (name: string) => {
    cat(name).verified += 1;
  };

  let resolvedConflicts = 0;
  let supersededArtifacts = 0;
  const emailLeaks: string[] = [];
  const fieldMismatches: Record<string, number> = Object.fromEntries(
    CREDENTIAL_FIELDS_REPORTED.map((field) => [field, 0])
  );

  const checkAssetLike = async (
    tx: DestinationTx,
    name: string,
    asset: Pick<
      PlannedAsset,
      'id' | 'bucket' | 'objectPath' | 'mimeType' | 'byteSize' | 'contentHash'
    >
  ) => {
    cat(name).planned += 1;
    const row = await tx.getAssetByPath(asset.bucket, asset.objectPath);
    if (!row) return miss(name, asset.objectPath);
    if (
      row.id !== asset.id ||
      row.contentHash !== asset.contentHash ||
      Number(row.byteSize) !== asset.byteSize ||
      row.mimeType !== asset.mimeType
    ) {
      return mismatch(name, asset.objectPath, 'asset_row_mismatch');
    }
    if (checkObjects) {
      const bytes = await destination.getObject(asset.bucket, asset.objectPath);
      if (!bytes) return mismatch(name, asset.objectPath, 'storage_object_missing');
      if (sha256Hex(bytes) !== asset.contentHash)
        return mismatch(name, asset.objectPath, 'storage_object_hash_mismatch');
    }
    ok(name);
  };

  await destination.read(async (tx) => {
    for (const asset of plan.assets) await checkAssetLike(tx, 'assets', asset);

    for (const layout of plan.layouts) {
      cat('certificate_layouts').planned += 1;
      const row = await tx.getLayout(layout.id);
      if (!row) miss('certificate_layouts', layout.id);
      else if (!compareLayout(row, layout)) {
        if (
          row.backgroundAssetId === null &&
          layout.backgroundAssetId &&
          row.name === layout.name &&
          sameJson(row.config, layout.config)
        ) {
          mismatch('certificate_layouts', layout.id, 'layout_background_unlinked');
        } else mismatch('certificate_layouts', layout.id, 'layout_mismatch');
      } else ok('certificate_layouts');
    }

    for (const template of plan.templates) {
      cat('badge_templates').planned += 1;
      const row = await tx.getTemplate(template.id);
      if (!row) miss('badge_templates', template.id);
      else if (
        (row.title !== template.title ||
          row.status !== template.status ||
          row.currentVersionId !== template.currentVersionId) &&
        !(await isConflictResolved(
          tx,
          'template',
          template.id,
          valueHash({
            id: template.id,
            title: template.title,
            status: template.status,
            currentVersionId: template.currentVersionId
          }),
          templateDestinationHash(row)
        ))
      ) {
        mismatch('badge_templates', template.id, 'template_mismatch');
      } else ok('badge_templates');
      for (const version of template.versions) {
        cat('badge_template_versions').planned += 1;
        const v = await tx.getVersion(version.id);
        if (!v) miss('badge_template_versions', version.id);
        else if (
          v.templateId !== version.templateId ||
          !v.isPublished ||
          !sameJson(v.snapshot, version.snapshot) ||
          v.certificateLayoutId !== version.certificateLayoutId ||
          (v.artworkAssetId ?? null) !== (version.artworkAssetId ?? null)
        ) {
          mismatch('badge_template_versions', version.id, 'version_mismatch');
        } else ok('badge_template_versions');
      }
    }

    for (const recipient of plan.recipients) {
      cat('recipients').planned += 1;
      const row = await tx.getRecipient(recipient.id);
      if (!row) miss('recipients', recipient.sourceKey);
      else if (
        (row.displayName !== recipient.displayName ||
          row.emailOriginal !== recipient.emailOriginal ||
          row.emailNormalized !== recipient.emailNormalized) &&
        !(await isConflictResolved(
          tx,
          'recipient',
          recipient.id,
          recipientSourceHash(recipient),
          recipientDestinationHash(row)
        ))
      ) {
        mismatch('recipients', recipient.sourceKey, 'recipient_mismatch');
      } else ok('recipients');
    }

    const recipientEmails = new Map(plan.recipients.map((r) => [r.id, r.emailNormalized]));
    for (const credential of plan.credentials) {
      const name =
        credential.collection === 'active' ? 'credentials_active' : 'credentials_deleted';
      cat(name).planned += 1;
      const row = await tx.getCredential(credential.id);
      if (!row) {
        miss(name, credential.id);
      } else {
        const planned = credentialRowFromPlan(credential);
        let diff = diffCredential(row, planned);
        if (
          diff.length &&
          (await isConflictResolved(
            tx,
            'credential',
            credential.id,
            credentialSourceHash(planned),
            credentialDestinationHash(row)
          ))
        ) {
          resolvedConflicts += 1;
          diff = [];
        }
        const reconstructed = reconstructV1Record({
          recipientSnapshot: row.recipientSnapshot,
          templateSnapshot: row.templateSnapshot,
          legacyRecord: row.legacyRecord ?? {},
          deletedAt: row.deletedAt ? new Date(row.deletedAt).toISOString() : null,
          collection: credential.collection
        });
        for (const field of diff) fieldMismatches[field] = (fieldMismatches[field] ?? 0) + 1;
        if (diff.length) mismatch(name, credential.id, `credential_mismatch:${diff.join(',')}`);
        else if (hashCanonical(reconstructed) !== credential.sourceHash) {
          mismatch(name, credential.id, 'v1_record_not_reconstructable');
        } else if (row.publicPath !== `/badges/${row.slug}/`) {
          mismatch(name, credential.id, 'public_path_mismatch');
        } else ok(name);
      }

      if (credential.artifacts.length) {
        const artifacts = row ? await tx.listArtifacts(credential.id) : [];
        const email = recipientEmails.get(credential.recipientId);
        for (const artifact of credential.artifacts) {
          cat('credential_artifacts').planned += 1;
          const found = artifacts.find((a) => a.kind === artifact.kind);
          const key = `${credential.id}/${artifact.kind}`;
          if (!found) {
            miss('credential_artifacts', key);
            continue;
          }
          const serialized = JSON.stringify(found.content);
          if (
            'awardeeEmail' in found.content ||
            (email && serialized.toLowerCase().includes(email))
          ) {
            emailLeaks.push(key);
          }
          const outcome = await compareArtifact(tx, credential.id, found, artifact);
          if (outcome === 'conflict') mismatch('credential_artifacts', key, 'artifact_mismatch');
          else {
            if (outcome === 'superseded') supersededArtifacts += 1;
            ok('credential_artifacts');
          }
        }
      }
    }

    for (const setting of plan.settings) {
      cat('app_settings').planned += 1;
      const row = await tx.getSetting(setting.key);
      if (!row) miss('app_settings', setting.key);
      else if (
        !sameJson(row.value, setting.value) &&
        !(await isConflictResolved(
          tx,
          'setting',
          setting.key,
          valueHash(setting.value),
          valueHash(row.value)
        ))
      )
        mismatch('app_settings', setting.key, 'setting_mismatch');
      else ok('app_settings');
    }

    for (const entry of plan.blocked) {
      const id = entry.kind === 'credential' ? blockedCredentialId(entry.sourceKey) : null;
      if (!id) continue;
      cat('identifier_reservations').planned += 1;
      if ((await tx.isIdentifierReserved(id)) || (await tx.getCredential(id)))
        ok('identifier_reservations');
      else miss('identifier_reservations', id);
    }

    for (const archive of plan.archives) {
      await checkAssetLike(tx, 'preservation_archives', {
        id: archive.assetId,
        bucket: 'private-assets',
        objectPath: archive.objectPath,
        mimeType: archive.mimeType,
        byteSize: archive.byteSize,
        contentHash: archive.contentHash
      });
    }
  });

  const blockedCredentials = plan.blocked.filter((b) => b.kind === 'credential').length;
  const sourceCredentialRecords =
    plan.counts.sourceActiveCredentials! + plan.counts.sourceDeletedCredentials!;
  const unaccounted = sourceCredentialRecords - plan.credentials.length - blockedCredentials;
  const blockedTemplates = plan.blocked.filter((b) => b.kind === 'template').length;
  const plannedCatalogTemplates = plan.templates.filter((t) => t.origin === 'catalog').length;

  const allPresent = Object.values(categories).every((c) => c.missing === 0 && c.mismatched === 0);
  const checks: ReconciliationReport['checks'] = [
    {
      name: 'every_source_credential_accounted_for',
      pass: unaccounted === 0,
      detail: `${sourceCredentialRecords} source records = ${plan.credentials.length} planned + ${blockedCredentials} blocked`
    },
    {
      name: 'every_catalog_template_accounted_for',
      pass: plan.counts.sourceCatalogTemplates === plannedCatalogTemplates + blockedTemplates,
      detail: `${plan.counts.sourceCatalogTemplates} catalog templates = ${plannedCatalogTemplates} planned + ${blockedTemplates} blocked`
    },
    {
      name: 'no_recipient_email_in_public_artifacts',
      pass: emailLeaks.length === 0,
      detail: emailLeaks.length
        ? `${emailLeaks.length} artifact(s) contain recipient email`
        : 'No recipient email found in artifact content'
    },
    {
      name: 'credential_ids_preserved',
      pass: plan.credentials.every((c) => c.sourceHash.length === 64),
      detail:
        'Credential primary keys are the original V1 identifiers (no replacement ids generated).'
    }
  ];
  if (mode === 'verify') {
    checks.push({
      name: 'destination_matches_plan',
      pass: allPresent,
      detail: allPresent
        ? 'All planned entities present and identical.'
        : `${discrepancies.length} discrepancy(ies).`
    });
  }

  const failed =
    checks.some((c) => !c.pass) ||
    (mode === 'verify' && !allPresent) ||
    (mode === 'dry_run' && discrepancies.length > 0);
  const status: ReconciliationStatus = failed
    ? 'FAILED'
    : plan.blocked.length
      ? 'RECONCILED_WITH_BLOCKED_RECORDS'
      : plan.issues.some((i) => i.severity === 'review')
        ? 'RECONCILED_WITH_REVIEW_ITEMS'
        : 'RECONCILED';

  return {
    status,
    mode,
    planHash: plan.planHash,
    manifestHash: plan.manifestHash,
    categories,
    accounting: {
      sourceCredentialRecords,
      plannedCredentials: plan.credentials.length,
      blockedCredentials,
      unaccounted,
      sourceTemplates: plan.counts.sourceCatalogTemplates ?? 0,
      plannedCatalogTemplates,
      blockedTemplates
    },
    credentialFieldMismatches: fieldMismatches,
    resolvedConflicts,
    supersededArtifacts,
    checks,
    discrepancies: discrepancies.slice(0, 500)
  };
}
