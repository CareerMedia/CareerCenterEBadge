-- Phase 3: staff lifecycle fields, authorization hardening, last-active protection.
-- Does not modify previously applied Phase 2 migration files.

-- ---------------------------------------------------------------------------
-- Staff lifecycle columns
-- ---------------------------------------------------------------------------
alter table public.staff_profiles
  add column if not exists status text;

update public.staff_profiles
set status = case when is_active then 'active' else 'disabled' end
where status is null;

alter table public.staff_profiles
  alter column status set default 'invited';

alter table public.staff_profiles
  alter column status set not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'staff_profiles_status_check'
      and conrelid = 'public.staff_profiles'::regclass
  ) then
    alter table public.staff_profiles
      add constraint staff_profiles_status_check
      check (status in ('invited', 'active', 'disabled'));
  end if;
end $$;

alter table public.staff_profiles
  add column if not exists invited_at timestamptz;

alter table public.staff_profiles
  add column if not exists invited_by uuid references public.staff_profiles (id) on delete set null;

alter table public.staff_profiles
  add column if not exists activated_at timestamptz;

alter table public.staff_profiles
  add column if not exists disabled_at timestamptz;

alter table public.staff_profiles
  add column if not exists last_sign_in_at timestamptz;

create index if not exists staff_profiles_status_idx on public.staff_profiles (status);
create index if not exists staff_profiles_display_name_idx on public.staff_profiles (lower(display_name));

comment on column public.staff_profiles.status is
  'invited | active | disabled. Application access requires status=active. is_active mirrors active for Phase 2 compatibility.';

-- Keep is_active synchronized with status for existing is_staff() callers during transition.
create or replace function public.sync_staff_is_active()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.is_active := (new.status = 'active');
  if new.status = 'active' and new.activated_at is null then
    new.activated_at := now();
  end if;
  if new.status = 'disabled' then
    new.disabled_at := coalesce(new.disabled_at, now());
  else
    new.disabled_at := null;
  end if;
  if new.status = 'invited' and new.invited_at is null then
    new.invited_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists staff_profiles_sync_is_active_trg on public.staff_profiles;
create trigger staff_profiles_sync_is_active_trg
  before insert or update of status on public.staff_profiles
  for each row
  execute function public.sync_staff_is_active();

-- Backfill sync for existing rows
update public.staff_profiles set status = status;

-- ---------------------------------------------------------------------------
-- Authorization helper: active staff only
-- ---------------------------------------------------------------------------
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
      and sp.status = 'active'
      and sp.is_active = true
  );
$$;

comment on function public.is_staff() is
  'True only when auth.uid() maps to an active (status=active) staff_profiles row.';

revoke all on function public.is_staff() from public;
grant execute on function public.is_staff() to authenticated;
grant execute on function public.is_staff() to service_role;

-- ---------------------------------------------------------------------------
-- Prevent last active staff deactivation (DB-level concurrency safety)
-- ---------------------------------------------------------------------------
create or replace function public.prevent_last_active_staff_lockout()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  remaining integer;
begin
  if tg_op = 'UPDATE'
     and old.status = 'active'
     and new.status is distinct from 'active' then
    select count(*)::integer into remaining
    from public.staff_profiles
    where status = 'active'
      and id is distinct from old.id;

    if remaining < 1 then
      raise exception 'Cannot deactivate or demote the last active staff account'
        using errcode = 'P0001';
    end if;
  end if;

  if tg_op = 'DELETE' and old.status = 'active' then
    select count(*)::integer into remaining
    from public.staff_profiles
    where status = 'active'
      and id is distinct from old.id;

    if remaining < 1 then
      raise exception 'Cannot delete the last active staff account'
        using errcode = 'P0001';
    end if;
  end if;

  return coalesce(new, old);
end;
$$;

drop trigger if exists staff_profiles_last_active_trg on public.staff_profiles;
create trigger staff_profiles_last_active_trg
  before update or delete on public.staff_profiles
  for each row
  execute function public.prevent_last_active_staff_lockout();

-- ---------------------------------------------------------------------------
-- Status elevation guard: only service_role may change status / is_active.
-- Authenticated staff may update non-privilege fields (e.g. display_name).
-- ---------------------------------------------------------------------------
create or replace function public.guard_staff_privilege_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    if (
      new.status is distinct from old.status
      or new.is_active is distinct from old.is_active
      or new.invited_by is distinct from old.invited_by
    ) and coalesce(auth.role(), '') is distinct from 'service_role' then
      raise exception 'Staff privilege fields can only be changed by the service role'
        using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists staff_profiles_guard_privilege_trg on public.staff_profiles;
create trigger staff_profiles_guard_privilege_trg
  before update on public.staff_profiles
  for each row
  execute function public.guard_staff_privilege_mutation();

drop policy if exists staff_profiles_staff_update on public.staff_profiles;

create policy staff_profiles_staff_update
  on public.staff_profiles
  for update
  to authenticated
  using (public.is_staff())
  with check (public.is_staff());

-- Explicitly deny INSERT/DELETE for authenticated (service role only)
revoke insert, delete on table public.staff_profiles from authenticated;

comment on table public.staff_profiles is
  'Invitation-only staff. Auth users without an active staff_profiles row have no application access.';
