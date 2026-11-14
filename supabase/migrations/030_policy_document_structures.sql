-- Migration 030: Policy document structure persistence (Phase 8, Gate 2c, architecture A').
-- Version 2 extraction (services/ai/document-extraction-v2.ts) produces canonical text, its SHA-256,
-- parser versions, a verified PDF page count and a deterministic G2a document structure
-- (services/ai/document-structure.service.ts). Nothing persisted that metadata or the structure yet.
--
-- After this migration:
--   * public.policy_documents has three nullable extraction metadata columns: extraction_version
--     (null or 2), text_sha256 (null or 64 lowercase hex characters) and parser_versions (null or a
--     JSON object). They are all null (legacy and version 1 documents, never backfilled) or all set
--     together with extracted_text. page_count is reused (null or >= 1).
--   * a trigger refuses any text_sha256 that is not the SHA-256 of the UTF-8 extracted_text. It runs
--     only when text_sha256 is set and the text or the hash changes, so status-only updates are not
--     hashed. Offsets and lengths are UTF-16 based and are never checked in SQL.
--   * public.policy_document_structures holds one row per document: the complete G2a structure as
--     JSONB ("ready"), or a failure code ("failed"). Its composite foreign key
--     (policy_document_id, company_id, text_sha256) binds every row to its document, that document's
--     company and the document's current text hash. Deleting the document deletes the row; changing
--     the text (and so the hash) of a document that has a structure is refused.
--   * structures are written only by server-side services with the service role. Active company
--     admins may read their company's structures; employees, anon and PUBLIC cannot.
--
-- Privileges: Supabase's default privileges give anon, authenticated and service_role every
-- privilege on new tables (on PostgreSQL 17 including MAINTAIN) and EXECUTE on new functions. This
-- migration revokes ALL (which includes MAINTAIN on PostgreSQL 17, so no version branch is needed)
-- and grants exactly: authenticated SELECT; service_role SELECT, INSERT, UPDATE, DELETE. Privileges
-- are checked with aclexplode, because information_schema.role_table_grants does not report MAINTAIN.
--
-- Unchanged: every existing policy_documents row and value (including page_count), its policies and
-- grants (employee read access is not changed here), Storage, all other tables and the service role.
-- Rollback: supabase/rollbacks/030_policy_document_structures.rollback.sql.

-- 0. Refuse unless the schema is in the expected post-029 state. Nothing is repaired silently.

do $$
declare
  v_api_roles oid[];
begin
  if to_regclass('public.policy_documents') is null or to_regclass('public.companies') is null then
    raise exception 'migration_030_refused: public.policy_documents or public.companies is missing';
  end if;

  if (select count(*) from pg_catalog.pg_attribute a
      where a.attrelid = 'public.policy_documents'::regclass and not a.attisdropped
        and (a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod)) in (
          ('id', 'uuid'), ('company_id', 'uuid'), ('extracted_text', 'text'), ('page_count', 'integer'))) <> 4 then
    raise exception 'migration_030_refused: policy_documents columns id, company_id, extracted_text or page_count are missing or have unexpected types';
  end if;

  if exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.policy_documents'::regclass and not a.attisdropped
        and a.attname in ('extraction_version', 'text_sha256', 'parser_versions')) then
    raise exception 'migration_030_refused: policy_documents already has extraction metadata columns';
  end if;

  if to_regclass('public.policy_document_structures') is not null then
    raise exception 'migration_030_refused: public.policy_document_structures already exists';
  end if;

  if to_regprocedure('public.verify_policy_document_text_sha256()') is not null then
    raise exception 'migration_030_refused: public.verify_policy_document_text_sha256() already exists';
  end if;

  if exists (select 1 from pg_catalog.pg_constraint
      where conrelid = 'public.policy_documents'::regclass
        and conname in ('policy_documents_id_company_text_sha256_key', 'policy_documents_extraction_metadata_check',
                        'policy_documents_extraction_version_check', 'policy_documents_text_sha256_format_check',
                        'policy_documents_parser_versions_check', 'policy_documents_page_count_check')) then
    raise exception 'migration_030_refused: a policy_documents constraint added by migration 030 already exists';
  end if;

  if to_regprocedure('public.is_company_admin(uuid)') is null or to_regprocedure('public.is_active_user()') is null then
    raise exception 'migration_030_refused: public.is_company_admin(uuid) or public.is_active_user() is missing';
  end if;

  if not exists (select 1 from pg_catalog.pg_policies
      where schemaname = 'public' and tablename = 'policy_documents'
        and policyname = 'Users can read policy documents in their company' and cmd = 'SELECT')
    or not exists (select 1 from pg_catalog.pg_policies
      where schemaname = 'public' and tablename = 'policy_documents'
        and policyname = 'Active users only' and permissive = 'RESTRICTIVE' and cmd = 'ALL') then
    raise exception 'migration_030_refused: policy_documents read policies are not in the expected state (migrations 002 and 022)';
  end if;

  if exists (select 1 from pg_catalog.pg_policies
      where schemaname = 'public' and tablename = 'policy_documents' and cmd <> 'SELECT' and permissive = 'PERMISSIVE') then
    raise exception 'migration_030_refused: policy_documents has a client write policy (migration 026 is not in effect)';
  end if;

  -- PUBLIC (grantee 0), anon and authenticated must hold no write privilege on policy_documents
  -- (migration 026). aclexplode also reports MAINTAIN on PostgreSQL 17.
  v_api_roles := array[0::oid, 'anon'::regrole::oid, 'authenticated'::regrole::oid];
  if exists (select 1 from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
      where c.oid = 'public.policy_documents'::regclass
        and a.grantee = any (v_api_roles)
        and a.privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN')) then
    raise exception 'migration_030_refused: a client role holds a write privilege on policy_documents (migration 026 is not in effect)';
  end if;

  if exists (select 1 from public.policy_documents where page_count < 1) then
    raise exception 'migration_030_refused: policy_documents has page_count values below 1';
  end if;
end $$;

-- 1. Extraction metadata on policy_documents. Existing rows keep null metadata (no backfill).

alter table public.policy_documents
  add column extraction_version smallint,
  add column text_sha256 text,
  add column parser_versions jsonb;

alter table public.policy_documents
  add constraint policy_documents_extraction_version_check
    check (extraction_version is null or extraction_version = 2),
  add constraint policy_documents_text_sha256_format_check
    check (text_sha256 is null or text_sha256 ~ '^[0-9a-f]{64}$'),
  add constraint policy_documents_parser_versions_check
    check (parser_versions is null or jsonb_typeof(parser_versions) = 'object'),
  add constraint policy_documents_extraction_metadata_check
    check (
      (extraction_version is null and text_sha256 is null and parser_versions is null)
      or (extraction_version is not null and text_sha256 is not null and parser_versions is not null and extracted_text is not null)
    ),
  add constraint policy_documents_page_count_check
    check (page_count is null or page_count >= 1);

-- Target of the structures foreign key. id alone is already unique; the foreign key needs a unique
-- constraint on exactly these columns.
alter table public.policy_documents
  add constraint policy_documents_id_company_text_sha256_key unique (id, company_id, text_sha256);

-- 2. text_sha256 must be the SHA-256 of the UTF-8 extracted_text. convert_to is STABLE, so this is a
-- trigger rather than a generated column or an index expression.

create function public.verify_policy_document_text_sha256()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.extracted_text is null
    or new.text_sha256 is distinct from
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(new.extracted_text, 'UTF8')), 'hex') then
    raise exception 'policy_document_text_sha256_mismatch'
      using errcode = 'check_violation',
            detail = 'text_sha256 must be the SHA-256 of the UTF-8 extracted_text.';
  end if;
  return new;
