import { afterEach, describe, expect, it } from 'vitest';
import {
  applyMigrationPlan,
  blockedCredentialId,
  credentialRowFromPlan,
  type ApplyOptions
} from '../src/modules/migration/apply.js';
import {
  credentialDestinationHash,
  credentialSourceHash
} from '../src/modules/migration/conflict-hashes.js';
import {
  assessCutoverReadiness,
  buildResolutionTemplate,
  lifecycleActionFor,
  RESOLUTION_FORMAT,
  reviewConflicts,
  summarizeReview,
  validateResolutionPlan
} from '../src/modules/migration/conflicts.js';
import { MemoryDestination } from '../src/modules/migration/destination.js';
import { reconcile } from '../src/modules/migration/verify.js';
import {
  cleanupTempDirs,
  editBadges,
  prepareFixture,
  type PreparedFixture
} from './migration-helpers.js';

afterEach(cleanupTempDirs);

const options = (prepared: PreparedFixture, destination: MemoryDestination): ApplyOptions => ({
  plan: prepared.plan,
  archives: prepared.archives,
  assetBytes: prepared.assetBytes,
  destination,
  mode: 'apply',
  allowBlockedRecords: true,
  batchSize: 8
});

const verify = (prepared: PreparedFixture, destination: MemoryDestination) =>
  reconcile({ plan: prepared.plan, archives: prepared.archives, destination, mode: 'verify' });

async function imported(namespace = 'ZZCONF') {
  const prepared = await prepareFixture(namespace);
  const destination = new MemoryDestination();
  await applyMigrationPlan(options(prepared, destination));
  return { prepared, destination };
}

describe('identifier reservations for blocked V1 records', () => {
  it('reserves every well-formed blocked id that did not import, idempotently', async () => {
    const { prepared, destination } = await imported();
    const expected = new Set(
      prepared.snapshot.expected.blockedSourceKeys
        .map(blockedCredentialId)
        .filter((id): id is string => id !== null && !destination.credentials.has(id))
    );
    expect(expected.size).toBeGreaterThan(0);
    expect(new Set(destination.reservations.keys())).toEqual(expected);
    for (const id of destination.reservations.keys()) {
      expect(destination.credentials.has(id)).toBe(false);
    }
    const before = destination.fingerprint();
    await applyMigrationPlan(options(prepared, destination));
    expect(destination.fingerprint()).toBe(before);
    const report = await verify(prepared, destination);
    const blockedWithIds = prepared.snapshot.expected.blockedSourceKeys.filter(
      (key) => blockedCredentialId(key) !== null
    );
    expect(blockedWithIds.length).toBeGreaterThan(expected.size); // two blocked records share one id
    expect(report.categories.identifier_reservations).toMatchObject({
      planned: blockedWithIds.length,
      verified: blockedWithIds.length
    });
    expect(report.discrepancies).toEqual([]);
  });

  it('flags a missing reservation in verification', async () => {
    const { prepared, destination } = await imported();
    const [first] = [...destination.reservations.keys()];
    destination.reservations.delete(first!);
    const report = await verify(prepared, destination);
    expect(report.status).toBe('FAILED');
    expect(JSON.stringify(report.discrepancies)).toContain('identifier_reservations');
  });

  it('ignores malformed ids', () => {
    expect(blockedCredentialId('badges:21')).toBeNull();
    expect(blockedCredentialId('badges:3:../../etc')).toBeNull();
    expect(blockedCredentialId('deleted:2:CCE-20250101-0001')).toBe('CCE-20250101-0001');
  });
});

