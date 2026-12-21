-- Phase 5: core credential engine.
-- Forward-only and additive. Does not modify previously applied Phase 2-4 files,
-- does not disable existing triggers or foreign keys, and does not change
-- app_schema_meta (readiness contract remains phase2-20261215).

-- ===========================================================================
-- 1. credentials: typed expiration, effective (corrected) representation,
--    lifecycle bookkeeping, optimistic concurrency.
-- ===========================================================================
alter table public.credentials
  add column if not exists expiration_kind text not null default 'none',
  add column if not exists expires_on date,
  add column if not exists expires_at timestamptz,
  add column if not exists expiration_timezone text,
  add column if not exists expiration_source text,
  add column if not exists issued_by_staff_id uuid references public.staff_profiles (id) on delete restrict,
  add column if not exists issue_record jsonb,
  add column if not exists effective_recipient_name text,
  add column if not exists effective_recipient_email text,
  add column if not exists effective_issue_date date,
  add column if not exists effective_details jsonb not null default '{}'::jsonb,
  add column if not exists current_revision integer not null default 0,
  add column if not exists current_verification_hash text,
  add column if not exists row_version integer not null default 1,
  add column if not exists revoked_at timestamptz,
  add column if not exists pre_deletion_status text;

comment on column public.credentials.expiration_kind is
  'none (never expires) | date (valid through the end of expires_on in expiration_timezone) | timestamp (valid while now < expires_at) | unresolved (legacy value could not be typed; never treated as valid).';
comment on column public.credentials.expires_at is
  'Exclusive expiration instant. For date expirations it is derived by trigger as the start of expires_on + 1 day in expiration_timezone.';
comment on column public.credentials.issue_record is
  'V2 issue-time fields not modeled by dedicated columns (V1-compatible record shape). Immutable once set. Never exposed publicly.';
comment on column public.credentials.effective_recipient_name is
  'Current effective recipient name. Equals the issue-time snapshot until an audited correction revision changes it.';
comment on column public.credentials.current_revision is
  'Number of the latest credential_revisions row (0 = original issue-time representation).';
comment on column public.credentials.row_version is
  'Optimistic concurrency token; incremented by trigger on every update.';
comment on column public.credentials.pre_deletion_status is
  'Persisted status at the moment of deletion; restoration must return to exactly this status.';

-- Backfill rows imported before Phase 5. Expiring legacy rows cannot be typed
-- safely in SQL, so they become `unresolved` (never valid) until the Phase 5
-- migration engine or an audited conflict resolution supplies typed values.
update public.credentials
   set expiration_kind = case when never_expires then 'none' else 'unresolved' end,
       expiration_source = case when legacy_record is not null then 'legacy_v1' else expiration_source end,
       effective_recipient_name = coalesce(effective_recipient_name, recipient_snapshot ->> 'awardeeName'),
       effective_recipient_email = coalesce(
         effective_recipient_email,
         nullif(btrim(coalesce(recipient_snapshot ->> 'awardeeEmail', '')), '')
       ),
       effective_issue_date = coalesce(effective_issue_date, issue_date),
       current_verification_hash = coalesce(current_verification_hash, verification_hash)
 where effective_issue_date is null;

alter table public.credentials alter column effective_recipient_name set not null;
alter table public.credentials alter column effective_issue_date set not null;

