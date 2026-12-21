/**
 * Controlled, auditable resolution of legacy migration conflicts (Phase 5).
 *
 * Workflow (guarded CLI, synthetic data only in Phase 5):
 *   1. `conflicts`: read-only review of every planned row whose destination
 *      differs and is not covered by an earlier resolution. Written to a
 *      private (0600, gitignored) review file with source vs destination
 *      values and a deterministic conflict id.
 *   2. The operator completes the generated plan template: for each conflict
 *      they decide, an explicit `decision` (`accept_source` or
 *      `keep_destination`), `confirmed: true`, and a reason. The template
 *      starts with `decision: null, confirmed: false`; nothing is approved by
 *      default. Undecided conflicts stay unresolved and block cutover.
 *   3. `resolve-conflicts`: verifies plan/manifest hashes, re-derives each
 *      conflict under row locks (stale plans are rejected), applies every
 *      decision in one transaction through the credential engine's lifecycle
 *      and correction paths, and records append-only resolution rows,
 *      credential events, and audit rows.
 *   4. `apply`/`verify` treat a row as reconciled while both the source hash
 *      and the post-resolution destination hash still match.
 */
import type pg from 'pg';
import { AppError } from '../../../../../shared/src/index.js';
import { writeAudit, appendCredentialEvent } from '../credentials/audit.js';
import { correctInTransaction, type CorrectionChanges } from '../credentials/corrections.js';
import {
  restoreTarget,
  transitionInTransaction,
  type LifecycleAction
} from '../credentials/lifecycle.js';
import { loadCredential } from '../credentials/repository.js';
import { credentialRowFromPlan, diffCredential } from './apply.js';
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
import { LEGACY_EXPIRY_KEYS } from '../credentials/expiration.js';
import type { CredentialRow, DestinationTx, MigrationDestination } from './destination.js';
import type { PgStorageDestination } from './destination-pg.js';
import { MigrationError } from './errors.js';
import type {
  JsonRecord,
  MigrationPlan,
  PlannedCredential,
  PlannedRecipient,
  PlannedSetting,
  PlannedTemplate
} from './types.js';

export const REVIEW_FORMAT = 'legacy-conflict-review/1';
export const RESOLUTION_FORMAT = 'legacy-conflict-resolution/2';

export type ConflictKind = 'credential' | 'recipient' | 'setting' | 'template';
export type ConflictDecision = 'accept_source' | 'keep_destination';

export type ConflictEntry = {
  conflictId: string;
  kind: ConflictKind;
  destinationTable: string;
  destinationKey: string;
  code: string;
  fields: string[];
  allowedDecisions: ConflictDecision[];
  /** What accept_source would do (for the reviewer). */
  acceptEffect: string | null;
  sourceHash: string;
  destinationHash: string;
  /** Private: may contain recipient data. */
  source: JsonRecord;
  destination: JsonRecord;
};

export type ConflictReview = {
  format: typeof REVIEW_FORMAT;
  manifestHash: string;
  planHash: string;
  reviewHash: string;
  generatedAt: string;
  conflicts: ConflictEntry[];
};

export type ResolutionPlan = {
  format: typeof RESOLUTION_FORMAT;
  manifestHash: string;
  planHash: string;
  reviewHash: string;
  decisions: Array<{
    conflictId: string;
    decision: ConflictDecision;
    /** Must be literally `true`: the operator reviewed this conflict and chose the decision. */
    confirmed: true;
    reason: string;
  }>;
};

export type ConflictSummary = {
  conflictId: string;
  kind: ConflictKind;
  code: string;
  destinationKey: string;
  fields: string[];
};

const LIFECYCLE_FIELDS = new Set(['status', 'deletedAt']);
const CORRECTABLE_FIELDS = new Set([
  'recipientSnapshot',
  'issueDate',
  'expiration',
  'neverExpires'
]);
/** Keys inside the raw V1 record whose change a lifecycle transition reproduces. */
const LIFECYCLE_LEGACY_KEYS = new Set(['status']);
/** Keys inside the raw V1 record whose change a correction revision reproduces. */
const CORRECTABLE_LEGACY_KEYS = new Set<string>([
  'awardeeName',
  'awardeeEmail',
  'issueDate',
  'issueDateISO',
  'neverExpires',
  'verificationHash',
  ...LEGACY_EXPIRY_KEYS
]);