describe('conflict review', () => {
  it('reports nothing after a clean import', async () => {
    const { prepared, destination } = await imported();
    const review = await reviewConflicts(prepared.plan, destination);
    expect(review.conflicts).toEqual([]);
    expect(review.planHash).toBe(prepared.plan.planHash);
  });

  it('surfaces a V2 revocation of a migrated credential with keep_destination only', async () => {
    const { prepared, destination } = await imported();
    const id = prepared.snapshot.expected.importableActive[0]!;
    destination.touchCredential(id, { status: 'revoked' });
    const review = await reviewConflicts(prepared.plan, destination);
    expect(review.conflicts).toHaveLength(1);
    const [conflict] = review.conflicts;
    expect(conflict).toMatchObject({
      kind: 'credential',
      destinationKey: id,
      fields: ['status'],
      allowedDecisions: ['keep_destination'],
      acceptEffect: null
    });
    const report = await verify(prepared, destination);
    expect(report.status).toBe('FAILED');
    // Review files are private; the summary carries no field values.
    const summary = JSON.stringify(summarizeReview(review));
    expect(summary).not.toMatch(/@|awardee/i);
    // Deterministic: a second review yields the same hash and ids.
    const again = await reviewConflicts(prepared.plan, destination);
    expect(again.reviewHash).toBe(review.reviewHash);
    expect(again.conflicts[0]!.conflictId).toBe(conflict!.conflictId);
  });

  it('allows accept_source for correctable-only differences via a correction revision', async () => {
    const { prepared, destination } = await imported();
    const id = prepared.snapshot.expected.importableActive[0]!;
    const existing = destination.credentials.get(id)!;
    destination.touchCredential(id, {
      recipientSnapshot: { ...existing.recipientSnapshot, awardeeName: 'Changed In V2' }
    });
    const [conflict] = (await reviewConflicts(prepared.plan, destination)).conflicts;
    expect(conflict).toMatchObject({
      fields: ['recipientSnapshot'],
      allowedDecisions: ['accept_source', 'keep_destination'],
      acceptEffect: 'correction_revision'
    });
  });

  it('accepts a V1 status change only when the raw V1 record differs in status alone', async () => {
    const { prepared, destination } = await imported();
    const id = prepared.snapshot.expected.importableActive[0]!;
    const revokedInV1 = await prepareFixture('ZZCONF', (files) =>
      editBadges(files, (badges) =>
        badges.map((b) =>
          (b as { id?: string }).id === id ? { ...(b as object), status: 'revoked' } : b
        )
      )
    );
    const [lifecycle] = (await reviewConflicts(revokedInV1.plan, destination)).conflicts;
    expect(lifecycle).toMatchObject({
      destinationKey: id,
      fields: ['legacyRecord', 'status', 'legacyRecord.status'],
      allowedDecisions: ['accept_source', 'keep_destination'],
      acceptEffect: 'lifecycle:revoke',
      source: { status: 'revoked', legacyRecord: { status: 'revoked' } },
      destination: { status: 'valid', legacyRecord: { status: 'valid' } }
    });

    const revokedWithOtherEdits = await prepareFixture('ZZCONF', (files) =>
      editBadges(files, (badges) =>
        badges.map((b) =>
          (b as { id?: string }).id === id
            ? { ...(b as object), status: 'revoked', evidenceText: 'Edited in V1' }
            : b
        )
      )
    );
    const [mixed] = (await reviewConflicts(revokedWithOtherEdits.plan, destination)).conflicts;
    expect(mixed!.fields).toEqual(
      expect.arrayContaining(['legacyRecord.evidenceText', 'legacyRecord.status'])
    );
    expect(mixed).toMatchObject({ allowedDecisions: ['keep_destination'], acceptEffect: null });
  });

  it('maps lifecycle-only differences to engine transitions and never un-revokes', () => {
    expect(lifecycleActionFor({ status: 'valid' }, { status: 'identifier_reserved' })).toBe(
      'delete'
    );
    expect(lifecycleActionFor({ status: 'identifier_reserved' }, { status: 'valid' })).toBe(
      'restore'
    );
    expect(lifecycleActionFor({ status: 'valid' }, { status: 'revoked' })).toBe('revoke');
    expect(lifecycleActionFor({ status: 'revoked' }, { status: 'valid' })).toBeNull();
  });
});

describe('resolution awareness', () => {
  it('treats a resolved conflict as reconciled only while both hashes still match', async () => {
    const { prepared, destination } = await imported();
    const id = prepared.snapshot.expected.importableActive[0]!;
    destination.touchCredential(id, { status: 'revoked' });
    const planned = credentialRowFromPlan(prepared.plan.credentials.find((c) => c.id === id)!);
    destination.addConflictResolution('credential', id, {
      decision: 'keep_destination',
      sourceHash: credentialSourceHash(planned),
      destinationHashAfter: credentialDestinationHash(destination.credentials.get(id)!)
    });
    expect((await reviewConflicts(prepared.plan, destination)).conflicts).toEqual([]);
    const report = await verify(prepared, destination);
    expect(report.discrepancies).toEqual([]);
    expect(report.resolvedConflicts).toBe(1);
    const before = destination.fingerprint();
    const rerun = await applyMigrationPlan(options(prepared, destination));
    expect(destination.fingerprint()).toBe(before);
    expect(rerun.outcomes.credential!.blocked).toBe(0);

    // Any later V2 change bumps row_version and invalidates the resolution.
    destination.touchCredential(id, {});
    expect((await reviewConflicts(prepared.plan, destination)).conflicts).toHaveLength(1);
    expect((await verify(prepared, destination)).status).toBe('FAILED');
  });

  it('accepts an artifact superseded by a correction when the original is preserved', async () => {
    const { prepared, destination } = await imported();
    const id = prepared.snapshot.expected.importableActive[0]!;
    const key = `${id}|details_json`;
    const original = destination.artifacts.get(key)!;
    destination.preservedArtifacts.set(`${id}|details_json|0`, structuredClone(original));
    destination.artifacts.set(key, {
      ...original,
      content: { ...original.content, awardeeName: 'Corrected' },
      contentHash: 'f'.repeat(64),
      credentialRevision: 1
    });
    let report = await verify(prepared, destination);
    expect(report.discrepancies).toEqual([]);
    expect(report.supersededArtifacts).toBe(1);

    // Without the preserved original it is a conflict.
    destination.preservedArtifacts.clear();
    report = await verify(prepared, destination);
    expect(report.status).toBe('FAILED');
  });
});

