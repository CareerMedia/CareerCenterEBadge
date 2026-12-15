-- Phase 2: Storage buckets and object policies.
-- public-assets: published artwork/branding only (no recipient PII).
-- private-assets: drafts, imports, administrative files.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values
  (
    'public-assets',
    'public-assets',
    true,
    5242880,
    array['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml']::text[]
  ),
  (
    'private-assets',
    'private-assets',
    false,
    10485760,
    array[
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/svg+xml',
      'application/json',
      'text/csv',
      'text/plain'
    ]::text[]
  )
on conflict (id) do update
set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- Storage RLS policies (storage.objects already has RLS enabled in Supabase)
drop policy if exists public_assets_anon_read on storage.objects;
drop policy if exists public_assets_staff_write on storage.objects;
drop policy if exists private_assets_staff_read on storage.objects;
drop policy if exists private_assets_staff_write on storage.objects;

-- Anonymous may read only public-assets objects
create policy public_assets_anon_read
  on storage.objects for select
  to anon, authenticated
  using (bucket_id = 'public-assets');

-- Only active staff may write public-assets
create policy public_assets_staff_write
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'public-assets' and public.is_staff());

create policy public_assets_staff_update
  on storage.objects for update
  to authenticated
  using (bucket_id = 'public-assets' and public.is_staff())
  with check (bucket_id = 'public-assets' and public.is_staff());

create policy public_assets_staff_delete
  on storage.objects for delete
  to authenticated
  using (bucket_id = 'public-assets' and public.is_staff());

-- Private assets: staff read/write only; anon denied
create policy private_assets_staff_read
  on storage.objects for select
  to authenticated
  using (bucket_id = 'private-assets' and public.is_staff());

create policy private_assets_staff_insert
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'private-assets' and public.is_staff());

create policy private_assets_staff_update
  on storage.objects for update
  to authenticated
  using (bucket_id = 'private-assets' and public.is_staff())
  with check (bucket_id = 'private-assets' and public.is_staff());

create policy private_assets_staff_delete
  on storage.objects for delete
  to authenticated
  using (bucket_id = 'private-assets' and public.is_staff());
