-- Migration 034: Immutable source pinning for AI generation jobs (Phase 8, Stage 2E.3).
-- A generation job referenced its policy document but not which version of the document's text it
-- was created for, so a job could be processed (and its content committed) for different text.
--
-- After this migration:
--   * public.ai_generation_jobs.source_text_sha256 (text) and source_extraction_version (smallint)
--     record the exact extraction-v2 source a job was created for. Both are nullable with no
--     default: existing jobs keep NULL (they are never back-filled or re-pinned), and the
--     application sets both in the job's original INSERT.
--   * A check constraint requires both NULL, or both set: a lowercase 64-character SHA-256 hash and
--     extraction version 2. (Explicit IS NOT NULL: a CHECK passes when its expression is NULL.)
--   * A BEFORE UPDATE trigger makes the pin immutable: no UPDATE may change either column, including
--     setting a NULL pin. There is no bypass for any role.
--   * public.complete_ai_generation_job commits generated content only when the job is pinned and
--     its document is still the job's company's and policy's, still 'ready', and still has the
--     pinned extraction version and text hash (the document row is locked until commit). Otherwise
--     it raises source_pin_missing, source_pin_mismatch or source_not_ready, and nothing is written.
--     Its signature, worker-token and lease checks, privileges (service_role only) and every other
--     step are unchanged.
--
-- Existing rows: every job keeps every value; both new columns are NULL. Unpinned jobs can no longer
-- complete (the application also refuses to process or reuse them). No job is cancelled or deleted.
-- Unchanged: the table's RLS, policies, grants, indexes, foreign keys and the one-active-job rule.
-- Rollback: supabase/rollbacks/034_ai_generation_job_source_pinning.rollback.sql.

-- 0. Refuse unless the schema is in the expected post-033 state. Nothing is repaired silently.

do $$
begin
  if to_regclass('public.ai_generation_jobs') is null or to_regclass('public.policy_documents') is null then
    raise exception 'migration_034_refused: public.ai_generation_jobs or public.policy_documents is missing';
  end if;

  if exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.ai_generation_jobs'::regclass and not a.attisdropped
        and a.attname in ('source_text_sha256', 'source_extraction_version')) then
    raise exception 'migration_034_refused: ai_generation_jobs.source_text_sha256 or source_extraction_version already exists';
  end if;

  if to_regprocedure('public.complete_ai_generation_job(uuid, uuid, jsonb, text)') is null then
    raise exception 'migration_034_refused: public.complete_ai_generation_job(uuid, uuid, jsonb, text) is missing';
  end if;

  if to_regprocedure('public.prevent_ai_generation_job_source_pin_change()') is not null then
    raise exception 'migration_034_refused: public.prevent_ai_generation_job_source_pin_change() already exists';
  end if;

  if not exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.ai_usage_records'::regclass and not a.attisdropped and a.attname = 'cost_qualifier') then
    raise exception 'migration_034_refused: migration 033 is not applied';
  end if;
end $$;

