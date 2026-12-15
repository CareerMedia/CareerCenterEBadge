-- Phase 2: core relational schema for credentials platform foundation.
-- Designed from V1 store/site-generator/credential-utils field inventory.
-- Does not migrate production data.

-- ---------------------------------------------------------------------------
-- Staff profiles (Supabase Auth linkage; no login UI in Phase 2)
-- ---------------------------------------------------------------------------
create table public.staff_profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  display_name text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint staff_profiles_email_nonempty check (length(trim(email)) > 0),
  constraint staff_profiles_display_name_nonempty check (length(trim(display_name)) > 0)
);

create unique index staff_profiles_email_lower_uidx
  on public.staff_profiles (lower(email));

comment on table public.staff_profiles is
  'Invitation-only staff. id mirrors auth.users. Recipients never appear here.';

-- ---------------------------------------------------------------------------
-- Recipients (no Auth accounts; email uniqueness NOT enforced)
-- ---------------------------------------------------------------------------
create table public.recipients (
  id uuid primary key default gen_random_uuid(),
  display_name text not null,
  email_original text,
  email_normalized text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint recipients_display_name_nonempty check (length(trim(display_name)) > 0),
  constraint recipients_email_normalized_lower
    check (email_normalized is null or email_normalized = lower(email_normalized))
);

create index recipients_email_normalized_idx
  on public.recipients (email_normalized)
  where email_normalized is not null;

comment on table public.recipients is
  'Recipient directory without user accounts. Email is not a unique identity key; migration must not silent-merge on email alone.';

-- ---------------------------------------------------------------------------
-- Assets metadata (object bytes live in Storage buckets)
-- ---------------------------------------------------------------------------
create table public.assets (
  id uuid primary key default gen_random_uuid(),
  bucket text not null check (bucket in ('public-assets', 'private-assets')),
  object_path text not null,
  mime_type text not null,
  byte_size bigint not null check (byte_size >= 0),
  content_hash text,
  original_filename text,
  created_by_staff_id uuid references public.staff_profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  constraint assets_object_path_safe check (
    object_path ~ '^[a-zA-Z0-9][a-zA-Z0-9._/-]*$'
    and position('..' in object_path) = 0
  ),
  constraint assets_bucket_path_unique unique (bucket, object_path)
);

create index assets_content_hash_idx on public.assets (content_hash)
  where content_hash is not null;

comment on table public.assets is
  'Metadata for Storage objects. Historical artwork referenced by published versions must not be deleted casually.';

-- ---------------------------------------------------------------------------
-- Certificate layouts (reusable coordinate/font configuration)
-- ---------------------------------------------------------------------------
create table public.certificate_layouts (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  background_asset_id uuid references public.assets (id) on delete restrict,
  config jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint certificate_layouts_name_nonempty check (length(trim(name)) > 0),
  constraint certificate_layouts_config_object check (jsonb_typeof(config) = 'object')
);

comment on table public.certificate_layouts is
  'Certificate visual layout (coords, fonts, colors). PDFs are generated on demand; not stored per credential.';

-- ---------------------------------------------------------------------------
-- Badge templates + immutable published versions
-- ---------------------------------------------------------------------------
create table public.badge_templates (
  id text primary key,
  title text not null,
  status text not null default 'draft'
    check (status in ('draft', 'published', 'archived')),
  current_published_version_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint badge_templates_id_safe check (id ~ '^[a-z0-9][a-z0-9_-]*$'),
  constraint badge_templates_title_nonempty check (length(trim(title)) > 0)
);

create table public.badge_template_versions (
  id uuid primary key default gen_random_uuid(),
  template_id text not null references public.badge_templates (id) on delete restrict,
  version_number integer not null check (version_number >= 1),
  is_published boolean not null default false,
  snapshot jsonb not null,
  artwork_asset_id uuid references public.assets (id) on delete restrict,
  certificate_layout_id uuid references public.certificate_layouts (id) on delete restrict,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  constraint badge_template_versions_unique unique (template_id, version_number),
  constraint badge_template_versions_snapshot_object check (jsonb_typeof(snapshot) = 'object'),
  constraint badge_template_versions_published_consistency check (
    (is_published = false and published_at is null)
    or (is_published = true and published_at is not null)
  )
);