/** Top-level keys whose values differ between two raw V1 records. */
export function legacyRecordDiffKeys(a: unknown, b: unknown): string[] {
  const left = (a && typeof a === 'object' ? a : {}) as JsonRecord;
  const right = (b && typeof b === 'object' ? b : {}) as JsonRecord;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys]
    .filter((key) => hashCanonical(left[key] ?? null) !== hashCanonical(right[key] ?? null))
    .sort();
}

/**
 * Which engine operation reproduces the V1 change, if any. Column differences
 * must stay inside one category, and the raw V1 record may only differ in the
 * keys that category owns; anything else is keep_destination only.
 */
export function credentialAcceptEffect(
  existing: CredentialRow,
  planned: CredentialRow,
  diff: string[]
): string | null {
  const legacyKeys = diff.includes('legacyRecord')
    ? legacyRecordDiffKeys(existing.legacyRecord, planned.legacyRecord)
    : [];
  const columns = diff.filter((f) => f !== 'legacyRecord');
  if (
    columns.length &&
    columns.every((f) => LIFECYCLE_FIELDS.has(f)) &&
    legacyKeys.every((k) => LIFECYCLE_LEGACY_KEYS.has(k))
  ) {
    const action = lifecycleActionFor(existing, planned);
    return action ? `lifecycle:${action}` : null;
  }
  if (
    columns.some((f) => CORRECTABLE_FIELDS.has(f)) &&
    columns.every((f) => CORRECTABLE_FIELDS.has(f) || f === 'verificationHash') &&
    legacyKeys.every((k) => CORRECTABLE_LEGACY_KEYS.has(k)) &&
    existing.status !== 'identifier_reserved'
  ) {
    return 'correction_revision';
  }
  return null;
}

function conflictIdFor(
  plan: MigrationPlan,
  kind: ConflictKind,
  key: string,
  src: string,
  dst: string
) {
  return sha256Hex(`${plan.manifestHash}|${kind}|${key}|${src}|${dst}`);
}

function pickFields(row: object, fields: string[]): JsonRecord {
  const out: JsonRecord = {};
  for (const field of fields) out[field] = (row as JsonRecord)[field] ?? null;
  return out;
}

export function lifecycleActionFor(
  existing: Pick<CredentialRow, 'status'>,
  planned: Pick<CredentialRow, 'status'>
): LifecycleAction | null {
  if (planned.status === 'identifier_reserved' && existing.status !== 'identifier_reserved')
    return 'delete';
  if (existing.status === 'identifier_reserved' && planned.status !== 'identifier_reserved')
    return 'restore';
  if (existing.status === 'valid' && planned.status === 'revoked') return 'revoke';
  return null;
}

export async function credentialConflict(
  tx: DestinationTx,
  plan: MigrationPlan,
  credential: PlannedCredential
): Promise<ConflictEntry | null> {
  const existing = await tx.getCredential(credential.id);
  if (!existing) return null;
  const planned = credentialRowFromPlan(credential);
  const diff = diffCredential(existing, planned);
  if (!diff.length) return null;
  if (
    diff.every((f) => LIFECYCLE_FIELDS.has(f)) &&
    existing.deletedAt === null &&
    credential.collection === 'deleted' &&
    credential.deletedAt
  ) {
    return null; // apply records this deletion automatically
  }
  const sourceHash = credentialSourceHash(planned);
  const destinationHash = credentialDestinationHash(existing);
  if (await isConflictResolved(tx, 'credential', credential.id, sourceHash, destinationHash))
    return null;
  const acceptEffect = credentialAcceptEffect(existing, planned, diff);
  const allowed: ConflictDecision[] = acceptEffect
    ? ['accept_source', 'keep_destination']
    : ['keep_destination'];
  const legacyKeys = diff.includes('legacyRecord')
    ? legacyRecordDiffKeys(existing.legacyRecord, planned.legacyRecord)
    : [];
  const valueFields = diff.filter((f) => f !== 'legacyRecord');
  const legacyValues = (row: CredentialRow) => {
    const record = (row.legacyRecord ?? {}) as JsonRecord;
    return Object.fromEntries(legacyKeys.map((k) => [k, record[k] ?? null]));
  };
  return {
    conflictId: conflictIdFor(plan, 'credential', credential.id, sourceHash, destinationHash),
    kind: 'credential',
    destinationTable: 'credentials',
    destinationKey: credential.id,
    code: `credential_conflict:${diff.join(',')}`.slice(0, 120),
    fields: [...diff, ...legacyKeys.map((k) => `legacyRecord.${k}`)],
    allowedDecisions: allowed,
    acceptEffect,
    sourceHash,
    destinationHash,
    source: { ...pickFields(planned, valueFields), legacyRecord: legacyValues(planned) },
    destination: {
      ...pickFields(existing, valueFields),
      legacyRecord: legacyValues(existing),
      rowVersion: existing.rowVersion ?? null
    }
  };
}