alter table public.credentials
  add constraint credentials_expiration_kind_check
    check (expiration_kind in ('none', 'date', 'timestamp', 'unresolved')),
  add constraint credentials_expiration_shape check (
    (expiration_kind = 'none' and expires_on is null and expires_at is null and expiration_timezone is null)
    or (expiration_kind = 'date' and expires_on is not null and expires_at is not null and expiration_timezone is not null)
    or (expiration_kind = 'timestamp' and expires_on is null and expires_at is not null and expiration_timezone is null)
    or (expiration_kind = 'unresolved' and expires_on is null and expires_at is null and expiration_timezone is null)
  ),
  add constraint credentials_never_expires_consistent check (never_expires = (expiration_kind = 'none')),
  add constraint credentials_expiration_date_after_issue check (expires_on is null or expires_on >= effective_issue_date),
  add constraint credentials_expiration_timestamp_after_issue check (
    expiration_kind <> 'timestamp' or expires_at > (effective_issue_date::timestamp at time zone 'UTC') - interval '1 day'
  ),
  add constraint credentials_expiration_timezone_safe check (
    expiration_timezone is null or expiration_timezone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$'
  ),
  add constraint credentials_expiration_source_check check (
    expiration_source is null
    or expiration_source in ('template_default', 'issuance_override', 'legacy_v1', 'correction', 'legacy_conflict_resolution')
  ),
  add constraint credentials_issue_record_object check (issue_record is null or jsonb_typeof(issue_record) = 'object'),
  add constraint credentials_effective_details_object check (jsonb_typeof(effective_details) = 'object'),
  add constraint credentials_effective_name_nonempty check (length(btrim(effective_recipient_name)) > 0),
  add constraint credentials_current_revision_nonnegative check (current_revision >= 0),
  add constraint credentials_row_version_positive check (row_version >= 1),
  add constraint credentials_verification_hash_format check (verification_hash is null or verification_hash ~ '^[a-f0-9]{64}$'),
  add constraint credentials_current_hash_format check (
    current_verification_hash is null or current_verification_hash ~ '^[a-f0-9]{64}$'
  ),
  add constraint credentials_pre_deletion_status_check check (
    pre_deletion_status is null
    or (deleted_at is not null and pre_deletion_status in ('valid', 'revoked', 'invalid'))
  ),
  add constraint credentials_revoked_consistency check (
    status <> 'revoked' or revoked_at is not null or legacy_record is not null
  ),
  add constraint credentials_v2_issue_attribution check (
    legacy_record is not null or (issue_record is not null and issued_by_staff_id is not null)
  );

create index if not exists credentials_id_pattern_idx on public.credentials (id text_pattern_ops);
create index if not exists credentials_effective_issue_idx on public.credentials (effective_issue_date desc, id desc);
create index if not exists credentials_issued_at_idx on public.credentials (issued_at desc, id desc);
create index if not exists credentials_template_issue_idx on public.credentials (template_id, effective_issue_date desc, id desc);
create index if not exists credentials_expires_at_idx on public.credentials (expires_at) where expires_at is not null;
create index if not exists credentials_effective_email_idx
  on public.credentials (lower(effective_recipient_email)) where effective_recipient_email is not null;
create index if not exists credentials_effective_name_idx on public.credentials (lower(effective_recipient_name), id);
create index if not exists credentials_verification_hash_idx
  on public.credentials (verification_hash) where verification_hash is not null;
create index if not exists credentials_current_hash_idx
  on public.credentials (current_verification_hash) where current_verification_hash is not null;
create index if not exists credentials_issuance_source_idx on public.credentials (issuance_source);
create index if not exists credentials_deleted_at_idx on public.credentials (deleted_at) where deleted_at is not null;