alter table public.badge_templates
  add constraint badge_templates_current_version_fk
  foreign key (current_published_version_id)
  references public.badge_template_versions (id)
  on delete restrict;

create index badge_template_versions_template_id_idx
  on public.badge_template_versions (template_id);

comment on table public.badge_template_versions is
  'Published versions are immutable. Issued credentials reference these rows and retain issue-time snapshots.';

-- ---------------------------------------------------------------------------
-- Credentials (preserve V1 id/slug/issuance semantics)
-- ---------------------------------------------------------------------------
create table public.credentials (
  id text primary key,
  slug text not null,
  recipient_id uuid references public.recipients (id) on delete restrict,
  recipient_snapshot jsonb not null,
  template_id text not null references public.badge_templates (id) on delete restrict,
  template_version_id uuid not null references public.badge_template_versions (id) on delete restrict,
  template_snapshot jsonb not null,
  status text not null default 'valid'
    check (status in ('valid', 'revoked', 'invalid', 'identifier_reserved')),
  never_expires boolean not null default true,
  issuance_source text
    check (issuance_source is null or issuance_source in ('admin', 'public', 'bulk', 'migration')),
  verification_hash text,
  issue_date date not null,
  issued_at timestamptz not null default now(),
  public_path text not null,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint credentials_id_format check (id ~ '^[A-Z][A-Z0-9]*-[0-9]{8}-[0-9]{4}$'),
  constraint credentials_slug_format check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  constraint credentials_slug_unique unique (slug),
  constraint credentials_recipient_snapshot_object check (jsonb_typeof(recipient_snapshot) = 'object'),
  constraint credentials_template_snapshot_object check (jsonb_typeof(template_snapshot) = 'object'),
  constraint credentials_public_path_format check (public_path ~ '^/badges/[a-z0-9][a-z0-9-]*/$'),
  constraint credentials_deleted_status check (
    (deleted_at is null and status <> 'identifier_reserved')
    or (deleted_at is not null and status = 'identifier_reserved')
  )
);

create index credentials_recipient_id_idx on public.credentials (recipient_id);
create index credentials_template_version_id_idx on public.credentials (template_version_id);
create index credentials_issue_date_idx on public.credentials (issue_date);
create index credentials_status_idx on public.credentials (status);

comment on table public.credentials is
  'Issued credentials. Primary key is the original V1 credential id (PREFIX-YYYYMMDD-####). Soft-deleted IDs remain reserved.';

comment on column public.credentials.recipient_snapshot is
  'Issue-time recipient fields (display name, original email, etc.) for historical fidelity.';

comment on column public.credentials.template_snapshot is
  'Issue-time template/issuer/criteria fields. Survives later template edits.';

-- ---------------------------------------------------------------------------
-- Portable credential artifacts (details / open-badge / credential JSON)
-- ---------------------------------------------------------------------------
create table public.credential_artifacts (
  id uuid primary key default gen_random_uuid(),
  credential_id text not null references public.credentials (id) on delete cascade,
  artifact_kind text not null
    check (artifact_kind in ('details_json', 'open_badge_json', 'credential_json')),
  content jsonb not null,
  content_hash text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint credential_artifacts_unique unique (credential_id, artifact_kind),
  constraint credential_artifacts_content_object check (jsonb_typeof(content) = 'object')
);

comment on table public.credential_artifacts is
  'Stores or reconstructs V1 portable artifacts under docs/badges/<slug>/. Email must never appear in public artifact content.';

-- ---------------------------------------------------------------------------
-- App settings (non-secret configuration only)
-- ---------------------------------------------------------------------------
create table public.app_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by_staff_id uuid references public.staff_profiles (id) on delete set null,
  constraint app_settings_key_safe check (key ~ '^[a-z][a-z0-9_]*$'),
  constraint app_settings_value_object_or_array check (
    jsonb_typeof(value) in ('object', 'array', 'string', 'number', 'boolean')
  ),
  constraint app_settings_no_secret_keys check (
    key !~* '(password|secret|token|api_key|private|database_url|connection_string)'
  )
);

