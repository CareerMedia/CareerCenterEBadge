-- Phase 2: staff authorization helper, RLS, and privilege hardening.

create or replace function public.is_staff()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.staff_profiles sp
    where sp.id = auth.uid()
      and sp.is_active = true
  );
$$;

comment on function public.is_staff() is
  'True only when auth.uid() maps to an active staff_profiles row. authenticated alone is insufficient.';

revoke all on function public.is_staff() from public;
grant execute on function public.is_staff() to authenticated;
grant execute on function public.is_staff() to service_role;

-- Migration history table may be created by the guarded migrator before SQL files run.
create table if not exists public.app_migration_history (
  version text primary key,
  filename text not null,
  applied_at timestamptz not null default now()
);

alter table public.app_migration_history enable row level security;
alter table public.app_migration_history force row level security;
revoke all on table public.app_migration_history from anon, authenticated;
grant select on table public.app_migration_history to authenticated;

create policy app_migration_history_staff_select
  on public.app_migration_history for select
  to authenticated
  using (public.is_staff());

-- Enable RLS on all application tables
alter table public.app_schema_meta enable row level security;
alter table public.staff_profiles enable row level security;
alter table public.recipients enable row level security;
alter table public.assets enable row level security;
alter table public.certificate_layouts enable row level security;
alter table public.badge_templates enable row level security;
alter table public.badge_template_versions enable row level security;
alter table public.credentials enable row level security;
alter table public.credential_artifacts enable row level security;
alter table public.app_settings enable row level security;
alter table public.audit_logs enable row level security;

-- Force RLS for table owners as well (defense in depth on Supabase)
alter table public.app_schema_meta force row level security;
alter table public.staff_profiles force row level security;
alter table public.recipients force row level security;
alter table public.assets force row level security;
alter table public.certificate_layouts force row level security;
alter table public.badge_templates force row level security;
alter table public.badge_template_versions force row level security;
alter table public.credentials force row level security;
alter table public.credential_artifacts force row level security;
alter table public.app_settings force row level security;
alter table public.audit_logs force row level security;

-- Revoke broad defaults from anon/authenticated; re-grant narrowly
revoke all on table public.app_schema_meta from anon, authenticated;
revoke all on table public.staff_profiles from anon, authenticated;
revoke all on table public.recipients from anon, authenticated;
revoke all on table public.assets from anon, authenticated;
revoke all on table public.certificate_layouts from anon, authenticated;
revoke all on table public.badge_templates from anon, authenticated;
revoke all on table public.badge_template_versions from anon, authenticated;
revoke all on table public.credentials from anon, authenticated;
revoke all on table public.credential_artifacts from anon, authenticated;
revoke all on table public.app_settings from anon, authenticated;
revoke all on table public.audit_logs from anon, authenticated;

grant select on table public.app_schema_meta to authenticated;
grant select, update on table public.staff_profiles to authenticated;
grant select, insert, update on table public.recipients to authenticated;
grant select, insert, update on table public.assets to authenticated;
grant select, insert, update on table public.certificate_layouts to authenticated;
grant select, insert, update on table public.badge_templates to authenticated;
grant select, insert, update on table public.badge_template_versions to authenticated;
grant select, insert, update on table public.credentials to authenticated;
grant select, insert, update on table public.credential_artifacts to authenticated;
grant select, insert, update on table public.app_settings to authenticated;
grant select, insert on table public.audit_logs to authenticated;

-- No anon table privileges (explicit deny via revoke + no grants)

-- Policies: staff-only. Anon has zero policies => denied.
create policy app_schema_meta_staff_select
  on public.app_schema_meta for select
  to authenticated
  using (public.is_staff());

create policy staff_profiles_self_or_staff_select
  on public.staff_profiles for select
  to authenticated
  using (public.is_staff() or id = auth.uid());

create policy staff_profiles_staff_update
  on public.staff_profiles for update
  to authenticated
  using (public.is_staff())
  with check (public.is_staff());

create policy recipients_staff_all
  on public.recipients for all
  to authenticated
  using (public.is_staff())
  with check (public.is_staff());

create policy assets_staff_all
  on public.assets for all
  to authenticated
  using (public.is_staff())
  with check (public.is_staff());

create policy certificate_layouts_staff_all
  on public.certificate_layouts for all
  to authenticated
  using (public.is_staff())
  with check (public.is_staff());

create policy badge_templates_staff_all
  on public.badge_templates for all
  to authenticated
  using (public.is_staff())
  with check (public.is_staff());

create policy badge_template_versions_staff_all
  on public.badge_template_versions for all
  to authenticated
  using (public.is_staff())
  with check (public.is_staff());

create policy credentials_staff_all
  on public.credentials for all
  to authenticated
  using (public.is_staff())
  with check (public.is_staff());

create policy credential_artifacts_staff_all
  on public.credential_artifacts for all
  to authenticated
  using (public.is_staff())
  with check (public.is_staff());

create policy app_settings_staff_all
  on public.app_settings for all
  to authenticated
  using (public.is_staff())
  with check (public.is_staff());

create policy audit_logs_staff_select
  on public.audit_logs for select
  to authenticated
  using (public.is_staff());

create policy audit_logs_staff_insert
  on public.audit_logs for insert
  to authenticated
  with check (public.is_staff());

-- service_role bypasses RLS in Supabase; no broad anon policies on purpose.
-- Public credential verification APIs are deferred to a later phase and must
-- use explicitly approved columns only (never recipient email).
