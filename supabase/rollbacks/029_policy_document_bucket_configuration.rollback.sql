-- ROLLBACK for migration 029_policy_document_bucket_configuration.sql. NOT a migration: run manually
-- only, for example: psql -v ON_ERROR_STOP=1 -f 029_policy_document_bucket_configuration.rollback.sql
--
-- WARNING: this rollback removes the Storage-level upload limits on the 'policy-documents' bucket.
-- The upload route still accepts only PDF and DOCX files of at most 4 MiB, but Storage itself would
-- again accept any file type and any size up to the project's global limit from any service-role
-- writer. Use only to recover from a defect in 029, and reapply a corrected version promptly.
--
-- The settings before 029 differed between environments and were never recorded by a migration, so
-- they cannot be restored exactly. This rollback clears file_size_limit and allowed_mime_types (no
-- bucket-level limits) and keeps the bucket private. The bucket itself, its objects, its other
-- columns, every other bucket and every policy are left unchanged.

begin;

-- 0. Refuse unless 029's configuration is present.

do $$
begin
  if not exists (
    select 1 from storage.buckets
    where id = 'policy-documents'
      and public is false
      and file_size_limit = 4194304
      and allowed_mime_types = array['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']::text[]
  ) then
    raise exception 'rollback_029_refused: migration 029 is not applied';
  end if;
end $$;

-- 1. Remove the bucket-level limits; the bucket stays private.

update storage.buckets
set file_size_limit = null,
    allowed_mime_types = null,
    updated_at = now()
where id = 'policy-documents';

commit;
