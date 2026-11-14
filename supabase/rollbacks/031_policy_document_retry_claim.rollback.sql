-- ROLLBACK for migration 031_policy_document_retry_claim.sql. NOT a migration: run manually only, for
-- example: psql -v ON_ERROR_STOP=1 -f 031_policy_document_retry_claim.rollback.sql
--
-- WARNING: revert the manual retry implementation (R4b/R4c: the retry service, route and button, and
-- any code that reads or writes processing_started_at) BEFORE running this rollback. Once the
-- function and column are gone, every retry call and every write that sends processing_started_at
-- fails.
--
-- Removes exactly what migration 031 created: public.claim_policy_document_extraction(uuid, uuid, uuid)
-- and the policy_documents.processing_started_at column (its values are discarded; they only record
-- when a retry attempt began). Keeps every policy_documents row and every other column and value
-- (processing_status, created_at, extracted_text, extraction metadata), migrations 001-030 and their
-- objects, all policies and grants, Storage objects, AI jobs and generated content.

begin;

-- 0. Refuse unless migration 031 is fully applied.

do $$
begin
  if to_regprocedure('public.claim_policy_document_extraction(uuid, uuid, uuid)') is null
    or not exists (select 1 from pg_catalog.pg_attribute a
        where a.attrelid = 'public.policy_documents'::regclass and not a.attisdropped and a.attname = 'processing_started_at') then
    raise exception 'rollback_031_refused: migration 031 is not (fully) applied';
  end if;

  -- Nothing but migration 031's function may depend on the column.
  if exists (
    select 1 from pg_catalog.pg_depend dep
    join pg_catalog.pg_attribute a on a.attrelid = dep.refobjid and a.attnum = dep.refobjsubid
    where dep.refobjid = 'public.policy_documents'::regclass and a.attname = 'processing_started_at'
      and dep.deptype = 'n'
  ) then
    raise exception 'rollback_031_refused: another object depends on policy_documents.processing_started_at';
  end if;
end $$;

-- 1. The claim function first (it uses the column).

drop function public.claim_policy_document_extraction(uuid, uuid, uuid);

-- 2. The column.

alter table public.policy_documents drop column processing_started_at;

commit;
