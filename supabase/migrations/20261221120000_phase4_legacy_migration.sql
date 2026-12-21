-- Phase 4: legacy V1 data migration support.
-- Additive only. Does not modify previously applied Phase 2/3 migration files and
-- does not change app_schema_meta (readiness contract remains phase2-20261215).

-- ---------------------------------------------------------------------------
-- Credential identifier format: accept every identifier V1 can legitimately hold.
-- V1 builds ids as `${slugify(prefix).toUpperCase()}-${YYYYMMDD}-${NNNN}`; prefixes
-- may contain hyphens or start with a digit, sequences may exceed 9999, and the
-- V1 CSV restore path preserves arbitrary credential_id values. Original ids are
-- never rewritten, so the constraint enforces a safe character set instead.
-- ---------------------------------------------------------------------------
alter table public.credentials
  drop constraint if exists credentials_id_format;

alter table public.credentials
  add constraint credentials_id_format
  check (id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');

-- ---------------------------------------------------------------------------
-- Original V1 credential fields that have no dedicated column
-- (public URL, repo paths, original status/source values, createdAt, evidence
-- submission, restore markers, unknown extra keys). Recipient name/email live in
-- recipient_snapshot and issue-time template fields in template_snapshot; the
-- three together reconstruct the original V1 record exactly.
-- ---------------------------------------------------------------------------
alter table public.credentials
  add column if not exists legacy_record jsonb;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'credentials_legacy_record_object'
      and conrelid = 'public.credentials'::regclass
  ) then
    alter table public.credentials
      add constraint credentials_legacy_record_object
      check (legacy_record is null or jsonb_typeof(legacy_record) = 'object');
  end if;
end $$;

comment on column public.credentials.legacy_record is
  'Original V1 credential fields not modeled by dedicated columns. Immutable once set. Never exposed publicly.';

create or replace function public.prevent_credential_id_slug_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.id is distinct from old.id then
    raise exception 'credentials.id is immutable';
  end if;
  if new.slug is distinct from old.slug then
    raise exception 'credentials.slug is immutable';
  end if;
  if new.issue_date is distinct from old.issue_date then
    raise exception 'credentials.issue_date is immutable';
  end if;
  if new.recipient_snapshot is distinct from old.recipient_snapshot then
    raise exception 'credentials.recipient_snapshot is immutable';
  end if;
  if new.template_snapshot is distinct from old.template_snapshot then
    raise exception 'credentials.template_snapshot is immutable';
  end if;
  if new.template_version_id is distinct from old.template_version_id then
    raise exception 'credentials.template_version_id is immutable';
  end if;
  if old.legacy_record is not null and new.legacy_record is distinct from old.legacy_record then
    raise exception 'credentials.legacy_record is immutable';
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- Migration run tracking
-- ---------------------------------------------------------------------------
create table if not exists public.legacy_migration_runs (
  id uuid primary key,
  status text not null
    check (status in ('running', 'interrupted', 'failed', 'completed', 'completed_with_blocked_records')),
  plan_hash text not null check (plan_hash ~ '^[a-f0-9]{64}$'),
  manifest_hash text not null check (manifest_hash ~ '^[a-f0-9]{64}$'),
  engine_version text not null,
  source_label text not null check (source_label in ('synthetic', 'authorized_snapshot')),
  synthetic_namespace text
    check (synthetic_namespace is null or synthetic_namespace ~ '^ZZ[A-Z0-9]{1,24}$'),
  stage text,
  attempt integer not null default 1 check (attempt >= 1),
  summary jsonb not null default '{}'::jsonb,
  error_code text,
  error_message text,
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  constraint legacy_migration_runs_summary_object check (jsonb_typeof(summary) = 'object'),
  constraint legacy_migration_runs_synthetic_namespace check (
    (source_label = 'synthetic' and synthetic_namespace is not null)
    or (source_label = 'authorized_snapshot' and synthetic_namespace is null)
  )
);

-- At most one run per plan may be marked running at a time (advisory locks guard the live process).
create unique index if not exists legacy_migration_runs_one_running_per_plan
  on public.legacy_migration_runs (plan_hash)
  where status = 'running';

create index if not exists legacy_migration_runs_started_idx
  on public.legacy_migration_runs (started_at desc);

comment on table public.legacy_migration_runs is
  'One row per legacy migration apply run (resume continues the same row). Contains no recipient data.';

create table if not exists public.legacy_migration_records (
  run_id uuid not null references public.legacy_migration_runs (id) on delete cascade,
  record_kind text not null,
  source_key text not null,
  destination_table text,
  destination_key text,
  source_hash text,
  outcome text not null
    check (outcome in ('created', 'already_present', 'updated', 'blocked', 'failed')),
  detail_code text,
  recorded_at timestamptz not null default now(),
  primary key (run_id, record_kind, source_key),
  constraint legacy_migration_records_kind_safe check (record_kind ~ '^[a-z][a-z_]*$'),
  constraint legacy_migration_records_source_key_safe check (source_key ~ '^[A-Za-z0-9._:/-]{1,256}$')
);

create index if not exists legacy_migration_records_destination_idx
  on public.legacy_migration_records (destination_table, destination_key);

comment on table public.legacy_migration_records is
  'Per-record outcome of a migration run. Source keys are credential ids or opaque hashes; never recipient names or emails.';

create or replace function public.touch_legacy_migration_run()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists legacy_migration_runs_touch_trg on public.legacy_migration_runs;
create trigger legacy_migration_runs_touch_trg
  before update on public.legacy_migration_runs
  for each row execute function public.touch_legacy_migration_run();

-- ---------------------------------------------------------------------------
-- Access control: service role writes; active staff may read; anon denied.
-- ---------------------------------------------------------------------------
alter table public.legacy_migration_runs enable row level security;
alter table public.legacy_migration_runs force row level security;
alter table public.legacy_migration_records enable row level security;
alter table public.legacy_migration_records force row level security;

revoke all on table public.legacy_migration_runs from anon, authenticated;
revoke all on table public.legacy_migration_records from anon, authenticated;
grant select on table public.legacy_migration_runs to authenticated;
grant select on table public.legacy_migration_records to authenticated;

drop policy if exists legacy_migration_runs_staff_select on public.legacy_migration_runs;
create policy legacy_migration_runs_staff_select
  on public.legacy_migration_runs for select
  to authenticated
  using (public.is_staff());

drop policy if exists legacy_migration_records_staff_select on public.legacy_migration_records;
create policy legacy_migration_records_staff_select
  on public.legacy_migration_records for select
  to authenticated
  using (public.is_staff());

grant select, insert, update, delete on table public.legacy_migration_runs to service_role;
grant select, insert, update, delete on table public.legacy_migration_records to service_role;
