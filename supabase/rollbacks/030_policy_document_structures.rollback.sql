-- ROLLBACK for migration 030_policy_document_structures.sql. NOT a migration: run manually only, for
-- example: psql -v ON_ERROR_STOP=1 -f 030_policy_document_structures.rollback.sql
--
-- Revert the application code that writes extraction metadata and structures FIRST: once the columns
-- are gone, any write that still sends them fails, and extraction would mark documents failed.
--
-- WARNING: this rollback permanently deletes
--   * every row of public.policy_document_structures (all persisted document structures), and
--   * the extraction_version, text_sha256 and parser_versions values of every policy document, so
--     version 2 documents can no longer be told apart from earlier ones.
-- Both can only be recreated by extracting the documents again.
--
-- Removes exactly the objects migration 030 created: the policy_document_structures table (with its
-- policies, grants, constraints and foreign key), the two hash triggers and their function, the six
-- policy_documents constraints and the three metadata columns.
-- Keeps: every policy_documents row, extracted_text, page_count (column, values and nullability, as
-- before 030), all other columns, policies and grants, Storage objects, AI jobs, generated content
-- and every other table.

begin;

-- 0. Refuse unless migration 030 is fully applied.

do $$
begin
  if to_regclass('public.policy_document_structures') is null
    or to_regprocedure('public.verify_policy_document_text_sha256()') is null
    or (select count(*) from pg_catalog.pg_attribute a
        where a.attrelid = 'public.policy_documents'::regclass and not a.attisdropped
          and a.attname in ('extraction_version', 'text_sha256', 'parser_versions')) <> 3
    or (select count(*) from pg_catalog.pg_constraint
        where conrelid = 'public.policy_documents'::regclass
          and conname in ('policy_documents_id_company_text_sha256_key', 'policy_documents_extraction_metadata_check',
                          'policy_documents_extraction_version_check', 'policy_documents_text_sha256_format_check',
                          'policy_documents_parser_versions_check', 'policy_documents_page_count_check')) <> 6
    or (select count(*) from pg_catalog.pg_trigger
        where tgrelid = 'public.policy_documents'::regclass and not tgisinternal
          and tgname in ('verify_policy_document_text_sha256_insert', 'verify_policy_document_text_sha256_update')) <> 2 then
    raise exception 'rollback_030_refused: migration 030 is not (fully) applied';
  end if;

  -- Nothing but migration 030's own foreign key may depend on the composite unique constraint.
  if exists (
    select 1 from pg_catalog.pg_constraint
    where contype = 'f'
      and confrelid = 'public.policy_documents'::regclass
      and conrelid <> 'public.policy_document_structures'::regclass
      and conindid = (select conindid from pg_catalog.pg_constraint
                      where conrelid = 'public.policy_documents'::regclass
                        and conname = 'policy_documents_id_company_text_sha256_key')
  ) then
    raise exception 'rollback_030_refused: another table references policy_documents (id, company_id, text_sha256)';
  end if;
end $$;

-- 1. The structures table first: it holds the foreign key that depends on the unique constraint.
-- Its policies, grants, constraints and indexes go with it.

drop table public.policy_document_structures;

-- 2. The hash triggers and their function.

drop trigger verify_policy_document_text_sha256_insert on public.policy_documents;
drop trigger verify_policy_document_text_sha256_update on public.policy_documents;
drop function public.verify_policy_document_text_sha256();

-- 3. The policy_documents constraints added by 030 (page_count keeps its values; only the check goes).

alter table public.policy_documents
  drop constraint policy_documents_id_company_text_sha256_key,
  drop constraint policy_documents_extraction_metadata_check,
  drop constraint policy_documents_extraction_version_check,
  drop constraint policy_documents_text_sha256_format_check,
  drop constraint policy_documents_parser_versions_check,
  drop constraint policy_documents_page_count_check;

-- 4. The extraction metadata columns.

alter table public.policy_documents
  drop column extraction_version,
  drop column text_sha256,
  drop column parser_versions;

commit;