-- ===========================================================================
-- 2. Identifier reservations and allocation counters.
-- ===========================================================================
create table if not exists public.credential_identifier_reservations (
  credential_id text primary key,
  slug text,
  reason text not null
    check (reason in ('legacy_v1_unimportable', 'administrative')),
  source_reference text,
  created_at timestamptz not null default now(),
  constraint credential_identifier_reservations_id_format
    check (credential_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  constraint credential_identifier_reservations_slug_format
    check (slug is null or slug ~ '^[a-z0-9][a-z0-9-]*$'),
  constraint credential_identifier_reservations_source_safe
    check (source_reference is null or (length(source_reference) <= 256 and source_reference ~ '^[A-Za-z0-9._:/-]+$'))
);

create unique index if not exists credential_identifier_reservations_slug_uidx
  on public.credential_identifier_reservations (slug) where slug is not null;

comment on table public.credential_identifier_reservations is
  'Identifiers (and slugs) that must never be allocated: V1 identifiers whose records could not be imported, or administrative holds. Contains no recipient data.';

create table if not exists public.credential_identifier_counters (
  stem text primary key,
  last_sequence integer not null check (last_sequence >= 0),
  updated_at timestamptz not null default now(),
  constraint credential_identifier_counters_stem_format
    check (length(stem) <= 120 and stem ~ '^[A-Z0-9][A-Z0-9-]*-[0-9]{8}-$')
);

comment on table public.credential_identifier_counters is
  'Per PREFIX-YYYYMMDD- stem high-water mark. Allocation locks the stem row, so concurrent issuers on any process serialize in the database; the credentials primary key remains the authoritative uniqueness guarantee.';

-- ===========================================================================
-- 3. Append-only domain history.
-- ===========================================================================
create table if not exists public.credential_revisions (
  credential_id text not null references public.credentials (id) on delete cascade,
  revision_number integer not null check (revision_number >= 1),
  source text not null check (source in ('staff_correction', 'legacy_conflict_resolution')),
  changed_fields text[] not null check (cardinality(changed_fields) >= 1),
  previous_state jsonb not null check (jsonb_typeof(previous_state) = 'object'),
  effective_state jsonb not null check (jsonb_typeof(effective_state) = 'object'),
  reason text not null check (length(btrim(reason)) between 3 and 1000),
  actor_staff_id uuid not null references public.staff_profiles (id) on delete restrict,
  request_id text check (request_id is null or length(request_id) <= 128),
  created_at timestamptz not null default now(),
  primary key (credential_id, revision_number)
);

comment on table public.credential_revisions is
  'Append-only correction history. previous_state/effective_state contain recipient data: staff-only, never public, never copied to audit_logs.';

create table if not exists public.credential_events (
  id uuid primary key default gen_random_uuid(),
  credential_id text not null references public.credentials (id) on delete cascade,
  event_type text not null
    check (event_type in ('issued', 'corrected', 'revoked', 'deleted', 'restored', 'legacy_conflict_resolved')),
  from_status text,
  to_status text,
  revision_number integer,
  actor_staff_id uuid references public.staff_profiles (id) on delete restrict,
  source text not null check (source in ('staff_api', 'legacy_conflict_resolution')),
  reason text check (reason is null or length(reason) <= 1000),
  request_id text check (request_id is null or length(request_id) <= 128),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  occurred_at timestamptz not null default now(),
  constraint credential_events_actor_required check (actor_staff_id is not null)
);

create index if not exists credential_events_credential_idx
  on public.credential_events (credential_id, occurred_at, id);
create index if not exists credential_events_type_idx
  on public.credential_events (event_type, occurred_at, id);

comment on table public.credential_events is
  'Append-only lifecycle events. The committed `issued` event is the durable boundary later email (Phase 13) and bulk (Phase 10) consumers key on.';

create table if not exists public.credential_issuance_requests (
  idempotency_key text primary key,
  actor_staff_id uuid not null references public.staff_profiles (id) on delete restrict,
  request_hash text not null check (request_hash ~ '^[a-f0-9]{64}$'),
  credential_id text not null unique references public.credentials (id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint credential_issuance_requests_key_format
    check (idempotency_key ~ '^[A-Za-z0-9_-]{16,128}$')
);

comment on table public.credential_issuance_requests is
  'Database-backed issuance idempotency. A key maps to exactly one credential and one canonical request hash.';

alter table public.credential_artifacts
  add column if not exists origin text not null default 'legacy_v1',
  add column if not exists credential_revision integer not null default 0;

alter table public.credential_artifacts
  add constraint credential_artifacts_origin_check check (origin in ('legacy_v1', 'v2_generated')),
  add constraint credential_artifacts_revision_nonnegative check (credential_revision >= 0);

create table if not exists public.credential_artifact_revisions (
  credential_id text not null references public.credentials (id) on delete cascade,
  artifact_kind text not null
    check (artifact_kind in ('details_json', 'open_badge_json', 'credential_json')),
  credential_revision integer not null check (credential_revision >= 0),
  origin text not null check (origin in ('legacy_v1', 'v2_generated')),
  content jsonb not null check (jsonb_typeof(content) = 'object'),
  content_hash text,
  superseded_at timestamptz not null default now(),
  primary key (credential_id, artifact_kind, credential_revision)
);

comment on table public.credential_artifact_revisions is
  'Immutable copies of artifacts superseded by a correction. Historical (including migrated) artifacts are never silently replaced.';

create table if not exists public.legacy_conflict_resolutions (
  id uuid primary key default gen_random_uuid(),
  conflict_id text not null unique check (conflict_id ~ '^[a-f0-9]{64}$'),
  resolution_plan_hash text not null check (resolution_plan_hash ~ '^[a-f0-9]{64}$'),
  manifest_hash text not null check (manifest_hash ~ '^[a-f0-9]{64}$'),
  plan_hash text not null check (plan_hash ~ '^[a-f0-9]{64}$'),
  record_kind text not null check (record_kind in ('credential', 'recipient', 'setting', 'template')),
  source_key text not null check (length(source_key) between 1 and 256 and source_key ~ '^[A-Za-z0-9._:/-]+$'),
  destination_table text not null,
  destination_key text not null,
  conflict_code text not null check (length(conflict_code) <= 120),
  decision text not null check (decision in ('accept_source', 'keep_destination')),
  source_hash text not null check (source_hash ~ '^[a-f0-9]{64}$'),
  destination_hash_before text not null check (destination_hash_before ~ '^[a-f0-9]{64}$'),
  destination_hash_after text not null check (destination_hash_after ~ '^[a-f0-9]{64}$'),
  previous_value jsonb,
  applied_value jsonb,
  actor_staff_id uuid not null references public.staff_profiles (id) on delete restrict,
  reason text not null check (length(btrim(reason)) between 3 and 1000),
  synthetic_namespace text check (synthetic_namespace is null or synthetic_namespace ~ '^ZZ[A-Z0-9]{1,24}$'),
  resolved_at timestamptz not null default now()
);

create index if not exists legacy_conflict_resolutions_destination_idx
  on public.legacy_conflict_resolutions (record_kind, destination_key, resolved_at desc);

comment on table public.legacy_conflict_resolutions is
  'Append-only record of each reviewed legacy migration conflict decision. previous_value/applied_value may contain recipient data: staff-only.';

-- ===========================================================================
-- 4. Derived state and validity functions.
-- ===========================================================================
create or replace function public.credential_effective_state(c public.credentials)
returns jsonb
language sql
stable
set search_path = public
as $$
  select jsonb_build_object(
    'recipientName', c.effective_recipient_name,
    'recipientEmail', c.effective_recipient_email,
    'issueDate', to_char(c.effective_issue_date, 'YYYY-MM-DD'),
    'expiration', jsonb_build_object(
      'kind', c.expiration_kind,
      'expiresOn', case when c.expires_on is null then null else to_char(c.expires_on, 'YYYY-MM-DD') end,
      'expiresAt', case when c.expires_at is null then null
                   else to_char(c.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end,
      'timezone', c.expiration_timezone,
      'source', c.expiration_source
    ),
    'details', c.effective_details,
    'verificationHash', c.current_verification_hash
  );
$$;

comment on function public.credential_effective_state(public.credentials) is
  'Canonical JSON of the correctable effective representation. credential_revisions.effective_state must equal this for the current revision.';

create or replace function public.credential_effective_validity(
  p_status text,
  p_deleted_at timestamptz,
  p_expiration_kind text,
  p_expires_at timestamptz,
  p_at timestamptz
)
returns text
language sql
immutable
set search_path = public
as $$
  select case
    when p_deleted_at is not null or p_status = 'identifier_reserved' then 'deleted'
    when p_status = 'revoked' then 'revoked'
    when p_status = 'invalid' then 'invalid'
    when p_status <> 'valid' then 'inconsistent'
    when p_expiration_kind = 'unresolved' then 'inconsistent'
    when p_expiration_kind in ('date', 'timestamp') and p_expires_at is null then 'inconsistent'
    when p_expiration_kind in ('date', 'timestamp') and p_at >= p_expires_at then 'expired'
    else 'valid'
  end;
$$;

comment on function public.credential_effective_validity(text, timestamptz, text, timestamptz, timestamptz) is
  'Computed validity at an instant. Precedence: deleted > revoked > invalid > inconsistent > expired > valid. Expiration needs no scheduled job.';

-- ===========================================================================
-- 5. credentials triggers: insert preparation, lifecycle and correction guards.
-- ===========================================================================
create or replace function public.credentials_prepare_insert()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- The effective representation always starts as the issue-time representation.
  new.effective_recipient_name := new.recipient_snapshot ->> 'awardeeName';
  new.effective_recipient_email := nullif(btrim(coalesce(new.recipient_snapshot ->> 'awardeeEmail', '')), '');
  new.effective_issue_date := new.issue_date;
  new.effective_details := '{}'::jsonb;
  new.current_revision := 0;
  new.row_version := 1;
  new.current_verification_hash := new.verification_hash;
  new.pre_deletion_status := null;

  if new.expiration_kind = 'date' then
    if new.expires_on is null or new.expiration_timezone is null then
      raise exception 'Date expirations require expires_on and expiration_timezone' using errcode = '23514';
    end if;
    new.expires_at := ((new.expires_on + 1)::timestamp at time zone new.expiration_timezone);
  end if;

  if new.status = 'revoked' and new.legacy_record is null and new.revoked_at is null then
    raise exception 'New revoked credentials require revoked_at' using errcode = '23514';
  end if;

  if new.legacy_record is null then
    if exists (select 1 from public.credential_identifier_reservations r where r.credential_id = new.id)
       or exists (select 1 from public.credential_identifier_reservations r where r.slug = new.slug) then
      raise exception 'Credential identifier or slug is reserved' using errcode = '23505';
    end if;
  else
    if exists (
      select 1 from public.credential_identifier_reservations r
       where r.slug = new.slug and r.credential_id <> new.id
    ) then
      raise exception 'Credential slug is reserved by another identifier' using errcode = '23505';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists credentials_prepare_insert_trg on public.credentials;
create trigger credentials_prepare_insert_trg
  before insert on public.credentials
  for each row execute function public.credentials_prepare_insert();

create or replace function public.credentials_guard_update()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  effective_changed boolean;
  restore_to text;
begin
  new.row_version := old.row_version + 1;

  -- Provenance and issue-time attribution are permanent.
  if new.issue_record is distinct from old.issue_record and old.issue_record is not null then
    raise exception 'credentials.issue_record is immutable' using errcode = '42501';
  end if;
  if new.issued_by_staff_id is distinct from old.issued_by_staff_id then
    raise exception 'credentials.issued_by_staff_id is immutable' using errcode = '42501';
  end if;
  if new.verification_hash is distinct from old.verification_hash then
    raise exception 'credentials.verification_hash (original) is immutable' using errcode = '42501';
  end if;
  if new.issuance_source is distinct from old.issuance_source
     or new.issued_at is distinct from old.issued_at
     or new.template_id is distinct from old.template_id
     or new.public_path is distinct from old.public_path
     or new.recipient_id is distinct from old.recipient_id
     or new.created_at is distinct from old.created_at then
    raise exception 'credential provenance columns are immutable' using errcode = '42501';
  end if;

  if new.expiration_kind = 'date' then
    new.expires_at := ((new.expires_on + 1)::timestamp at time zone new.expiration_timezone);
  end if;

  effective_changed :=
    new.effective_recipient_name is distinct from old.effective_recipient_name
    or new.effective_recipient_email is distinct from old.effective_recipient_email
    or new.effective_issue_date is distinct from old.effective_issue_date
    or new.effective_details is distinct from old.effective_details
    or new.expiration_kind is distinct from old.expiration_kind
    or new.expires_on is distinct from old.expires_on
    or new.expires_at is distinct from old.expires_at
    or new.expiration_timezone is distinct from old.expiration_timezone
    or new.expiration_source is distinct from old.expiration_source
    or new.current_verification_hash is distinct from old.current_verification_hash;

  if effective_changed or new.current_revision is distinct from old.current_revision then
    if new.current_revision is distinct from old.current_revision + 1 then
      raise exception 'Effective credential fields change only through a new correction revision'
        using errcode = '42501';
    end if;
    if old.status = 'identifier_reserved' or new.status = 'identifier_reserved' then
      raise exception 'Deleted credentials cannot be corrected' using errcode = '42501';
    end if;
  end if;

  -- Lifecycle transitions (persisted status). Validity is computed, never stored.
  if new.status is distinct from old.status then
    if old.status = 'identifier_reserved' then
      restore_to := coalesce(
        old.pre_deletion_status,
        case when old.legacy_record ->> 'status' in ('valid', 'revoked', 'invalid')
             then old.legacy_record ->> 'status' end
      );
      if restore_to is null then
        raise exception 'Credential cannot be restored: pre-deletion status is unknown' using errcode = '42501';
      end if;
      if new.status is distinct from restore_to then
        raise exception 'Restoration must return the credential to its pre-deletion status' using errcode = '42501';
      end if;
      if new.deleted_at is not null then
        raise exception 'Restoration clears deleted_at' using errcode = '23514';
      end if;
      new.pre_deletion_status := null;
    elsif new.status = 'identifier_reserved' then
      if new.deleted_at is null then
        raise exception 'Deletion requires deleted_at' using errcode = '23514';
      end if;
      new.pre_deletion_status := old.status;
    elsif old.status = 'valid' and new.status = 'revoked' then
      new.revoked_at := coalesce(new.revoked_at, now());
    else
      raise exception 'Credential status transition % -> % is not allowed', old.status, new.status
        using errcode = '42501';
    end if;
  else
    if new.deleted_at is distinct from old.deleted_at then
      raise exception 'deleted_at changes only with a deletion or restoration transition' using errcode = '42501';
    end if;
    if new.pre_deletion_status is distinct from old.pre_deletion_status then
      raise exception 'pre_deletion_status is managed by lifecycle transitions' using errcode = '42501';
    end if;
  end if;

  if new.revoked_at is distinct from old.revoked_at
     and not (old.status = 'valid' and new.status = 'revoked' and old.revoked_at is null) then
    raise exception 'revoked_at is immutable once set' using errcode = '42501';
  end if;

  return new;
end;
$$;

drop trigger if exists credentials_guard_update_trg on public.credentials;
create trigger credentials_guard_update_trg
  before update on public.credentials
  for each row execute function public.credentials_guard_update();

-- Deferred check: a committed correction always has its matching revision row.
create or replace function public.credentials_assert_revision_recorded()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  current_row public.credentials;
begin
  select * into current_row from public.credentials where id = new.id;
  if not found or current_row.current_revision = 0 then
    return null;
  end if;
  if not exists (
    select 1 from public.credential_revisions r
     where r.credential_id = current_row.id
       and r.revision_number = current_row.current_revision
       and r.effective_state = public.credential_effective_state(current_row)
  ) then
    raise exception 'Credential % revision % has no matching credential_revisions row',
      current_row.id, current_row.current_revision using errcode = '23514';
  end if;
  return null;
end;
$$;

drop trigger if exists credentials_revision_recorded_trg on public.credentials;
create constraint trigger credentials_revision_recorded_trg
  after update on public.credentials
  deferrable initially deferred
  for each row
  when (new.current_revision is distinct from old.current_revision)
  execute function public.credentials_assert_revision_recorded();

-- ===========================================================================
-- 6. Append-only guards for history tables.
-- ===========================================================================
create or replace function public.prevent_credential_history_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    raise exception '%.% rows are append-only', tg_table_schema, tg_table_name using errcode = '42501';
  end if;
  -- Deletes are only the cascade from removing the parent credential row (synthetic cleanup).
  if exists (select 1 from public.credentials c where c.id = old.credential_id) then
    raise exception '%.% rows cannot be deleted while the credential exists', tg_table_schema, tg_table_name
      using errcode = '42501';
  end if;
  return old;
end;
$$;

drop trigger if exists credential_revisions_append_only_trg on public.credential_revisions;
create trigger credential_revisions_append_only_trg
  before update or delete on public.credential_revisions
  for each row execute function public.prevent_credential_history_mutation();

drop trigger if exists credential_events_append_only_trg on public.credential_events;
create trigger credential_events_append_only_trg
  before update or delete on public.credential_events
  for each row execute function public.prevent_credential_history_mutation();

drop trigger if exists credential_artifact_revisions_append_only_trg on public.credential_artifact_revisions;
create trigger credential_artifact_revisions_append_only_trg
  before update or delete on public.credential_artifact_revisions
  for each row execute function public.prevent_credential_history_mutation();

create or replace function public.guard_credential_artifact_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.credentials c where c.id = old.credential_id) then
      raise exception 'credential_artifacts cannot be deleted while the credential exists' using errcode = '42501';
    end if;
    return old;
  end if;
  if new.credential_id is distinct from old.credential_id or new.artifact_kind is distinct from old.artifact_kind then
    raise exception 'credential_artifacts identity is immutable' using errcode = '42501';
  end if;
  if new.content is distinct from old.content
     or new.content_hash is distinct from old.content_hash
     or new.origin is distinct from old.origin
     or new.credential_revision is distinct from old.credential_revision then
    if new.credential_revision <= old.credential_revision then
      raise exception 'Artifact replacement requires a newer credential revision' using errcode = '42501';
    end if;
    if not exists (
      select 1 from public.credential_artifact_revisions r
       where r.credential_id = old.credential_id
         and r.artifact_kind = old.artifact_kind
         and r.credential_revision = old.credential_revision
         and r.content = old.content
    ) then
      raise exception 'Superseded artifact must be preserved in credential_artifact_revisions first'
        using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists credential_artifacts_guard_trg on public.credential_artifacts;
create trigger credential_artifacts_guard_trg
  before update or delete on public.credential_artifacts
  for each row execute function public.guard_credential_artifact_mutation();

create or replace function public.prevent_conflict_resolution_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'legacy_conflict_resolutions rows are append-only' using errcode = '42501';
  end if;
  if old.synthetic_namespace is null then
    raise exception 'Non-synthetic conflict resolutions cannot be deleted' using errcode = '42501';
  end if;
  return old;
end;
$$;

drop trigger if exists legacy_conflict_resolutions_append_only_trg on public.legacy_conflict_resolutions;
create trigger legacy_conflict_resolutions_append_only_trg
  before update or delete on public.legacy_conflict_resolutions
  for each row execute function public.prevent_conflict_resolution_mutation();

create or replace function public.guard_identifier_reservation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'credential_identifier_reservations rows are immutable' using errcode = '42501';
  end if;
  if exists (select 1 from public.credentials c where c.id = new.credential_id) then
    raise exception 'Identifier already belongs to a credential' using errcode = '23505';
  end if;
  if new.slug is not null and exists (select 1 from public.credentials c where c.slug = new.slug) then
    raise exception 'Slug already belongs to a credential' using errcode = '23505';
  end if;
  return new;
end;
$$;

drop trigger if exists credential_identifier_reservations_guard_trg on public.credential_identifier_reservations;
create trigger credential_identifier_reservations_guard_trg
  before insert or update on public.credential_identifier_reservations
  for each row execute function public.guard_identifier_reservation();

drop trigger if exists credential_identifier_counters_touch_trg on public.credential_identifier_counters;
create trigger credential_identifier_counters_touch_trg
  before update on public.credential_identifier_counters
  for each row execute function public.touch_updated_at();

-- ===========================================================================
-- 7. recipients: optimistic concurrency.
-- ===========================================================================
alter table public.recipients
  add column if not exists row_version integer not null default 1;

create or replace function public.recipients_bump_row_version()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.row_version := old.row_version + 1;
  return new;
end;
$$;

drop trigger if exists recipients_row_version_trg on public.recipients;
create trigger recipients_row_version_trg
  before update on public.recipients
  for each row execute function public.recipients_bump_row_version();

create index if not exists recipients_display_name_idx on public.recipients (lower(display_name), id);

-- ===========================================================================
-- 8. Access control. Credential and recipient writes are server-only (the
--    credential engine over the guarded pg pool); active staff keep read access
--    through RLS. Anonymous access remains denied everywhere.
-- ===========================================================================
revoke insert, update, delete on table public.credentials from authenticated;
revoke insert, update, delete on table public.credential_artifacts from authenticated;
revoke insert, update, delete on table public.recipients from authenticated;

alter table public.credential_identifier_reservations enable row level security;
alter table public.credential_identifier_reservations force row level security;
alter table public.credential_identifier_counters enable row level security;
alter table public.credential_identifier_counters force row level security;
alter table public.credential_revisions enable row level security;
alter table public.credential_revisions force row level security;
alter table public.credential_events enable row level security;
alter table public.credential_events force row level security;
alter table public.credential_issuance_requests enable row level security;
alter table public.credential_issuance_requests force row level security;
alter table public.credential_artifact_revisions enable row level security;
alter table public.credential_artifact_revisions force row level security;
alter table public.legacy_conflict_resolutions enable row level security;
alter table public.legacy_conflict_resolutions force row level security;

revoke all on table public.credential_identifier_reservations from anon, authenticated;
revoke all on table public.credential_identifier_counters from anon, authenticated;
revoke all on table public.credential_revisions from anon, authenticated;
revoke all on table public.credential_events from anon, authenticated;
revoke all on table public.credential_issuance_requests from anon, authenticated;
revoke all on table public.credential_artifact_revisions from anon, authenticated;
revoke all on table public.legacy_conflict_resolutions from anon, authenticated;

grant select on table public.credential_identifier_reservations to authenticated;
grant select on table public.credential_revisions to authenticated;
grant select on table public.credential_events to authenticated;
grant select on table public.credential_artifact_revisions to authenticated;
grant select on table public.legacy_conflict_resolutions to authenticated;

drop policy if exists credential_identifier_reservations_staff_select on public.credential_identifier_reservations;
create policy credential_identifier_reservations_staff_select
  on public.credential_identifier_reservations for select to authenticated using (public.is_staff());

drop policy if exists credential_revisions_staff_select on public.credential_revisions;
create policy credential_revisions_staff_select
  on public.credential_revisions for select to authenticated using (public.is_staff());

drop policy if exists credential_events_staff_select on public.credential_events;
create policy credential_events_staff_select
  on public.credential_events for select to authenticated using (public.is_staff());

drop policy if exists credential_artifact_revisions_staff_select on public.credential_artifact_revisions;
create policy credential_artifact_revisions_staff_select
  on public.credential_artifact_revisions for select to authenticated using (public.is_staff());

drop policy if exists legacy_conflict_resolutions_staff_select on public.legacy_conflict_resolutions;
create policy legacy_conflict_resolutions_staff_select
  on public.legacy_conflict_resolutions for select to authenticated using (public.is_staff());

grant select, insert, update, delete on table public.credential_identifier_reservations to service_role;
grant select, insert, update, delete on table public.credential_identifier_counters to service_role;
grant select, insert, update, delete on table public.credential_revisions to service_role;
grant select, insert, update, delete on table public.credential_events to service_role;
grant select, insert, update, delete on table public.credential_issuance_requests to service_role;
grant select, insert, update, delete on table public.credential_artifact_revisions to service_role;
grant select, insert, update, delete on table public.legacy_conflict_resolutions to service_role;

revoke all on function public.credential_effective_state(public.credentials) from public;
revoke all on function public.credential_effective_validity(text, timestamptz, text, timestamptz, timestamptz) from public;
grant execute on function public.credential_effective_state(public.credentials) to authenticated, service_role;
grant execute on function public.credential_effective_validity(text, timestamptz, text, timestamptz, timestamptz)
  to authenticated, service_role;