describe('resolution plan validation', () => {
  it('rejects stale, duplicated, or unexplained decisions', async () => {
    const prepared = await prepareFixture('ZZCONF');
    const base = {
      format: RESOLUTION_FORMAT,
      manifestHash: prepared.plan.manifestHash,
      planHash: prepared.plan.planHash,
      reviewHash: 'a'.repeat(64),
      decisions: [
        {
          conflictId: 'b'.repeat(64),
          decision: 'keep_destination',
          confirmed: true,
          reason: 'V2 is correct.'
        }
      ]
    };
    expect(validateResolutionPlan(prepared.plan, base).decisions).toHaveLength(1);
    const cases: Array<[unknown, string]> = [
      [{ ...base, planHash: 'c'.repeat(64) }, 'resolution_plan_stale'],
      [{ ...base, manifestHash: 'c'.repeat(64) }, 'resolution_plan_stale'],
      [{ ...base, format: 'other' }, 'resolution_plan_invalid'],
      [{ ...base, decisions: [] }, 'resolution_plan_invalid'],
      [{ ...base, decisions: [base.decisions[0], base.decisions[0]] }, 'resolution_plan_invalid'],
      [{ ...base, decisions: [{ ...base.decisions[0], reason: '' }] }, 'resolution_plan_invalid'],
      [
        { ...base, decisions: [{ ...base.decisions[0], decision: 'overwrite' }] },
        'resolution_plan_invalid'
      ],
      // The default is never an approval: a decision must be explicit and confirmed.
      [
        { ...base, decisions: [{ ...base.decisions[0], decision: null }] },
        'resolution_decision_missing'
      ],
      [
        { ...base, decisions: [{ ...base.decisions[0], confirmed: false }] },
        'resolution_decision_unconfirmed'
      ],
      [
        { ...base, decisions: [{ ...base.decisions[0], confirmed: 'true' }] },
        'resolution_decision_unconfirmed'
      ],
      [
        {
          ...base,
          decisions: [
            {
              conflictId: base.decisions[0]!.conflictId,
              decision: 'keep_destination',
              reason: 'V2 is correct.'
            }
          ]
        },
        'resolution_decision_unconfirmed'
      ],
      [{ ...base, format: 'legacy-conflict-resolution/1' }, 'resolution_plan_invalid']
    ];
    for (const [plan, code] of cases) {
      expect(() => validateResolutionPlan(prepared.plan, plan)).toThrow(
        expect.objectContaining({ code })
      );
    }
  });
});

describe('resolution template and cutover readiness', () => {
  it('generates an undecided, unconfirmed template that cannot be applied unedited', async () => {
    const { prepared, destination } = await imported();
    const id = prepared.snapshot.expected.importableActive[0]!;
    destination.touchCredential(id, { status: 'revoked' });
    const review = await reviewConflicts(prepared.plan, destination);
    expect(review.conflicts).toHaveLength(1);
    const template = buildResolutionTemplate(review);
    expect(template.decisions).toEqual([
      expect.objectContaining({
        conflictId: review.conflicts[0]!.conflictId,
        decision: null,
        confirmed: false,
        reason: '',
        allowedDecisions: ['keep_destination']
      })
    ]);
    expect(() => validateResolutionPlan(prepared.plan, template)).toThrow(
      expect.objectContaining({ code: 'resolution_decision_missing' })
    );
    const decidedButUnconfirmed = {
      ...template,
      decisions: template.decisions.map((d) => ({
        ...d,
        decision: 'keep_destination',
        reason: 'Reviewed'
      }))
    };
    expect(() => validateResolutionPlan(prepared.plan, decidedButUnconfirmed)).toThrow(
      expect.objectContaining({ code: 'resolution_decision_unconfirmed' })
    );
  });

  it('blocks cutover while any conflict is unresolved and reports it by kind', async () => {
    const { prepared, destination } = await imported();
    expect(assessCutoverReadiness(await reviewConflicts(prepared.plan, destination))).toMatchObject(
      { ready: true, blockingConflicts: 0 }
    );
    const id = prepared.snapshot.expected.importableActive[0]!;
    destination.touchCredential(id, { status: 'revoked' });
    const readiness = assessCutoverReadiness(await reviewConflicts(prepared.plan, destination));
    expect(readiness).toMatchObject({
      ready: false,
      blockingConflicts: 1,
      byKind: { credential: 1, recipient: 0, setting: 0, template: 0 }
    });
    expect(readiness.unresolved[0]).toMatchObject({ kind: 'credential', destinationKey: id });
    expect(JSON.stringify(readiness)).not.toMatch(/@|awardee/i);
  });
});
