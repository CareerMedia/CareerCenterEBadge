-- Phase 4 correction: PostgreSQL regular expressions cap bounded repetition at
-- 255, so the original `{1,256}` bound in legacy_migration_records_source_key_safe
-- failed at evaluation time for every insert. Enforce the same character set and
-- length limit without a bounded repetition. Additive; app_schema_meta unchanged.

alter table public.legacy_migration_records
  drop constraint if exists legacy_migration_records_source_key_safe;

alter table public.legacy_migration_records
  add constraint legacy_migration_records_source_key_safe
  check (length(source_key) between 1 and 256 and source_key ~ '^[A-Za-z0-9._:/-]+$');
