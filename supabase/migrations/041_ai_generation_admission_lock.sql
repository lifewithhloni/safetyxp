-- Migration 041: Atomic AI generation admission (Phase 10, Stage R10.3-2C.5.1).
--
-- Invariant: a policy document that has an APPROVED or PUBLISHED AI package never receives another
-- generation job, also under concurrent requests.
--
-- Before this migration the application admitted a job in several separate statements (find the
-- active job, then insert or release), so a package approval could commit between the check and the
-- insert: the approved job left the active set and a new job was created beside it.
--
-- public.admit_ai_generation_job performs the whole admission in ONE transaction, serialised on the
-- source document row:
--
--   reviewer/actor profile FOR SHARE -> policy document FOR NO KEY UPDATE -> policy FOR SHARE ->
--   campaign (plain read) -> approved/published existence (exhaustive) -> active job (plain read)
--   -> release (UPDATE of the held job) or INSERT.
--
-- Shared serialisation boundary with approval: review_ai_generation_package (migration 038) locks the
-- same document row FOR SHARE (its step 7) and holds it until it commits, before it writes any status.
-- FOR NO KEY UPDATE conflicts with FOR SHARE and with itself, but not with FOR KEY SHARE (foreign key
-- checks), so:
--   * an approval that already holds the document lock makes admission wait; admission then sees the
--     committed APPROVED job and refuses;
--   * an admission that holds the lock makes an approval wait at its step 7; the admission sees the
--     package still READY_FOR_REVIEW, which is the active job, so it reuses it and creates nothing;
--   * two admissions for one document run one after the other.
-- Deadlock freedom: 038 takes job then document, and admission never locks or writes an active
-- READY_FOR_REVIEW or in-progress job (it only reads them); the only job it writes is a held QUEUED
-- job, which no approval or worker completion can be holding. complete_ai_generation_job (034, job
-- then document FOR SHARE) is likewise only ever read by admission.
--
-- Migration 038 is not changed; its exact implementation is required below, because the shared lock
-- depends on it. The application keeps its own readiness gate and audit writes; the admission rules
-- are unchanged except for the new refusal: the source pin of an active job must equal the
-- document's current pin, a held job is released only on a generation request, a new job is pinned
-- in its INSERT, and the one-active-job-per-document unique index (015) stays the backstop.
--
-- SECURITY DEFINER, empty search_path, every object schema-qualified; service_role only. The actor
-- and company are verified here again; nothing is taken from the caller that the server did not
-- verify (company and actor come from the route's verified profile).

-- 0. Preconditions.

do $$
declare
  v_review oid := to_regprocedure('public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)');
  v_complete oid := to_regprocedure('public.complete_ai_generation_job(uuid, uuid, jsonb, text)');
  v_check text;
begin
  -- 0a. Migration 038 is installed exactly as accepted (its document FOR SHARE is the shared lock).
  if v_review is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_review
        and md5(replace(p.prosrc, chr(13), '')) = '46d83941f48ec3780c440bc24ee0194b'
        and p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_041_refused: review_ai_generation_package is missing or is not the migration 038 implementation';
  end if;

  -- 0b. The worker completion function (034) exists (its lock order is documented above).
  if v_complete is null then
    raise exception 'migration_041_refused: complete_ai_generation_job (migration 034) is missing';
  end if;

  -- 0c. The one-active-job-per-document unique index (015) is present.
  if not exists (select 1 from pg_catalog.pg_index i
      where i.indexrelid = to_regclass('public.idx_ai_generation_jobs_one_active_per_document')
        and i.indrelid = 'public.ai_generation_jobs'::regclass
        and i.indisunique
        and i.indpred is not null) then
    raise exception 'migration_041_refused: idx_ai_generation_jobs_one_active_per_document is missing';
  end if;

  -- 0d. The job status constraint is migration 017's (exactly the ten statuses this function knows).
  select pg_catalog.pg_get_constraintdef(c.oid) into v_check
  from pg_catalog.pg_constraint c
  where c.conrelid = 'public.ai_generation_jobs'::regclass and c.conname = 'ai_generation_jobs_status_check';
  if v_check is null
    or v_check not like '%''QUEUED''%' or v_check not like '%''ANALYZING''%' or v_check not like '%''GENERATING''%'
    or v_check not like '%''VALIDATING''%' or v_check not like '%''READY_FOR_REVIEW''%' or v_check not like '%''FAILED''%'
    or v_check not like '%''APPROVED''%' or v_check not like '%''PUBLISHED''%' or v_check not like '%''REJECTED''%'
    or v_check not like '%''CANCELLED''%' then
    raise exception 'migration_041_refused: ai_generation_jobs_status_check is not the migration 017 constraint';
  end if;

  -- 0e. The columns this function reads and writes (034 pins, 022 deactivation).
  if (select count(*) from pg_catalog.pg_attribute a
      where a.attrelid = 'public.ai_generation_jobs'::regclass and not a.attisdropped
        and a.attname in ('source_text_sha256', 'source_extraction_version', 'generation_requested_at', 'campaign_id', 'created_by', 'last_message')) <> 6
    or (select count(*) from pg_catalog.pg_attribute a
      where a.attrelid = 'public.profiles'::regclass and not a.attisdropped and a.attname = 'deactivated_at') <> 1 then
    raise exception 'migration_041_refused: a required column (migrations 017, 022, 034) is missing';
  end if;

  -- 0f. Nothing from this migration exists yet.
  if exists (select 1 from pg_catalog.pg_proc p where p.proname = 'admit_ai_generation_job' and p.pronamespace = 'public'::regnamespace) then
    raise exception 'migration_041_refused: admit_ai_generation_job already exists';
  end if;
end;
$$;

-- 1. The admission.

create function public.admit_ai_generation_job(
  p_actor_id uuid,
  p_company_id uuid,
  p_policy_id uuid,
  p_policy_document_id uuid,
  p_campaign_id uuid,
  p_request_generation boolean,
  p_source_text_sha256 text,
  p_source_extraction_version smallint
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor_role text;
  v_actor_company_id uuid;
  v_actor_deactivated_at timestamptz;
  v_doc_company_id uuid;
  v_doc_policy_id uuid;
  v_doc_status text;
  v_doc_extraction_version smallint;
  v_doc_text_sha256 text;
  v_doc_text_matches boolean;
  v_policy_company_id uuid;
  v_job record;
  v_released_id uuid;
  v_new_id uuid;
begin
  -- 1. Input validation. Nothing is read or locked before these pass.
  if p_actor_id is null or p_company_id is null or p_policy_id is null or p_policy_document_id is null
    or p_request_generation is null then
    raise exception 'invalid_request';
  end if;
  if p_source_text_sha256 is null or p_source_text_sha256 !~ '^[0-9a-f]{64}$' or p_source_extraction_version is distinct from 2 then
    raise exception 'invalid_source_pin';
  end if;

  -- 2. Actor: an active admin or super_admin of exactly this company (FOR SHARE, as in 038).
  select p.role, p.company_id, p.deactivated_at
  into v_actor_role, v_actor_company_id, v_actor_deactivated_at
  from public.profiles p
  where p.id = p_actor_id
  for share;

  if not found
    or v_actor_company_id is distinct from p_company_id
    or v_actor_deactivated_at is not null
    or coalesce(v_actor_role, '') not in ('admin', 'super_admin') then
    raise exception 'forbidden';
  end if;

  -- 3. The serialisation boundary: the source document row, FOR NO KEY UPDATE. Approval (038) holds
  -- this row FOR SHARE until it commits; admissions for the same document queue here.
  select d.company_id, d.policy_id, d.processing_status, d.extraction_version, d.text_sha256,
         d.text_sha256 is not null
           and d.extracted_text is not null
           and pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(d.extracted_text, 'UTF8')), 'hex') = d.text_sha256
  into v_doc_company_id, v_doc_policy_id, v_doc_status, v_doc_extraction_version, v_doc_text_sha256, v_doc_text_matches
  from public.policy_documents d
  where d.id = p_policy_document_id
  for no key update;

  if not found or v_doc_company_id is distinct from p_company_id or v_doc_policy_id is distinct from p_policy_id then
    raise exception 'not_found';
  end if;

  -- The document is locked: it is still ready and still the source the application verified.
  if v_doc_status is distinct from 'ready'
    or v_doc_extraction_version is distinct from p_source_extraction_version
    or v_doc_text_sha256 is distinct from p_source_text_sha256
    or not coalesce(v_doc_text_matches, false) then
    raise exception 'source_not_ready';
  end if;

  -- 4. Policy (FOR SHARE, after the document, as in 038).
  select po.company_id into v_policy_company_id
  from public.policies po
  where po.id = p_policy_id
  for share;

  if not found or v_policy_company_id is distinct from p_company_id then
    raise exception 'not_found';
  end if;

  -- 5. Campaign, when given: the company's, and this policy's or no policy's.
  if p_campaign_id is not null and not exists (
      select 1 from public.campaigns c
      where c.id = p_campaign_id
        and c.company_id = p_company_id
        and (c.policy_id is null or c.policy_id = p_policy_id)) then
    raise exception 'not_found';
  end if;

  -- 6. An approved or published package of this document blocks every admission. Exhaustive: any
  -- such job, of any age, wins over every other state.
  if exists (
      select 1 from public.ai_generation_jobs j
      where j.company_id = p_company_id
        and j.policy_document_id = p_policy_document_id
        and j.status in ('APPROVED', 'PUBLISHED')) then
    raise exception 'approved_package_exists';
  end if;

  -- 7. The active job (one per document, unique index 015): reused, and released on a request.
  -- Read without a lock: an in-progress or review-ready job may be held by the worker or an approval.
  select j.id, j.status, j.generation_requested_at, j.source_text_sha256, j.source_extraction_version
  into v_job
  from public.ai_generation_jobs j
  where j.company_id = p_company_id
    and j.policy_id = p_policy_id
    and j.policy_document_id = p_policy_document_id
    and j.status in ('QUEUED', 'ANALYZING', 'GENERATING', 'VALIDATING', 'READY_FOR_REVIEW')
  order by j.created_at desc, j.id desc
  limit 1;

  if found then
    -- Only a job pinned to the document's current source may be reused or released (034).
    if v_job.source_text_sha256 is null or v_job.source_extraction_version is null
      or v_job.source_text_sha256 !~ '^[0-9a-f]{64}$' or v_job.source_extraction_version is distinct from 2 then
      raise exception 'source_pin_missing';
    end if;
    if v_job.source_text_sha256 is distinct from p_source_text_sha256
      or v_job.source_extraction_version is distinct from p_source_extraction_version then
      raise exception 'source_pin_mismatch';
    end if;

    v_released_id := null;
    if p_request_generation and v_job.status = 'QUEUED' and v_job.generation_requested_at is null then
      update public.ai_generation_jobs j
      set generation_requested_at = pg_catalog.now(),
          last_message = 'Queued for generation.',
          updated_at = pg_catalog.now()
      where j.id = v_job.id
        and j.status = 'QUEUED'
        and j.generation_requested_at is null
      returning j.id into v_released_id;
    end if;

    return pg_catalog.jsonb_build_object(
      'jobId', v_job.id,
      'status', v_job.status,
      'created', false,
      'released', v_released_id is not null
    );
  end if;

  -- 8. No active job and no approved or published package: a new job, pinned in its INSERT.
  insert into public.ai_generation_jobs (
    company_id, policy_id, policy_document_id, campaign_id, created_by, status,
    generation_requested_at, last_message, source_text_sha256, source_extraction_version
  )
  values (
    p_company_id, p_policy_id, p_policy_document_id, p_campaign_id, p_actor_id, 'QUEUED',
    case when p_request_generation then pg_catalog.now() else null end,
    case when p_request_generation then 'Queued for generation.' else 'Awaiting a generation request.' end,
    p_source_text_sha256, p_source_extraction_version
  )
  returning id into v_new_id;

  return pg_catalog.jsonb_build_object('jobId', v_new_id, 'status', 'QUEUED', 'created', true, 'released', false);