end;
$$;

-- Trigger functions run without an EXECUTE check; no role needs to call it directly.
revoke all on function public.verify_policy_document_text_sha256() from public, anon, authenticated, service_role;

create trigger verify_policy_document_text_sha256_insert
before insert on public.policy_documents
for each row
when (new.text_sha256 is not null)
execute function public.verify_policy_document_text_sha256();

create trigger verify_policy_document_text_sha256_update
before update on public.policy_documents
for each row
when (
  new.text_sha256 is not null
  and (new.extracted_text is distinct from old.extracted_text or new.text_sha256 is distinct from old.text_sha256)
)
execute function public.verify_policy_document_text_sha256();

-- 3. One structure row per document.

create table public.policy_document_structures (
  policy_document_id uuid primary key,
  company_id uuid not null,
  text_sha256 text not null,
  extraction_version smallint not null,
  structure_version smallint not null,
  structure_status text not null,
  structure jsonb,
  structure_sha256 text,
  failure_code text,
  created_at timestamptz not null default now(),

  constraint policy_document_structures_document_fkey
    foreign key (policy_document_id, company_id, text_sha256)
    references public.policy_documents (id, company_id, text_sha256)
    on delete cascade on update no action,

  constraint policy_document_structures_text_sha256_format_check
    check (text_sha256 ~ '^[0-9a-f]{64}$'),
  constraint policy_document_structures_extraction_version_check
    check (extraction_version = 2),
  constraint policy_document_structures_structure_version_check
    check (structure_version = 1),
  constraint policy_document_structures_status_check
    check (structure_status in ('ready', 'failed')),
  constraint policy_document_structures_structure_sha256_format_check
    check (structure_sha256 is null or structure_sha256 ~ '^[0-9a-f]{64}$'),
  constraint policy_document_structures_failure_code_format_check
    check (failure_code is null or failure_code ~ '^[a-z_]{1,64}$'),
  constraint policy_document_structures_ready_check
    check (structure_status <> 'ready' or (structure is not null and structure_sha256 is not null and failure_code is null)),
  constraint policy_document_structures_failed_check
    check (structure_status <> 'failed' or (structure is null and structure_sha256 is null and failure_code is not null)),
  -- The G2a DocumentStructure top level (structureVersion, format, extractionVersion, textLength,
  -- textSha256, elements, sections, signals, hintIssues). A missing key yields NULL, which coalesce
  -- turns into a violation. Element offsets and textLength are UTF-16 based and are not checked here.
  constraint policy_document_structures_structure_json_check
    check (structure is null or coalesce(
      jsonb_typeof(structure) = 'object'
      and structure -> 'structureVersion' = to_jsonb(structure_version::integer)
      and structure -> 'extractionVersion' = to_jsonb(extraction_version::integer)
      and structure -> 'textSha256' = to_jsonb(text_sha256)
      and structure -> 'format' in ('"pdf"'::jsonb, '"docx"'::jsonb)
      and jsonb_typeof(structure -> 'textLength') = 'number'
      and jsonb_typeof(structure -> 'elements') = 'array'
      and jsonb_typeof(structure -> 'sections') = 'array'
      and jsonb_typeof(structure -> 'signals') = 'array'
      and structure -> 'hintIssues' = '[]'::jsonb,
      false))
);

