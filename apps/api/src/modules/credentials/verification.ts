import { buildVerificationHash } from '../migration/v1-port.js';
import type { Q } from './db.js';
import { baseRecord, effectiveRecord } from './records.js';
import { CREDENTIAL_SELECT, mapCredential, type CredentialEntity } from './repository.js';
import type { CredentialStatus, CredentialValidity } from './validity.js';
import { toInternalView, type InternalCredentialView } from './views.js';

export type VerificationLookup =
  { by: 'id'; value: string } | { by: 'slug'; value: string } | { by: 'hash'; value: string };

/**
 * valid | expired | revoked | deleted | invalid (credential marked invalid) |
 * inconsistent (stored data fails integrity checks, unresolved expiration, or
 * an ambiguous lookup) | missing (no credential matches) | superseded (the
 * presented digest matches a historical representation of a credential that
 * is otherwise currently valid; the presented representation is not current).
 * `valid` is only ever returned for the current representation.
 * Malformed lookups are request errors (HTTP 400), not outcomes.
 */
export type VerificationOutcome = CredentialValidity | 'missing' | 'superseded';

export type DigestMatch = 'current' | 'original' | 'superseded_revision' | null;

/** Present only for digest lookups. */
export type DigestResult = {
  matched: boolean;
  representation: DigestMatch;
  /** True only when the digest matches the credential's current effective record. */
  isCurrentRepresentation: boolean;
  /** 0 = as originally issued; n = the state produced by revision n. */
  matchedRevision: number | null;
  currentRevision: number | null;
};

export type InternalVerification = {
  outcome: VerificationOutcome;
  lookup: VerificationLookup['by'];
  digestMatch: DigestMatch;
  digest: DigestResult | null;
  /** Stored lifecycle status of the credential now (null when missing). */
  currentStatus: CredentialStatus | null;
  /** Effective validity of the credential now, independent of the presented digest. */
  currentValidity: CredentialValidity | null;
  checks: Array<{ name: string; pass: boolean }>;
  credential: InternalCredentialView | null;
  evaluatedAt: string;
};

export const ID_LOOKUP = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const SLUG_LOOKUP = /^[a-z0-9][a-z0-9-]{0,300}$/;
export const HASH_LOOKUP = /^[a-f0-9]{64}$/;

async function findByHash(q: Q, hash: string) {
  const r = await q.query<{ id: string; match: DigestMatch; revision: number }>(
    `select id, 'current' as match, current_revision as revision from public.credentials
      where current_verification_hash = $1
     union
     select id, 'original', 0 from public.credentials where verification_hash = $1
     union
     select credential_id, 'superseded_revision', revision_number from public.credential_revisions
      where effective_state ->> 'verificationHash' = $1
     limit 20`,
    [hash]
  );
  return r.rows;
}

const MATCH_ORDER: DigestMatch[] = ['current', 'original', 'superseded_revision'];

function noDigest(matched = false): DigestResult {
  return {
    matched,
    representation: null,
    isCurrentRepresentation: false,
    matchedRevision: null,
    currentRevision: null
  };
}

function integrityChecks(c: CredentialEntity) {
  const checks: Array<{ name: string; pass: boolean }> = [];
  const record = effectiveRecord(c);
  checks.push({ name: 'public_path_matches_slug', pass: c.publicPath === `/badges/${c.slug}/` });
  checks.push({
    name: 'record_identity_matches',
    pass: record.id === c.id && record.slug === c.slug
  });
  if (!c.legacyRecord) {
    checks.push({
      name: 'original_digest_matches_issue_record',
      pass: buildVerificationHash(baseRecord(c)) === c.originalVerificationHash
    });
  }
  if (c.currentRevision > 0 || !c.legacyRecord) {
    checks.push({
      name: 'current_digest_matches_effective_record',
      pass: buildVerificationHash(record) === c.currentVerificationHash
    });
  }
  return checks;
}

/**
 * Verifies a credential by id, slug, or integrity digest. Read-only. The
 * digest is a SHA-256 integrity value over selected fields; it proves the
 * record was not altered relative to the stored digest, not who issued it.
 */
