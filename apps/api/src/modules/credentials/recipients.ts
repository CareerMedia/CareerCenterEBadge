import { writeAudit } from './audit.js';
import { advisoryXactLock, conflict, invalid, notFound, type Q } from './db.js';

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Display form: Unicode NFC, trimmed, internal whitespace runs collapsed. Case and diacritics kept. */
export function cleanDisplayName(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ');
}

/** Matching key for "same person" checks (Phase 4 recipient key semantics). */
export function nameKey(value: string): string {
  return cleanDisplayName(value).toLowerCase();
}

/** V1 `normalizeEmail` (trim + lowercase) with Unicode NFC. Matching is exact on this value. */
export function normalizeEmail(value: string): string {
  return value.normalize('NFC').trim().toLowerCase();
}

export function assertValidEmail(value: string) {
  const normalized = normalizeEmail(value);
  if (normalized.length > 320 || !EMAIL_SHAPE.test(normalized)) {
    throw invalid('recipient_email_invalid', 'Recipient email must be a valid email address.');
  }
  return normalized;
}

export type RecipientView = {
  id: string;
  displayName: string;
  email: string | null;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
};

type RecipientDbRow = {
  id: string;
  display_name: string;
  email_original: string | null;
  email_normalized: string | null;
  row_version: number;
  created_at: Date;
  updated_at: Date;
};

const RECIPIENT_COLUMNS =
  'id, display_name, email_original, email_normalized, row_version, created_at, updated_at';

function toView(row: RecipientDbRow): RecipientView {
  return {
    id: row.id,
    displayName: row.display_name,
    email: row.email_original,
    rowVersion: Number(row.row_version),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  };
}

export async function getRecipient(q: Q, id: string, forUpdate = false) {
  const r = await q.query<RecipientDbRow>(
    `select ${RECIPIENT_COLUMNS} from public.recipients where id = $1${forUpdate ? ' for update' : ''}`,
    [id]
  );
  return r.rows[0] ? toView(r.rows[0]) : null;
}

async function insertRecipient(
  q: Q,
  actorStaffId: string,
  displayName: string,
  email: string,
  requestId: string
) {
  const r = await q.query<RecipientDbRow>(
    `insert into public.recipients (display_name, email_original, email_normalized)
     values ($1, $2, $3) returning ${RECIPIENT_COLUMNS}`,
    [displayName, email.normalize('NFC').trim(), normalizeEmail(email)]
  );
  const row = toView(r.rows[0]!);
  await writeAudit(q, {
    actorStaffId,
    action: 'recipient.create',
    entityType: 'recipient',
    entityId: row.id,
    metadata: { requestId }
  });
  return row;
}

/** Explicit creation. Never merges with an existing recipient. */
export async function createRecipient(
  q: Q,
  actorStaffId: string,
  input: { displayName: string; email: string },
  requestId: string
) {
  const displayName = cleanDisplayName(input.displayName);
  if (!displayName) throw invalid('recipient_name_missing', 'Recipient name is required.');
  assertValidEmail(input.email);
  return insertRecipient(q, actorStaffId, displayName, input.email, requestId);
}

export type RecipientResolution =
  { mode: 'existing'; recipientId: string } | { mode: 'create_new' } | { mode: 'auto' };

/**
 * Resolves the recipient for an issuance. Never creates accounts and never
 * silently merges:
 * - `existing`: the named recipient; its email must match the issued email.
 * - `create_new`: always a new recipient record.
 * - `auto`: reuse the single recipient with the same normalized email and the
 *   same name key; create one when the email is unknown; otherwise reject as
 *   ambiguous and return the candidates so staff choose explicitly.
 *   Serialized per normalized email with a transaction advisory lock.
 */