export async function recipientConflict(
  tx: DestinationTx,
  plan: MigrationPlan,
  recipient: PlannedRecipient
): Promise<ConflictEntry | null> {
  const existing = await tx.getRecipient(recipient.id);
  if (!existing) return null;
  const fields = (['displayName', 'emailOriginal', 'emailNormalized'] as const).filter(
    (f) => existing[f] !== recipient[f]
  );
  if (!fields.length) return null;
  const sourceHash = recipientSourceHash(recipient);
  const destinationHash = recipientDestinationHash(existing);
  if (await isConflictResolved(tx, 'recipient', recipient.id, sourceHash, destinationHash))
    return null;
  return {
    conflictId: conflictIdFor(plan, 'recipient', recipient.id, sourceHash, destinationHash),
    kind: 'recipient',
    destinationTable: 'recipients',
    destinationKey: recipient.id,
    code: 'recipient_conflict',
    fields: [...fields],
    allowedDecisions: ['accept_source', 'keep_destination'],
    acceptEffect: 'recipient_profile_update',
    sourceHash,
    destinationHash,
    source: pickFields(recipient, [...fields]),
    destination: { ...pickFields(existing, [...fields]), rowVersion: existing.rowVersion ?? null }
  };
}

export async function settingConflict(
  tx: DestinationTx,
  plan: MigrationPlan,
  setting: PlannedSetting
): Promise<ConflictEntry | null> {
  const existing = await tx.getSetting(setting.key);
  if (!existing || valueHash(existing.value) === valueHash(setting.value)) return null;
  if (await tx.wasWrittenByMigration('setting', setting.key, hashCanonical(existing.value)))
    return null; // apply updates migration-owned values itself
  const sourceHash = valueHash(setting.value);
  const destinationHash = valueHash(existing.value);
  if (await isConflictResolved(tx, 'setting', setting.key, sourceHash, destinationHash))
    return null;
  return {
    conflictId: conflictIdFor(plan, 'setting', setting.key, sourceHash, destinationHash),
    kind: 'setting',
    destinationTable: 'app_settings',
    destinationKey: setting.key,
    code: 'setting_conflict',
    fields: ['value'],
    allowedDecisions: ['accept_source', 'keep_destination'],
    acceptEffect: 'setting_upsert',
    sourceHash,
    destinationHash,
    source: { value: setting.value as JsonRecord },
    destination: { value: existing.value as JsonRecord }
  };
}

function desiredTemplate(template: PlannedTemplate) {
  return {
    id: template.id,
    title: template.title,
    status: template.status,
    currentVersionId: template.currentVersionId
  };
}

export async function templateConflict(
  tx: DestinationTx,
  plan: MigrationPlan,
  template: PlannedTemplate
): Promise<ConflictEntry | null> {
  const existing = await tx.getTemplate(template.id);
  if (!existing) return null;
  const desired = desiredTemplate(template);
  const fields = (['title', 'status', 'currentVersionId'] as const).filter(
    (f) => existing[f] !== desired[f]
  );
  if (!fields.length) return null;
  const versions = await tx.listVersions(template.id);
  const legacyOwned =
    versions.length === 0 ||
    (existing.currentVersionId === null &&
      versions.every((v) => v.snapshot.schema === 'legacy-v1-template-version/1')) ||
    versions.some(
      (v) =>
        v.id === existing.currentVersionId && v.snapshot.schema === 'legacy-v1-template-version/1'
    );
  const versionConflict = template.versions.some((planned) => {
    const found = versions.find((v) => v.id === planned.id);
    return Boolean(found && found.snapshot.contentHash !== planned.contentHash);
  });
  const allPlannedVersionsPresent = template.versions.every((p) =>
    versions.some((v) => v.id === p.id)
  );
  if (legacyOwned && !versionConflict) return null; // apply converges it
  const sourceHash = valueHash(desired);
  const destinationHash = templateDestinationHash(existing);
  if (await isConflictResolved(tx, 'template', template.id, sourceHash, destinationHash))
    return null;
  const acceptable = !versionConflict && allPlannedVersionsPresent;
  return {
    conflictId: conflictIdFor(plan, 'template', template.id, sourceHash, destinationHash),
    kind: 'template',
    destinationTable: 'badge_templates',
    destinationKey: template.id,
    code: versionConflict ? 'template_version_conflict' : 'template_conflict',
    fields: [...fields],
    allowedDecisions: acceptable ? ['accept_source', 'keep_destination'] : ['keep_destination'],
    acceptEffect: acceptable ? 'template_row_update' : null,
    sourceHash,
    destinationHash,
    source: pickFields(desired, [...fields]),
    destination: pickFields(existing, [...fields])
  };
}

