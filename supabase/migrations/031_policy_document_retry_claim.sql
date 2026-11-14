-- Migration 031: Atomic claim for a manual policy document extraction retry (Phase 8, recovery R4a).
-- Extraction runs inside the upload request only (maxDuration 60 s). A document that failed, or that
-- stayed "queued"/"extracting" after its request was cut off, has no way to be extracted again, and
-- created_at alone cannot tell a running retry from a dead one, because it never changes.
--
-- After this migration:
--   * public.policy_documents.processing_started_at (timestamptz, nullable, no default) records when
--     the current extraction attempt began. Existing rows keep NULL (no backfill); NULL means "the
--     first attempt, which began at created_at".
--   * public.claim_policy_document_extraction(document, company, policy) claims a document for a retry
--     in one UPDATE: it sets processing_status = 'extracting' and processing_started_at = now() only
--     if the document is that company's and that policy's, the policy is the same company's, and the
--     document is 'failed', or 'queued'/'extracting' with COALESCE(processing_started_at, created_at)
--     more than 10 minutes before now() (the database clock). It returns the claimed row's id and
--     the new processing_started_at, or no row at all (missing, another company's or policy's, ready,
--     still in its processing window, or claimed by a concurrent caller). Nothing else is changed.
--   * only service_role may execute it (SECURITY INVOKER: it runs with the service role's own
--     privileges, which already include UPDATE on policy_documents and bypass RLS).
--
-- Concurrency: the claim is a single UPDATE. Concurrent callers on the same row are serialised by the
-- row lock; under READ COMMITTED a waiting UPDATE re-evaluates its WHERE clause against the committed
-- row (now 'extracting' with a fresh processing_started_at), so exactly one caller gets the row.
--
-- Note for R4c: the "Extraction interrupted" display (R1) still measures from created_at. It must use
-- COALESCE(processing_started_at, created_at), or a document being retried would look interrupted at
-- once.
--
-- Unchanged: every existing row and value (including created_at and processing_status), all
-- policies, grants and RLS on policy_documents, Storage, migration 030's constraints and triggers
-- (the claim never touches extracted_text or text_sha256, so the hash trigger does not run).
-- Rollback: supabase/rollbacks/031_policy_document_retry_claim.rollback.sql.

-- 0. Refuse unless the schema is in the expected post-030 state. Nothing is repaired silently.

do $$
begin
  if to_regclass('public.policy_documents') is null or to_regclass('public.policies') is null then
    raise exception 'migration_031_refused: public.policy_documents or public.policies is missing';
  end if;

  if (select count(*) from pg_catalog.pg_attribute a
      where a.attrelid = 'public.policy_documents'::regclass and not a.attisdropped
        and (a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod)) in (
          ('id', 'uuid'), ('company_id', 'uuid'), ('policy_id', 'uuid'), ('processing_status', 'text'),
          ('created_at', 'timestamp with time zone'), ('text_sha256', 'text'))) <> 6 then
    raise exception 'migration_031_refused: policy_documents is not in the expected post-030 state';
  end if;

  if exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.policy_documents'::regclass and not a.attisdropped and a.attname = 'processing_started_at') then
    raise exception 'migration_031_refused: policy_documents.processing_started_at already exists';
  end if;

  if to_regprocedure('public.claim_policy_document_extraction(uuid, uuid, uuid)') is not null then
    raise exception 'migration_031_refused: public.claim_policy_document_extraction(uuid, uuid, uuid) already exists';
  end if;

  if to_regclass('public.policy_document_structures') is null then
    raise exception 'migration_031_refused: migration 030 is not applied';
  end if;
end $$;

-- 1. When the current extraction attempt began (NULL: the first attempt, which began at created_at).

alter table public.policy_documents
  add column processing_started_at timestamptz;

-- 2. The atomic claim.

create function public.claim_policy_document_extraction(
  p_policy_document_id uuid,
  p_company_id uuid,
  p_policy_id uuid
)
returns table (policy_document_id uuid, processing_started_at timestamptz)
language sql
volatile
security invoker
set search_path = ''
as $$
  update public.policy_documents as d
     set processing_status = 'extracting',
         processing_started_at = pg_catalog.now()
   where d.id = p_policy_document_id
     and d.company_id = p_company_id
     and d.policy_id = p_policy_id
     and exists (
       select 1 from public.policies as p
       where p.id = d.policy_id and p.company_id = d.company_id
     )
     and (
       d.processing_status = 'failed'
       or (
         d.processing_status in ('queued', 'extracting')
         and coalesce(d.processing_started_at, d.created_at) < pg_catalog.now() - interval '10 minutes'
       )
     )
  returning d.id, d.processing_started_at;
$$;

revoke all on function public.claim_policy_document_extraction(uuid, uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.claim_policy_document_extraction(uuid, uuid, uuid) to service_role;

-- 3. Confirm the result (aclexplode, not information_schema, which does not report every privilege).

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.policy_documents'::regclass and a.attname = 'processing_started_at'
        and not a.attisdropped and not a.attnotnull and not a.atthasdef
        and pg_catalog.format_type(a.atttypid, a.atttypmod) = 'timestamp with time zone') then
    raise exception 'migration_031_failed: processing_started_at is not a nullable timestamptz without a default';
  end if;

  if (select coalesce(string_agg(g.entry, ',' order by g.entry), '')
      from (
        select case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type as entry
        from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
        where p.oid = 'public.claim_policy_document_extraction(uuid, uuid, uuid)'::regprocedure
          and a.grantee <> p.proowner
      ) g) <> 'service_role:EXECUTE' then
    raise exception 'migration_031_failed: claim_policy_document_extraction is executable by a role other than service_role';
  end if;

  if exists (select 1 from public.policy_documents where processing_started_at is not null) then
    raise exception 'migration_031_failed: existing documents were given a processing_started_at';
  end if;
end $$;
