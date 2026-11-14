-- Migration 029: Reproducible configuration for the 'policy-documents' Storage bucket.
-- No earlier migration manages the bucket, so its settings depended on how each environment was set
-- up (the local stack had a private bucket with a 20 MiB limit and no MIME restriction). The upload
-- route accepts only PDF and DOCX files of at most 4 MiB, validated on the server from the file bytes;
-- this migration makes Storage enforce the same limits as an additional layer:
--   * public = false;
--   * file_size_limit = 4194304 bytes (4 MiB), equal to POLICY_DOCUMENT_MAX_BYTES in
--     lib/uploads/policy-document-upload-limits.ts;
--   * allowed_mime_types = application/pdf and the DOCX type, the two types the route stores.
-- The bucket is created if it does not exist, otherwise only those three settings change.
--
-- Unchanged: every object in the bucket (Storage applies these limits to new uploads only, so
-- existing objects, including any larger than 4 MiB, stay readable), the bucket's id, name, owner and
-- other columns, every other bucket, all storage.objects policies (including the 027 company-bound
-- read policy; no client write policy is created), all application tables, grants and the service
-- role. Server-side validation in the upload route remains authoritative.
-- Rollback: supabase/rollbacks/029_*.rollback.sql.

-- 0. Refuse unless Storage exists and the bucket's policies are in their post-027 state.

do $$
begin
  if to_regclass('storage.buckets') is null then
    raise exception 'migration_029_refused: storage.buckets does not exist';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects' and cmd = 'SELECT' and permissive = 'PERMISSIVE'
      and policyname = 'Policy documents: members read company-bound paths'
  ) then
    raise exception 'migration_029_refused: policy-documents Storage read policy from migration 027 is missing';
  end if;
  if exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname = 'Policy documents: admins can write own-company documents'
  ) then
    raise exception 'migration_029_refused: the policy-documents Storage write policy removed by migration 026 is present';
  end if;
  if exists (select 1 from storage.buckets where name = 'policy-documents' and id <> 'policy-documents') then
    raise exception 'migration_029_refused: another bucket already uses the name policy-documents';
  end if;
end $$;

-- 1. Create the bucket, or update only its access and upload limits.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'policy-documents',
  'policy-documents',
  false,
  4194304,
  array['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']::text[]
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types,
    updated_at = now();

-- 2. Confirm the stored configuration.

do $$
begin
  if not exists (
    select 1 from storage.buckets
    where id = 'policy-documents'
      and name = 'policy-documents'
      and public is false
      and file_size_limit = 4194304
      and allowed_mime_types = array['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']::text[]
  ) then
    raise exception 'migration_029_failed: the policy-documents bucket does not have the intended configuration';
  end if;
end $$;