async function collectConflicts(tx: DestinationTx, plan: MigrationPlan) {
  const out: ConflictEntry[] = [];
  for (const template of plan.templates) {
    const c = await templateConflict(tx, plan, template);
    if (c) out.push(c);
  }
  for (const recipient of plan.recipients) {
    const c = await recipientConflict(tx, plan, recipient);
    if (c) out.push(c);
  }
  for (const credential of plan.credentials) {
    const c = await credentialConflict(tx, plan, credential);
    if (c) out.push(c);
  }
  for (const setting of plan.settings) {
    const c = await settingConflict(tx, plan, setting);
    if (c) out.push(c);
  }
  return out;
}

/** Read-only conflict review. */
export async function reviewConflicts(
  plan: MigrationPlan,
  destination: MigrationDestination
): Promise<ConflictReview> {
  const conflicts = await destination.read((tx) => collectConflicts(tx, plan));
  return {
    format: REVIEW_FORMAT,
    manifestHash: plan.manifestHash,
    planHash: plan.planHash,
    reviewHash: hashCanonical({ planHash: plan.planHash, conflicts }),
    generatedAt: new Date().toISOString(),
    conflicts
  };
}

const summaryOf = (c: ConflictEntry): ConflictSummary => ({
  conflictId: c.conflictId,
  kind: c.kind,
  code: c.code,
  destinationKey: c.kind === 'recipient' ? 'recipient' : c.destinationKey,
  fields: c.fields
});

/**
 * Plan template for the operator. Every decision starts undecided and
 * unconfirmed so an unedited template can never be applied.
 */
export function buildResolutionTemplate(review: ConflictReview) {
  return {
    format: RESOLUTION_FORMAT,
    manifestHash: review.manifestHash,
    planHash: review.planHash,
    reviewHash: review.reviewHash,
    instructions:
      'For each conflict you decide: set decision to one of allowedDecisions, confirmed to true, and a 3-1000 character reason. Remove entries you are not deciding now; they stay unresolved and block cutover.',
    decisions: review.conflicts.map((c) => ({
      conflictId: c.conflictId,
      kind: c.kind,
      code: c.code,
      fields: c.fields,
      allowedDecisions: c.allowedDecisions,
      decision: null,
      confirmed: false,
      reason: ''
    }))
  };
}

/**
 * Cutover gate (Phase 16): every unresolved conflict blocks cutover. A
 * conflict is resolved only by an explicit, confirmed, recorded decision
 * whose source and destination hashes still match.
 */
export function assessCutoverReadiness(review: ConflictReview) {
  const byKind: Record<ConflictKind, number> = {
    credential: 0,
    recipient: 0,
    setting: 0,
    template: 0
  };
  for (const c of review.conflicts) byKind[c.kind] += 1;
  return {
    ready: review.conflicts.length === 0,
    blockingConflicts: review.conflicts.length,
    byKind,
    unresolved: review.conflicts.map(summaryOf)
  };
}

/** Safe console/report summary: ids, kinds, codes, field names. No values. */
export function summarizeReview(review: ConflictReview) {
  return {
    planHash: review.planHash,
    reviewHash: review.reviewHash,
    total: review.conflicts.length,
    conflicts: review.conflicts.map((c) => ({
      conflictId: c.conflictId,
      kind: c.kind,
      destinationKey:
        c.kind === 'credential' || c.kind === 'template' || c.kind === 'setting'
          ? c.destinationKey
          : 'recipient',
      code: c.code,
      fields: c.fields,
      allowedDecisions: c.allowedDecisions,
      acceptEffect: c.acceptEffect
    }))
  };
}