comment on table public.app_settings is
  'Non-secret application settings. Provider API keys remain in host environment variables.';

-- ---------------------------------------------------------------------------
-- Audit logs
-- ---------------------------------------------------------------------------
create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor_staff_id uuid references public.staff_profiles (id) on delete set null,
  action text not null,
  entity_type text,
  entity_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint audit_logs_action_nonempty check (length(trim(action)) > 0),
  constraint audit_logs_metadata_object check (jsonb_typeof(metadata) = 'object')
);

create index audit_logs_created_at_idx on public.audit_logs (created_at desc);
create index audit_logs_actor_staff_id_idx on public.audit_logs (actor_staff_id);
create index audit_logs_entity_idx on public.audit_logs (entity_type, entity_id);

comment on table public.audit_logs is
  'Append-oriented staff audit trail for future credential and admin mutations.';

-- ---------------------------------------------------------------------------
-- Immutability / integrity triggers
-- ---------------------------------------------------------------------------
create or replace function public.prevent_published_template_version_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    if old.is_published then
      if new.snapshot is distinct from old.snapshot
        or new.artwork_asset_id is distinct from old.artwork_asset_id
        or new.certificate_layout_id is distinct from old.certificate_layout_id
        or new.template_id is distinct from old.template_id
        or new.version_number is distinct from old.version_number
        or new.is_published is distinct from old.is_published
        or new.published_at is distinct from old.published_at then
        raise exception 'Published badge_template_versions rows are immutable';
      end if;
    end if;
    return new;
  elsif tg_op = 'DELETE' then
    if old.is_published then
      raise exception 'Published badge_template_versions rows cannot be deleted';
    end if;
    if exists (
      select 1 from public.credentials c where c.template_version_id = old.id
    ) then
      raise exception 'badge_template_versions referenced by credentials cannot be deleted';
    end if;
    return old;
  end if;
  return null;
end;
$$;

create trigger badge_template_versions_immutable_trg
  before update or delete on public.badge_template_versions
  for each row
  execute function public.prevent_published_template_version_mutation();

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
  return new;
end;
$$;

create trigger credentials_immutable_identity_trg
  before update on public.credentials
  for each row
  execute function public.prevent_credential_id_slug_mutation();

create or replace function public.prevent_referenced_certificate_layout_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    if exists (
      select 1
      from public.badge_template_versions v
      where v.certificate_layout_id = old.id
        and v.is_published = true
    ) then
      if new.config is distinct from old.config
        or new.background_asset_id is distinct from old.background_asset_id
        or new.name is distinct from old.name then
        raise exception 'certificate_layouts referenced by published template versions are immutable';
      end if;
    end if;
    return new;
  elsif tg_op = 'DELETE' then
    if exists (
      select 1
      from public.badge_template_versions v
      where v.certificate_layout_id = old.id
    ) then
      raise exception 'certificate_layouts referenced by badge_template_versions cannot be deleted';
    end if;
    return old;
  end if;
  return null;
end;
$$;

create trigger certificate_layouts_published_immutable_trg
  before update or delete on public.certificate_layouts
  for each row
  execute function public.prevent_referenced_certificate_layout_mutation();

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger staff_profiles_touch_trg
  before update on public.staff_profiles
  for each row execute function public.touch_updated_at();

create trigger recipients_touch_trg
  before update on public.recipients
  for each row execute function public.touch_updated_at();

create trigger badge_templates_touch_trg
  before update on public.badge_templates
  for each row execute function public.touch_updated_at();

create trigger certificate_layouts_touch_trg
  before update on public.certificate_layouts
  for each row execute function public.touch_updated_at();

create trigger credentials_touch_trg
  before update on public.credentials
  for each row execute function public.touch_updated_at();

create trigger credential_artifacts_touch_trg
  before update on public.credential_artifacts
  for each row execute function public.touch_updated_at();

create trigger app_settings_touch_trg
  before update on public.app_settings
  for each row execute function public.touch_updated_at();