-- 1. The pin columns (no default: only the application's INSERT sets them).

alter table public.ai_generation_jobs
  add column source_text_sha256 text,
  add column source_extraction_version smallint;

alter table public.ai_generation_jobs
  add constraint ai_generation_jobs_source_pin_check
    check (
      (source_text_sha256 is null and source_extraction_version is null)
      or (
        source_text_sha256 is not null and source_extraction_version is not null
        and source_text_sha256 ~ '^[0-9a-f]{64}$'
        and source_extraction_version = 2
      )
    );

-- 2. Immutability: an UPDATE may never change the pin (NULL to a value included).

create function public.prevent_ai_generation_job_source_pin_change()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $fn$
begin
  if new.source_text_sha256 is distinct from old.source_text_sha256
    or new.source_extraction_version is distinct from old.source_extraction_version then
    raise exception 'ai_generation_job_source_pin_immutable';
  end if;
  return new;
end;
$fn$;

revoke all on function public.prevent_ai_generation_job_source_pin_change() from public, anon, authenticated, service_role;

create trigger prevent_ai_generation_job_source_pin_change
  before update on public.ai_generation_jobs
  for each row
  execute function public.prevent_ai_generation_job_source_pin_change();

-- 3. Completion verifies the pin inside its transaction (same signature; privileges are kept).

CREATE OR REPLACE FUNCTION public.complete_ai_generation_job(
  p_job_id uuid,
  p_worker_token uuid,
  p_contents jsonb,
  p_message text DEFAULT 'Ready for review.'
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_job public.ai_generation_jobs%ROWTYPE;
  v_supplied text[];
  v_doc_company_id uuid;
  v_doc_policy_id uuid;
  v_doc_status text;
  v_doc_extraction_version smallint;
  v_doc_text_sha256 text;
  v_expected constant text[] := ARRAY[
    'analysis', 'flashcards', 'grounding', 'key_rules', 'learning_objectives',
    'lessons', 'quiz_questions', 'scenarios', 'summary'
  ];
BEGIN
  IF p_job_id IS NULL OR p_worker_token IS NULL THEN
    RAISE EXCEPTION 'Job id and worker token are required';
  END IF;

  SELECT * INTO v_job
  FROM public.ai_generation_jobs AS j
  WHERE j.id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  IF v_job.worker_token IS DISTINCT FROM p_worker_token THEN
    RETURN 'not_owner';
  END IF;

  -- Idempotent retry of a call that already committed (e.g. lost response).
  IF v_job.status IN ('READY_FOR_REVIEW', 'APPROVED', 'PUBLISHED') THEN
    RETURN 'already_completed';
  END IF;

  IF v_job.status NOT IN ('ANALYZING', 'GENERATING', 'VALIDATING') THEN
    RETURN 'not_owner';
  END IF;

  -- Migration 034: generated content is committed only for the exact source the job was created
  -- for. The document row is locked (FOR SHARE) until this transaction ends, so it cannot change
  -- between this check and the commit. Raised codes roll back everything (no content is written).
  IF v_job.source_text_sha256 IS NULL OR v_job.source_extraction_version IS NULL THEN
    RAISE EXCEPTION 'source_pin_missing';
  END IF;

  SELECT d.company_id, d.policy_id, d.processing_status, d.extraction_version, d.text_sha256
  INTO v_doc_company_id, v_doc_policy_id, v_doc_status, v_doc_extraction_version, v_doc_text_sha256
  FROM public.policy_documents AS d
  WHERE d.id = v_job.policy_document_id
  FOR SHARE;

  IF NOT FOUND
    OR v_doc_company_id IS DISTINCT FROM v_job.company_id
    OR v_doc_policy_id IS DISTINCT FROM v_job.policy_id
  THEN
    RAISE EXCEPTION 'source_pin_mismatch';
  END IF;

  IF v_doc_status IS DISTINCT FROM 'ready' THEN
    RAISE EXCEPTION 'source_not_ready';
  END IF;

  IF v_doc_extraction_version IS DISTINCT FROM v_job.source_extraction_version
    OR v_doc_text_sha256 IS DISTINCT FROM v_job.source_text_sha256
  THEN
    RAISE EXCEPTION 'source_pin_mismatch';
  END IF;

  IF p_contents IS NULL OR jsonb_typeof(p_contents) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Generated content must be a JSON array';
  END IF;

  SELECT array_agg(DISTINCT e.value ->> 'content_type')
  INTO v_supplied
  FROM jsonb_array_elements(p_contents) AS e;

  -- Exactly nine entries, nine distinct types, every type expected.
  IF jsonb_array_length(p_contents) <> 9
    OR COALESCE(cardinality(v_supplied), 0) <> 9
    OR NOT (v_supplied <@ v_expected)
    OR array_position(v_supplied, NULL) IS NOT NULL
  THEN
    RAISE EXCEPTION 'Generated content must contain each content type exactly once';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_contents) AS e
    WHERE jsonb_typeof(e.value -> 'content') IS DISTINCT FROM 'object'
  ) THEN
    RAISE EXCEPTION 'Generated content entries must be JSON objects';
  END IF;

  -- Plain INSERT (no ON CONFLICT): any pre-existing row for this job aborts
  -- the whole transaction rather than being silently counted as ours.
  INSERT INTO public.generated_content (
    company_id,
    policy_id,
    campaign_id,
    job_id,
    content_type,
    content,
    status,
    source_document_id,
    created_by
  )
  SELECT
    v_job.company_id,
    v_job.policy_id,
    v_job.campaign_id,
    v_job.id,
    e.value ->> 'content_type',
    e.value -> 'content',
    'UNDER_REVIEW',
    v_job.policy_document_id,
    v_job.created_by
  FROM jsonb_array_elements(p_contents) AS e;

  UPDATE public.ai_generation_jobs AS j
  SET
    status = 'READY_FOR_REVIEW',
    last_message = p_message,
    lease_expires_at = NULL,
    next_attempt_at = NULL,
    updated_at = now()
  WHERE j.id = p_job_id;

  RETURN 'completed';
END;
$$;

-- 4. Confirm the result.

do $$
begin
  if (select count(*) from pg_catalog.pg_attribute a
      where a.attrelid = 'public.ai_generation_jobs'::regclass and not a.attisdropped and not a.attnotnull and not a.atthasdef
        and (a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod)) in (('source_text_sha256', 'text'), ('source_extraction_version', 'smallint'))) <> 2 then
    raise exception 'migration_034_failed: the pin columns are not nullable text/smallint columns without defaults';
  end if;

  if exists (select 1 from public.ai_generation_jobs where source_text_sha256 is not null or source_extraction_version is not null) then
    raise exception 'migration_034_failed: an existing job was given a source pin';
  end if;

  if not exists (select 1 from pg_catalog.pg_trigger
      where tgrelid = 'public.ai_generation_jobs'::regclass and tgname = 'prevent_ai_generation_job_source_pin_change' and not tgisinternal) then
    raise exception 'migration_034_failed: the pin immutability trigger is missing';
  end if;

  if (select coalesce(string_agg(g.entry, ',' order by g.entry), '')
      from (
        select case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type as entry
        from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
        where p.oid = 'public.complete_ai_generation_job(uuid, uuid, jsonb, text)'::regprocedure
          and a.grantee <> p.proowner
      ) g) <> 'service_role:EXECUTE' then
    raise exception 'migration_034_failed: complete_ai_generation_job is executable by a role other than service_role';
  end if;

  if exists (select 1 from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
      where p.oid = 'public.prevent_ai_generation_job_source_pin_change()'::regprocedure and a.grantee <> p.proowner) then
    raise exception 'migration_034_failed: the pin trigger function is executable by a non-owner role';
  end if;
end $$;