export function validateResolutionPlan(plan: MigrationPlan, resolution: unknown): ResolutionPlan {
  const r = resolution as ResolutionPlan;
  const fail = (message: string): never => {
    throw new MigrationError('resolution_plan_invalid', message);
  };
  if (!r || typeof r !== 'object' || r.format !== RESOLUTION_FORMAT)
    fail('Unsupported resolution plan format.');
  if (r.manifestHash !== plan.manifestHash || r.planHash !== plan.planHash) {
    throw new MigrationError(
      'resolution_plan_stale',
      'The resolution plan was made for a different snapshot or plan.'
    );
  }
  if (typeof r.reviewHash !== 'string' || !/^[a-f0-9]{64}$/.test(r.reviewHash))
    fail('reviewHash is required.');
  if (!Array.isArray(r.decisions) || !r.decisions.length || r.decisions.length > 500)
    fail('decisions must contain 1-500 entries.');
  const seen = new Set<string>();
  for (const d of r.decisions) {
    if (!d || typeof d.conflictId !== 'string' || !/^[a-f0-9]{64}$/.test(d.conflictId))
      fail('Each decision needs a conflictId.');
    if (seen.has(d.conflictId)) fail('Duplicate conflictId in resolution plan.');
    seen.add(d.conflictId);
    if (d.decision === null || d.decision === undefined)
      throw new MigrationError(
        'resolution_decision_missing',
        'Every listed conflict needs an explicit decision; remove conflicts you are not deciding.'
      );
    if (d.decision !== 'accept_source' && d.decision !== 'keep_destination')
      fail('Unsupported decision.');
    if ((d as { confirmed?: unknown }).confirmed !== true)
      throw new MigrationError(
        'resolution_decision_unconfirmed',
        'Each decision must be explicitly confirmed (confirmed: true).'
      );
    if (typeof d.reason !== 'string' || d.reason.trim().length < 3 || d.reason.trim().length > 1000)
      fail('Each decision needs a reason (3-1000 characters).');
  }
  return r;
}

export type ResolutionOutcome = {
  conflictId: string;
  kind: ConflictKind;
  decision: ConflictDecision;
  code: string;
  destinationKey: string;
};

async function lockEntity(
  client: pg.PoolClient,
  entry: Pick<ConflictEntry, 'kind' | 'destinationKey'>
) {
  const sql: Record<ConflictKind, string> = {
    credential: 'select 1 from public.credentials where id = $1 for update',
    recipient: 'select 1 from public.recipients where id = $1::uuid for update',
    setting: 'select 1 from public.app_settings where key = $1 for update',
    template: 'select 1 from public.badge_templates where id = $1 for update'
  };
  await client.query(sql[entry.kind], [entry.destinationKey]);
}

async function recompute(
  tx: DestinationTx,
  plan: MigrationPlan,
  entry: Pick<ConflictEntry, 'kind' | 'destinationKey'>
): Promise<ConflictEntry | null> {
  switch (entry.kind) {
    case 'credential': {
      const c = plan.credentials.find((x) => x.id === entry.destinationKey);
      return c ? credentialConflict(tx, plan, c) : null;
    }
    case 'recipient': {
      const r = plan.recipients.find((x) => x.id === entry.destinationKey);
      return r ? recipientConflict(tx, plan, r) : null;
    }
    case 'setting': {
      const s = plan.settings.find((x) => x.key === entry.destinationKey);
      return s ? settingConflict(tx, plan, s) : null;
    }
    case 'template': {
      const t = plan.templates.find((x) => x.id === entry.destinationKey);
      return t ? templateConflict(tx, plan, t) : null;
    }
  }
}

async function destinationHashNow(tx: DestinationTx, entry: ConflictEntry): Promise<string> {
  switch (entry.kind) {
    case 'credential':
      return credentialDestinationHash((await tx.getCredential(entry.destinationKey))!);
    case 'recipient':
      return recipientDestinationHash((await tx.getRecipient(entry.destinationKey))!);
    case 'setting':
      return valueHash((await tx.getSetting(entry.destinationKey))?.value);
    case 'template':
      return templateDestinationHash((await tx.getTemplate(entry.destinationKey))!);
  }
}

