-- Phase 3: ensure service_role retains DML on application tables.
-- PostgREST service-role operations require GRANTs even though RLS is bypassed.

grant select, insert, update, delete on table public.app_schema_meta to service_role;
grant select, insert, update, delete on table public.app_migration_history to service_role;
grant select, insert, update, delete on table public.staff_profiles to service_role;
grant select, insert, update, delete on table public.recipients to service_role;
grant select, insert, update, delete on table public.assets to service_role;
grant select, insert, update, delete on table public.certificate_layouts to service_role;
grant select, insert, update, delete on table public.badge_templates to service_role;
grant select, insert, update, delete on table public.badge_template_versions to service_role;
grant select, insert, update, delete on table public.credentials to service_role;
grant select, insert, update, delete on table public.credential_artifacts to service_role;
grant select, insert, update, delete on table public.app_settings to service_role;
grant select, insert, update, delete on table public.audit_logs to service_role;

grant usage, select on all sequences in schema public to service_role;