export async function verifyCredential(
  q: Q,
  lookup: VerificationLookup
): Promise<InternalVerification> {
  let id: string | null = null;
  let digestMatch: DigestMatch = null;
  let matchedRevision: number | null = null;
  const isHash = lookup.by === 'hash';
  if (lookup.by === 'hash') {
    const matches = await findByHash(q, lookup.value);
    const ids = [...new Set(matches.map((m) => m.id))];
    if (ids.length > 1) {
      const now = await q.query<{ at: string }>(
        `select to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at`
      );
      return {
        outcome: 'inconsistent',
        lookup: lookup.by,
        digestMatch: null,
        digest: noDigest(true),
        currentStatus: null,
        currentValidity: null,
        checks: [{ name: 'digest_unique', pass: false }],
        credential: null,
        evaluatedAt: now.rows[0]!.at
      };
    }
    id = ids[0] ?? null;
    digestMatch = MATCH_ORDER.find((m) => matches.some((x) => x.match === m)) ?? null;
    const best = matches
      .filter((x) => x.match === digestMatch)
      .sort((a, b) => Number(b.revision) - Number(a.revision))[0];
    matchedRevision = best ? Number(best.revision) : null;
  }
  const r = await q.query(
    `select ${CREDENTIAL_SELECT} from public.credentials c
      where ${lookup.by === 'slug' ? 'c.slug = $1' : 'c.id = $1'}`,
    [lookup.by === 'hash' ? (id ?? '') : lookup.value]
  );
  if (!r.rows[0]) {
    const now = await q.query<{ at: string }>(
      `select to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at`
    );
    return {
      outcome: 'missing',
      lookup: lookup.by,
      digestMatch: null,
      digest: isHash ? noDigest() : null,
      currentStatus: null,
      currentValidity: null,
      checks: [],
      credential: null,
      evaluatedAt: now.rows[0]!.at
    };
  }
  const c = mapCredential(r.rows[0]);
  const checks = integrityChecks(c);
  let outcome: VerificationOutcome = c.validity;
  // Lifecycle outcomes take precedence; integrity failures surface on otherwise-valid records.
  if ((outcome === 'valid' || outcome === 'expired') && checks.some((check) => !check.pass)) {
    outcome = 'inconsistent';
  }
  const isCurrentRepresentation = digestMatch === 'current';
  // A historical representation never verifies as currently valid.
  if (isHash && !isCurrentRepresentation && outcome === 'valid') outcome = 'superseded';
  return {
    outcome,
    lookup: lookup.by,
    digestMatch,
    digest: isHash
      ? {
          matched: digestMatch !== null,
          representation: digestMatch,
          isCurrentRepresentation,
          matchedRevision,
          currentRevision: c.currentRevision
        }
      : null,
    currentStatus: c.status as CredentialStatus,
    currentValidity: c.validity,
    checks,
    credential: toInternalView(c),
    evaluatedAt: c.evaluatedAt
  };
}

/**
 * Public-safe projection for the Phase 12 public verification page. Not
 * served by any route in Phase 5. Deleted credentials are indistinguishable
 * from missing ones; no email, staff, evidence, revision, or internal fields.
 */
export function toPublicVerification(result: InternalVerification) {
  if (result.outcome === 'missing' || result.outcome === 'deleted' || !result.credential) {
    return { outcome: 'missing' as const, evaluatedAt: result.evaluatedAt };
  }
  const c = result.credential;
  return {
    outcome: result.outcome,
    evaluatedAt: result.evaluatedAt,
    credential: {
      id: c.id,
      recipientName: c.recipient.name,
      badgeTitle: c.template.title,
      issuerName: c.issuer.name,
      issueDate: c.issueDate,
      expiration: {
        kind: c.expiration.kind === 'unresolved' ? ('unknown' as const) : c.expiration.kind,
        expiresOn: c.expiration.expiresOn,
        expiresAt: c.expiration.expiresAt
      },
      publicPath: c.publicPath
    },
    currentValidity: result.currentValidity,
    integrity: {
      algorithm: 'sha256' as const,
      digestMatch: result.digestMatch,
      isCurrentRepresentation: result.digest ? result.digest.isCurrentRepresentation : null,
      note: 'Integrity digest only; this is not a cryptographic digital signature.'
    }
  };
}