async function acceptCredential(
  client: pg.PoolClient,
  plan: MigrationPlan,
  entry: ConflictEntry,
  actorStaffId: string,
  reason: string,
  requestId: string
) {
  const planned = credentialRowFromPlan(
    plan.credentials.find((c) => c.id === entry.destinationKey)!
  );
  const current = await loadCredential(client, entry.destinationKey, 'update');
  if (!current) throw new MigrationError('resolution_plan_stale', 'Credential disappeared.');
  if (entry.acceptEffect?.startsWith('lifecycle:')) {
    const action = entry.acceptEffect.slice('lifecycle:'.length) as LifecycleAction;
    if (action === 'restore' && restoreTarget(current) !== planned.status) {
      throw new MigrationError(
        'resolution_not_allowed',
        'Restoring would not reproduce the V1 status; keep_destination is the only safe decision.'
      );
    }
    await transitionInTransaction(client, entry.destinationKey, action, {
      actorStaffId,
      reason,
      expectedVersion: current.rowVersion,
      requestId,
      source: 'legacy_conflict_resolution',
      ...(action === 'delete' && planned.deletedAt ? { deletedAt: planned.deletedAt } : {})
    });
    return;
  }
  const changes: CorrectionChanges = {};
  if (entry.fields.includes('recipientSnapshot')) {
    const name = planned.recipientSnapshot.awardeeName;
    const email = planned.recipientSnapshot.awardeeEmail;
    if (typeof name === 'string') changes.recipientName = name;
    if (typeof email === 'string' && email.trim()) changes.recipientEmail = email;
  }
  if (entry.fields.includes('issueDate')) changes.issueDate = planned.issueDate;
  try {
    await correctInTransaction(client, entry.destinationKey, changes, {
      actorStaffId,
      reason,
      expectedVersion: current.rowVersion,
      requestId,
      source: 'legacy_conflict_resolution',
      ...(entry.fields.includes('expiration') || entry.fields.includes('neverExpires')
        ? { expirationOverride: planned.expiration }
        : {})
    });
  } catch (error) {
    const reasonCode = (error as AppError)?.details as { reason?: string } | undefined;
    if (!(error instanceof AppError && reasonCode?.reason === 'no_changes')) throw error;
  }
}

/**
 * Applies a validated resolution plan atomically. Synthetic plans only in
 * Phase 5; real-data resolution waits for an authorized snapshot and owner
 * approval.
 */
