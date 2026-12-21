import { slugify } from '../migration/v1-port.js';
import type { Q } from './db.js';

/** `${slugify(prefix || 'CCE').toUpperCase()}-YYYYMMDD-` exactly as V1 `buildCredentialId`. */
export function credentialStem(prefix: string, issueDate: string): string {
  return `${slugify(prefix || 'CCE').toUpperCase()}-${issueDate.replace(/-/g, '')}-`;
}

export function formatCredentialId(stem: string, sequence: number): string {
  return `${stem}${String(sequence).padStart(4, '0')}`;
}

/**
 * Allocates the next V1-format credential identifier for a stem.
 *
 * Concurrency: the stem's counter row is locked `for update` for the rest of
 * the caller's transaction, so concurrent issuers (any process or instance)
 * serialize in the database. The next sequence is one past the highest of the
 * counter, every existing credential id (active and deleted, including
 * migrated V1 ids) and every reserved id with that stem; deleted and reserved
 * identifiers are therefore never reused. The credentials primary key remains
 * the authoritative uniqueness guarantee.
 */
export async function allocateCredentialId(q: Q, stem: string): Promise<string> {
  await q.query(
    `insert into public.credential_identifier_counters (stem, last_sequence) values ($1, 0)
     on conflict (stem) do nothing`,
    [stem]
  );
  const counter = await q.query<{ last_sequence: number }>(
    'select last_sequence from public.credential_identifier_counters where stem = $1 for update',
    [stem]
  );
  const existing = await q.query<{ max_sequence: string | null }>(
    `select greatest(
        (select max(substring(id from char_length($1) + 1)::bigint)
           from public.credentials
          where id like $1 || '%' and substring(id from char_length($1) + 1) ~ '^[0-9]{1,9}$'),
        (select max(substring(credential_id from char_length($1) + 1)::bigint)
           from public.credential_identifier_reservations
          where credential_id like $1 || '%' and substring(credential_id from char_length($1) + 1) ~ '^[0-9]{1,9}$')
      )::text as max_sequence`,
    [stem]
  );
  const next =
    Math.max(Number(counter.rows[0]!.last_sequence), Number(existing.rows[0]?.max_sequence ?? 0)) +
    1;
  await q.query(
    'update public.credential_identifier_counters set last_sequence = $2 where stem = $1',
    [stem, next]
  );
  return formatCredentialId(stem, next);
}

/** V1 `buildBadgeSlug`: `${slugify(name-title) || slugify(id) || 'badge'}-${slugify(id)}`. */
export function buildCredentialSlug(awardeeName: string, badgeTitle: string, id: string): string {
  const base = slugify(`${awardeeName}-${badgeTitle}`) || slugify(id) || 'badge';
  return `${base}-${slugify(id).toLowerCase()}`;
}
