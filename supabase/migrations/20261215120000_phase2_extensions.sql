-- Phase 2: extensions and schema metadata
-- Target: staging Supabase only. No production execution authorized in Phase 2.

create extension if not exists "pgcrypto";

create table if not exists public.app_schema_meta (
  singleton boolean primary key default true check (singleton),
  phase integer not null check (phase >= 2),
  schema_version text not null,
  applied_at timestamptz not null default now()
);

comment on table public.app_schema_meta is
  'Singleton schema version marker used by V2 readiness checks. Not a business table.';

insert into public.app_schema_meta (singleton, phase, schema_version)
values (true, 2, 'phase2-20261215')
on conflict (singleton) do update
set
  phase = excluded.phase,
  schema_version = excluded.schema_version,
  applied_at = now();