export async function applyResolutionPlan(options: {
  plan: MigrationPlan;
  resolution: unknown;
  destination: PgStorageDestination;
  actorStaffId: string;
  requestId: string;
}): Promise<{
  resolutionPlanHash: string;
  applied: ResolutionOutcome[];
  summary: { accepted: number; retained: number; unresolved: number };
  unresolved: ConflictSummary[];
}> {
  const { plan, destination, actorStaffId, requestId } = options;
  if (plan.sourceLabel !== 'synthetic' || !plan.syntheticNamespace) {
    throw new MigrationError(
      'resolution_requires_synthetic',
      'Conflict resolution is limited to synthetic namespaces in Phase 5.'
    );
  }
  const resolution = validateResolutionPlan(plan, options.resolution);
  const resolutionPlanHash = hashCanonical(resolution);

  return destination.resolutionTransaction(async (client, tx) => {
    const staff = await client.query<{ status: string }>(
      'select status from public.staff_profiles where id = $1',
      [actorStaffId]
    );
    if (staff.rows[0]?.status !== 'active') {
      throw new MigrationError(
        'resolution_actor_not_active',
        'The resolving staff member must be active.'
      );
    }
    const current = await collectConflicts(tx, plan);
    const reviewHash = hashCanonical({ planHash: plan.planHash, conflicts: current });
    if (reviewHash !== resolution.reviewHash) {
      throw new MigrationError(
        'resolution_plan_stale',
        'The destination or source changed since the review; generate a new review.'
      );
    }
    const byId = new Map(current.map((c) => [c.conflictId, c]));
    const applied: ResolutionOutcome[] = [];
    for (const decision of resolution.decisions) {
      const entry = byId.get(decision.conflictId);
      if (!entry)
        throw new MigrationError(
          'resolution_plan_stale',
          'A decision references an unknown conflict.'
        );
      await lockEntity(client, entry);
      const locked = await recompute(tx, plan, entry);
      if (!locked || locked.conflictId !== entry.conflictId) {
        throw new MigrationError('resolution_plan_stale', 'A conflict changed while resolving.');
      }
      if (!entry.allowedDecisions.includes(decision.decision)) {
        throw new MigrationError(
          'resolution_not_allowed',
          `${decision.decision} is not allowed for ${entry.code}.`
        );
      }
      const reason = decision.reason.trim();
      let appliedValue: JsonRecord | null = null;
      if (decision.decision === 'accept_source') {
        appliedValue = entry.source;
        if (entry.kind === 'credential') {
          await acceptCredential(client, plan, entry, actorStaffId, reason, requestId);
        } else if (entry.kind === 'recipient') {
          const r = plan.recipients.find((x) => x.id === entry.destinationKey)!;
          await client.query(
            `update public.recipients set display_name = $2, email_original = $3, email_normalized = $4 where id = $1`,
            [r.id, r.displayName, r.emailOriginal, r.emailNormalized]
          );
          await writeAudit(client, {
            actorStaffId,
            action: 'recipient.update',
            entityType: 'recipient',
            entityId: r.id,
            metadata: {
              requestId,
              changedFields: entry.fields,
              source: 'legacy_conflict_resolution',
              syntheticRun: plan.syntheticNamespace
            }
          });
        } else if (entry.kind === 'setting') {
          const s = plan.settings.find((x) => x.key === entry.destinationKey)!;
          await tx.upsertSetting(s.key, s.value);
        } else {
          const t = plan.templates.find((x) => x.id === entry.destinationKey)!;
          await tx.updateTemplate(desiredTemplate(t));
        }
      }
      const destinationHashAfter = await destinationHashNow(tx, entry);
      await client.query(
        `insert into public.legacy_conflict_resolutions
           (conflict_id, resolution_plan_hash, manifest_hash, plan_hash, record_kind, source_key, destination_table,
            destination_key, conflict_code, decision, source_hash, destination_hash_before, destination_hash_after,
            previous_value, applied_value, actor_staff_id, reason, synthetic_namespace)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb, $16, $17, $18)`,
        [
          entry.conflictId,
          resolutionPlanHash,
          plan.manifestHash,
          plan.planHash,
          entry.kind,
          `${entry.kind}:${entry.conflictId.slice(0, 32)}`,
          entry.destinationTable,
          entry.destinationKey,
          entry.code,
          decision.decision,
          entry.sourceHash,
          entry.destinationHash,
          destinationHashAfter,
          JSON.stringify(entry.destination),
          appliedValue ? JSON.stringify(appliedValue) : null,
          actorStaffId,
          reason,
          plan.syntheticNamespace
        ]
      );
      if (entry.kind === 'credential') {
        await appendCredentialEvent(client, {
          credentialId: entry.destinationKey,
          type: 'legacy_conflict_resolved',
          actorStaffId,
          source: 'legacy_conflict_resolution',
          reason,
          requestId,
          metadata: {
            conflictId: entry.conflictId,
            decision: decision.decision,
            fields: entry.fields
          }
        });
      }
      await writeAudit(client, {
        actorStaffId,
        action: 'legacy_conflict.resolve',
        entityType: 'legacy_conflict',
        entityId: entry.conflictId,
        metadata: {
          requestId,
          recordKind: entry.kind,
          decision: decision.decision,
          conflictCode: entry.code.slice(0, 120),
          // Audit metadata keys containing "name" are dropped by safeAuditMetadata.
          syntheticRun: plan.syntheticNamespace
        }
      });
      applied.push({
        conflictId: entry.conflictId,
        kind: entry.kind,
        decision: decision.decision,
        code: entry.code,
        destinationKey: entry.kind === 'recipient' ? 'recipient' : entry.destinationKey
      });
    }
    const decided = new Set(resolution.decisions.map((d) => d.conflictId));
    const unresolved = current.filter((c) => !decided.has(c.conflictId)).map(summaryOf);
    return {
      resolutionPlanHash,
      applied,
      summary: {
        accepted: applied.filter((a) => a.decision === 'accept_source').length,
        retained: applied.filter((a) => a.decision === 'keep_destination').length,
        unresolved: unresolved.length
      },
      unresolved
    };
  });
}