end;
$fn$;

comment on function public.admit_ai_generation_job(uuid, uuid, uuid, uuid, uuid, boolean, text, smallint) is
  'Migration 041 (Stage R10.3-2C.5.1): atomic AI generation admission, serialised with package approval on the source '
  'document row. Refuses any document that has an APPROVED or PUBLISHED job. Service-role only.';

-- 2. Privileges: service_role only.

revoke all on function public.admit_ai_generation_job(uuid, uuid, uuid, uuid, uuid, boolean, text, smallint) from public, anon, authenticated;

grant execute on function public.admit_ai_generation_job(uuid, uuid, uuid, uuid, uuid, boolean, text, smallint) to service_role;

-- 3. Confirm the result.

do $$
declare
  v_fn oid := to_regprocedure('public.admit_ai_generation_job(uuid, uuid, uuid, uuid, uuid, boolean, text, smallint)');
  v_grants text;
begin
  if v_fn is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_fn
        and p.prosecdef
        and p.prorettype = 'jsonb'::regtype
        and p.provolatile = 'v'
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_041_failed: admit_ai_generation_job is not SECURITY DEFINER with an empty search_path';
  end if;

  select coalesce(string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1), '')
  into v_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
  where p.oid = v_fn and a.grantee <> p.proowner;
  if v_grants <> 'service_role:EXECUTE' then
    raise exception 'migration_041_failed: admit_ai_generation_job is executable by a role other than service_role';
  end if;

  -- Migration 038 is untouched.
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '46d83941f48ec3780c440bc24ee0194b') then
    raise exception 'migration_041_failed: review_ai_generation_package changed';
  end if;
end;
$$;
