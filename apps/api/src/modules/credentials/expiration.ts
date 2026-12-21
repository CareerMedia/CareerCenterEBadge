/**
 * Credential expiration semantics (pure; shared by the credential engine and
 * the legacy migration engine).
 *
 * - `none`: never expires.
 * - `date`: valid through the end of `expiresOn` in `timezone`; the exclusive
 *   expiration instant is the start of the following day in that timezone.
 * - `timestamp`: valid while `now < expiresAt` (exclusive instant).
 * - `unresolved`: a legacy value that could not be typed; never treated as valid.
 *
 * The database derives `expires_at` for date expirations with the same rule
 * (`(expires_on + 1)::timestamp at time zone expiration_timezone`).
 */

export const DEFAULT_ORGANIZATION_TIMEZONE = 'America/Los_Angeles';

export type ExpirationKind = 'none' | 'date' | 'timestamp' | 'unresolved';

export type CredentialExpiration = {
  kind: ExpirationKind;
  expiresOn: string | null;
  expiresAt: string | null;
  timezone: string | null;
};

export const NEVER_EXPIRES: CredentialExpiration = Object.freeze({
  kind: 'none',
  expiresOn: null,
  expiresAt: null,
  timezone: null
}) as CredentialExpiration;

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ZONED_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-](\d{2}):(\d{2}))$/;
const NAIVE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const TIMEZONE_SHAPE = /^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Strict calendar date check (rejects 2027-02-29, 2026-13-01, rollover forms). */
export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !TIMEZONE_SHAPE.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * Parses an ISO-8601 timestamp that carries an explicit zone (`Z` or `±hh:mm`)
 * and returns it normalized to UTC milliseconds. Returns null for anything
 * else, including calendar-invalid components that `Date` would roll over.
 */
export function parseZonedTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = ZONED_TIMESTAMP.exec(value);
  if (!match) return null;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  if (!isValidIsoDate(date)) return null;
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (match[8] !== 'Z' && (Number(match[9]) > 23 || Number(match[10]) > 59)) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function isNaiveTimestamp(value: unknown): boolean {
  return typeof value === 'string' && NAIVE_TIMESTAMP.test(value);
}

export function addDays(dateIso: string, days: number): string {
  const [y, m, d] = dateIso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function offsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second')
  );
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** UTC instant of local midnight at the start of `dateIso` in `timeZone`. */
export function startOfZonedDay(dateIso: string, timeZone: string): Date {
  const [y, m, d] = dateIso.split('-').map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d);
  const first = offsetMs(guess, timeZone);
  let instant = guess - first;
  const second = offsetMs(instant, timeZone);
  if (second !== first) instant = guess - second;
  return new Date(instant);
}

/** Exclusive expiration instant for a date-only expiration. */
export function dateExpirationInstant(expiresOn: string, timeZone: string): string {
  return startOfZonedDay(addDays(expiresOn, 1), timeZone).toISOString();
}

