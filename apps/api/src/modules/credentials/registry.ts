import { invalid, type Q } from './db.js';
import { normalizeEmail } from './recipients.js';
import { CREDENTIAL_SELECT, mapCredential } from './repository.js';
import type { CredentialValidity } from './validity.js';
import { toRegistryItem } from './views.js';

export const REGISTRY_SORTS = [
  'issued_desc',
  'issued_asc',
  'id_asc',
  'id_desc',
  'name_asc',
  'expires_asc'
] as const;
export type RegistrySort = (typeof REGISTRY_SORTS)[number];

export type RegistryQuery = {
  q?: string;
  email?: string;
  templateId?: string;
  recipientId?: string;
  status?: Array<'valid' | 'revoked' | 'invalid' | 'identifier_reserved'>;
  validity?: CredentialValidity[];
  origin?: 'legacy_v1' | 'v2';
  issuedFrom?: string;
  issuedTo?: string;
  includeDeleted?: boolean;
  sort: RegistrySort;
  limit: number;
  cursor?: string;
  includeTotal?: boolean;
};

export const REGISTRY_MAX_LIMIT = 100;
export const REGISTRY_TOTAL_CAP = 10_000;
const TOTAL_CAP = REGISTRY_TOTAL_CAP;

/**
 * Sort key expression and direction. Every order ends with the primary key, so
 * ordering is total and keyset pagination is stable under concurrent inserts.
 */
const SORTS: Record<RegistrySort, { key: string; dir: 'asc' | 'desc'; type: string }> = {
  issued_desc: { key: 'c.effective_issue_date', dir: 'desc', type: 'date' },
  issued_asc: { key: 'c.effective_issue_date', dir: 'asc', type: 'date' },
  id_asc: { key: 'c.id', dir: 'asc', type: 'text' },
  id_desc: { key: 'c.id', dir: 'desc', type: 'text' },
  name_asc: { key: 'lower(c.effective_recipient_name)', dir: 'asc', type: 'text' },
  expires_asc: {
    key: "coalesce(c.expires_at, 'infinity'::timestamptz)",
    dir: 'asc',
    type: 'timestamptz'
  }
};

type Cursor = { s: RegistrySort; k: string; id: string };

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string, sort: RegistrySort): Cursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
    if (parsed.s !== sort || typeof parsed.k !== 'string' || typeof parsed.id !== 'string') throw 0;
    return parsed;
  } catch {
    throw invalid('cursor_invalid', 'The pagination cursor is invalid for this query.');
  }
}

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (m) => `\\${m}`);

export function buildRegistryWhere(query: RegistryQuery, values: unknown[]): string[] {
  const where: string[] = [];
  const push = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };
  if (!query.includeDeleted && !query.status?.includes('identifier_reserved')) {
    where.push('c.deleted_at is null');
  }
  if (query.q) {
    const term = query.q.trim();
    const idPrefix = push(`${escapeLike(term.toUpperCase())}%`);
    const slugPrefix = push(`${escapeLike(term.toLowerCase())}%`);
    const name = push(`%${escapeLike(term.toLowerCase())}%`);
    where.push(
      `(c.id like ${idPrefix} or c.slug like ${slugPrefix} or lower(c.effective_recipient_name) like ${name})`
    );
  }
  if (query.email) {
    where.push(`lower(c.effective_recipient_email) = ${push(normalizeEmail(query.email))}`);
  }
  if (query.templateId) where.push(`c.template_id = ${push(query.templateId)}`);
  if (query.recipientId) where.push(`c.recipient_id = ${push(query.recipientId)}::uuid`);
  if (query.status?.length) where.push(`c.status = any(${push(query.status)}::text[])`);
  if (query.validity?.length) {
    where.push(
      `public.credential_effective_validity(c.status, c.deleted_at, c.expiration_kind, c.expires_at, now()) = any(${push(query.validity)}::text[])`
    );
  }
  if (query.origin === 'legacy_v1') where.push('c.legacy_record is not null');
  if (query.origin === 'v2') where.push('c.legacy_record is null');
  if (query.issuedFrom) where.push(`c.effective_issue_date >= ${push(query.issuedFrom)}::date`);
  if (query.issuedTo) where.push(`c.effective_issue_date <= ${push(query.issuedTo)}::date`);
  return where;
}

/** Page SQL for a registry query (exported for query-plan inspection). */
export function buildRegistryPageSql(query: RegistryQuery) {
  const sort = SORTS[query.sort];
  const values: unknown[] = [];
  const where = buildRegistryWhere(query, values);
  const filterWhere = [...where];
  const filterValues = [...values];
  if (query.cursor) {
    const cursor = decodeCursor(query.cursor, query.sort);
    values.push(cursor.k, cursor.id);
    const op = sort.dir === 'asc' ? '>' : '<';
    where.push(
      `(${sort.key}, c.id) ${op} ($${values.length - 1}::${sort.type}, $${values.length})`
    );
  }
  values.push(query.limit + 1);
  return {
    sql: `select ${CREDENTIAL_SELECT}, (${sort.key})::text as sort_key
       from public.credentials c
      ${where.length ? `where ${where.join(' and ')}` : ''}
      order by ${sort.key} ${sort.dir}, c.id ${sort.dir}
      limit $${values.length}`,
    values,
    filterWhere,
    filterValues
  };
}

/** Bounded count: totals above the cap are reported as `{ count: cap, capped: true }`. */
export function boundedTotal(n: number) {
  return { count: Math.min(n, TOTAL_CAP), capped: n > TOTAL_CAP };
}

/**
 * Server-side registry listing: bounded page size, deterministic total order,
 * keyset cursor (no OFFSET scans), indexed sort keys. Name search is a
 * bounded substring match (no trigram extension on this project).
 */
export async function listCredentials(q: Q, query: RegistryQuery) {
  if (query.limit < 1 || query.limit > REGISTRY_MAX_LIMIT) {
    throw invalid('limit_out_of_range', `limit must be 1-${REGISTRY_MAX_LIMIT}.`);
  }
  const { sql, values, filterWhere, filterValues } = buildRegistryPageSql(query);
  const r = await q.query(sql, values);
  const page = r.rows.slice(0, query.limit);
  const last = page[page.length - 1];
  let total: { count: number; capped: boolean } | null = null;
  if (query.includeTotal) {
    filterValues.push(TOTAL_CAP + 1);
    const t = await q.query<{ n: string }>(
      `select count(*)::text as n from (
         select 1 from public.credentials c
         ${filterWhere.length ? `where ${filterWhere.join(' and ')}` : ''}
         limit $${filterValues.length}) bounded`,
      filterValues
    );
    total = boundedTotal(Number(t.rows[0]!.n));
  }
  return {
    items: page.map((row) => toRegistryItem(mapCredential(row))),
    nextCursor:
      r.rows.length > query.limit && last
        ? encodeCursor({ s: query.sort, k: String(last.sort_key), id: String(last.id) })
        : null,
    total
  };
}