-- No company_id index: reads go by primary key, the RLS predicate is a function of company_id that an
-- index cannot serve, and the foreign key's cascade lookup uses the primary key's leading column.

-- 4. Privileges: nothing from default privileges survives; only the intended grants remain.

revoke all on table public.policy_document_structures from public, anon, authenticated, service_role;
grant select on table public.policy_document_structures to authenticated;
grant select, insert, update, delete on table public.policy_document_structures to service_role;

-- 5. Row-level security: active company admins read; no client write policy exists.

alter table public.policy_document_structures enable row level security;

create policy "Admins can read company document structures"
on public.policy_document_structures
for select
to authenticated
using (public.is_company_admin(company_id));

create policy "Active users only" on public.policy_document_structures as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

-- 6. Confirm the resulting privileges (aclexplode reports MAINTAIN on PostgreSQL 17).

do $$
declare
  v_table_privileges text;
begin
  select coalesce(string_agg(g.entry, ',' order by g.entry), '')
    into v_table_privileges
  from (
    select case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type as entry
    from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
    where c.oid = 'public.policy_document_structures'::regclass
      and a.grantee <> c.relowner
  ) g;

  if v_table_privileges <> 'authenticated:SELECT,service_role:DELETE,service_role:INSERT,service_role:SELECT,service_role:UPDATE' then
    raise exception 'migration_030_failed: unexpected privileges on policy_document_structures: %', v_table_privileges;
  end if;

  if exists (select 1 from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
      where p.oid = 'public.verify_policy_document_text_sha256()'::regprocedure
        and a.grantee <> p.proowner) then
    raise exception 'migration_030_failed: verify_policy_document_text_sha256() is executable by a non-owner role';
  end if;

  if exists (select 1 from pg_catalog.pg_proc p
      where p.oid = 'public.verify_policy_document_text_sha256()'::regprocedure and p.proacl is null) then
    raise exception 'migration_030_failed: verify_policy_document_text_sha256() still has the default (PUBLIC) EXECUTE privilege';
  end if;

  if not exists (select 1 from pg_catalog.pg_class
      where oid = 'public.policy_document_structures'::regclass and relrowsecurity) then
    raise exception 'migration_030_failed: row-level security is not enabled on policy_document_structures';
  end if;
end $$;