export async function resolveRecipientForIssuance(
  q: Q,
  actorStaffId: string,
  resolution: RecipientResolution,
  recipientName: string,
  recipientEmail: string,
  requestId: string
): Promise<{ recipient: RecipientView; created: boolean }> {
  const email = assertValidEmail(recipientEmail);
  if (resolution.mode === 'existing') {
    const recipient = await getRecipient(q, resolution.recipientId, true);
    if (!recipient) throw notFound('Recipient not found.');
    if (recipient.email !== null && normalizeEmail(recipient.email) !== email) {
      throw conflict(
        'recipient_email_mismatch',
        'The selected recipient has a different email address.'
      );
    }
    return { recipient, created: false };
  }
  if (resolution.mode === 'create_new') {
    return {
      recipient: await insertRecipient(q, actorStaffId, recipientName, recipientEmail, requestId),
      created: true
    };
  }
  await advisoryXactLock(q, 'recipient-email', email);
  const r = await q.query<RecipientDbRow>(
    `select ${RECIPIENT_COLUMNS} from public.recipients where email_normalized = $1 order by created_at, id limit 50`,
    [email]
  );
  if (!r.rows.length) {
    return {
      recipient: await insertRecipient(q, actorStaffId, recipientName, recipientEmail, requestId),
      created: true
    };
  }
  const key = nameKey(recipientName);
  const sameName = r.rows.filter((row) => nameKey(row.display_name) === key);
  if (sameName.length === 1) return { recipient: toView(sameName[0]!), created: false };
  throw conflict(
    'recipient_ambiguous',
    'Existing recipients share this email address. Choose one explicitly or create a new recipient.',
    {
      candidates: r.rows.map((row) => ({ id: row.id, displayName: row.display_name }))
    }
  );
}

/**
 * Updates the recipient directory profile. Issued credentials keep their
 * issue-time snapshot and effective values; only an audited correction
 * changes what a credential states.
 */
export async function updateRecipient(
  q: Q,
  actorStaffId: string,
  id: string,
  patch: { displayName?: string; email?: string },
  expectedVersion: number,
  requestId: string
) {
  const current = await getRecipient(q, id, true);
  if (!current) throw notFound('Recipient not found.');
  if (current.rowVersion !== expectedVersion) {
    throw conflict(
      'stale_recipient',
      'The recipient changed since it was loaded. Reload and retry.',
      {
        currentVersion: current.rowVersion
      }
    );
  }
  const displayName =
    patch.displayName === undefined ? current.displayName : cleanDisplayName(patch.displayName);
  if (!displayName) throw invalid('recipient_name_missing', 'Recipient name is required.');
  const email = patch.email === undefined ? current.email : patch.email.normalize('NFC').trim();
  if (email !== null) assertValidEmail(email);
  const changed = [
    ...(displayName !== current.displayName ? ['displayName'] : []),
    ...(email !== current.email ? ['email'] : [])
  ];
  if (!changed.length) return current;
  const r = await q.query<RecipientDbRow>(
    `update public.recipients set display_name = $2, email_original = $3, email_normalized = $4
      where id = $1 returning ${RECIPIENT_COLUMNS}`,
    [id, displayName, email, email === null ? null : normalizeEmail(email)]
  );
  await writeAudit(q, {
    actorStaffId,
    action: 'recipient.update',
    entityType: 'recipient',
    entityId: id,
    metadata: { requestId, changedFields: changed }
  });
  return toView(r.rows[0]!);
}

export async function listRecipients(
  q: Q,
  options: { q?: string; email?: string; limit: number; cursor?: { name: string; id: string } }
) {
  const where: string[] = [];
  const values: unknown[] = [];
  if (options.email) {
    values.push(normalizeEmail(options.email));
    where.push(`email_normalized = $${values.length}`);
  }
  if (options.q) {
    values.push(`%${options.q.replace(/[\\%_]/g, (m) => `\\${m}`).toLowerCase()}%`);
    where.push(`lower(display_name) like $${values.length}`);
  }
  if (options.cursor) {
    values.push(options.cursor.name, options.cursor.id);
    where.push(`(lower(display_name), id) > ($${values.length - 1}, $${values.length}::uuid)`);
  }
  values.push(options.limit + 1);
  const r = await q.query<RecipientDbRow & { sort_name: string }>(
    `select ${RECIPIENT_COLUMNS}, lower(display_name) as sort_name from public.recipients
      ${where.length ? `where ${where.join(' and ')}` : ''}
      order by lower(display_name), id limit $${values.length}`,
    values
  );
  const page = r.rows.slice(0, options.limit);
  const last = page[page.length - 1];
  return {
    recipients: page.map(toView),
    nextCursor: r.rows.length > options.limit && last ? { name: last.sort_name, id: last.id } : null
  };
}