/** Calendar date of `now` in `timeZone` (YYYY-MM-DD). */
export function todayInTimeZone(timeZone: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function dateExpiration(expiresOn: string, timeZone: string): CredentialExpiration {
  return {
    kind: 'date',
    expiresOn,
    expiresAt: dateExpirationInstant(expiresOn, timeZone),
    timezone: timeZone
  };
}

export function timestampExpiration(expiresAt: string): CredentialExpiration {
  return { kind: 'timestamp', expiresOn: null, expiresAt, timezone: null };
}

/** Template-level default expiration policy stored in immutable template versions. */
export type ExpirationPolicy =
  | { mode: 'never' }
  | { mode: 'relative'; unit: 'days' | 'months' | 'years'; amount: number }
  | { mode: 'fixed_date'; date: string };

function addCalendar(dateIso: string, unit: 'months' | 'years', amount: number): string {
  const [y, m, d] = dateIso.split('-').map(Number) as [number, number, number];
  const totalMonths = y * 12 + (m - 1) + (unit === 'years' ? amount * 12 : amount);
  const year = Math.floor(totalMonths / 12);
  const month = (totalMonths % 12) + 1;
  // Clamp to month end: 2028-02-29 + 1 year => 2029-02-28.
  const day = Math.min(d, daysInMonth(year, month));
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Applies a template policy to an issue date. Relative policies produce a
 * date-only expiration: valid through the end of the day `amount` units after
 * the issue date, in the organization timezone.
 */
export function expirationFromPolicy(
  policy: ExpirationPolicy,
  issueDate: string,
  timeZone: string
): CredentialExpiration {
  if (policy.mode === 'never') return { ...NEVER_EXPIRES };
  if (policy.mode === 'fixed_date') return dateExpiration(policy.date, timeZone);
  const expiresOn =
    policy.unit === 'days'
      ? addDays(issueDate, policy.amount)
      : addCalendar(issueDate, policy.unit, policy.amount);
  return dateExpiration(expiresOn, timeZone);
}

export type ExpirationValidationError =
  'expiration_before_issue' | 'expiration_date_invalid' | 'expiration_timezone_invalid';

/** Validates a typed expiration against an issue date. Null when acceptable. */
export function validateExpiration(
  expiration: CredentialExpiration,
  issueDate: string,
  organizationTimeZone: string
): ExpirationValidationError | null {
  if (expiration.kind === 'none') return null;
  if (expiration.kind === 'unresolved') return 'expiration_date_invalid';
  if (expiration.kind === 'date') {
    if (!isValidIsoDate(expiration.expiresOn)) return 'expiration_date_invalid';
    if (!isValidTimeZone(expiration.timezone)) return 'expiration_timezone_invalid';
    return expiration.expiresOn < issueDate ? 'expiration_before_issue' : null;
  }
  if (!expiration.expiresAt || parseZonedTimestamp(expiration.expiresAt) === null)
    return 'expiration_date_invalid';
  const issueStart = startOfZonedDay(issueDate, organizationTimeZone).getTime();
  return new Date(expiration.expiresAt).getTime() <= issueStart ? 'expiration_before_issue' : null;
}

// ------------------------------------------------------------------ legacy V1

/** Keys under which a V1 record could carry an expiration value. V1 itself never writes them. */
export const LEGACY_EXPIRY_KEYS = [
  'expiresAt',
  'expirationDate',
  'expiration',
  'validUntil',
  'expires'
] as const;

export type LegacyExpirationResult =
  | { ok: true; expiration: CredentialExpiration; typed: boolean }
  | { ok: false; code: LegacyExpirationError };

export type LegacyExpirationError =
  | 'expiration_value_unsupported'
  | 'expiration_semantics_conflicting'
  | 'expiration_date_invalid'
  | 'expiration_timestamp_zone_missing'
  | 'expiration_date_missing'
  | 'expiration_before_issue';

/**
 * Types the expiration of one V1 record. Never infers a favorable answer:
 * contradictory, missing, zone-less, or malformed values are errors that block
 * the record rather than defaulting it to "never expires".
 */
export function typeLegacyExpiration(
  record: Record<string, unknown>,
  issueDate: string,
  timeZone: string
): LegacyExpirationResult {
  const never = record.neverExpires;
  if (never != null && typeof never !== 'boolean') {
    return { ok: false, code: 'expiration_value_unsupported' };
  }
  const present = LEGACY_EXPIRY_KEYS.filter((key) => key in record);
  if (never === true && present.length)
    return { ok: false, code: 'expiration_semantics_conflicting' };

  const values = present.map((key) => record[key]).filter((v) => v != null && v !== '');
  const typed: CredentialExpiration[] = [];
  for (const value of values) {
    if (typeof value !== 'string') return { ok: false, code: 'expiration_date_invalid' };
    if (isValidIsoDate(value)) {
      typed.push(dateExpiration(value, timeZone));
      continue;
    }
    const zoned = parseZonedTimestamp(value);
    if (zoned) {
      typed.push(timestampExpiration(zoned));
      continue;
    }
    return {
      ok: false,
      code: isNaiveTimestamp(value)
        ? 'expiration_timestamp_zone_missing'
        : 'expiration_date_invalid'
    };
  }

  const distinct = new Map(typed.map((e) => [`${e.kind}|${e.expiresOn}|${e.expiresAt}`, e]));
  if (distinct.size > 1) return { ok: false, code: 'expiration_semantics_conflicting' };
  if (distinct.size === 0) {
    if (never === false || present.length) return { ok: false, code: 'expiration_date_missing' };
    return { ok: true, expiration: { ...NEVER_EXPIRES }, typed: false };
  }
  const expiration = [...distinct.values()][0]!;
  if (validateExpiration(expiration, issueDate, timeZone) === 'expiration_before_issue') {
    return { ok: false, code: 'expiration_before_issue' };
  }
  return { ok: true, expiration, typed: true };
}
