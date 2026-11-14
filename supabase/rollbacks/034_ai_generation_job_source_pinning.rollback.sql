-- ROLLBACK for migration 034_ai_generation_job_source_pinning.sql. NOT a migration: run manually only,
-- for example: psql -v ON_ERROR_STOP=1 -f 034_ai_generation_job_source_pinning.rollback.sql
--
-- WARNING: revert the Stage 2E.3 application code (source pins in createAiGenerationJob and the
-- worker) BEFORE running this rollback. Once the columns are gone, every job insert that sends a
-- pin fails.
--
-- Refuses while any job has a source pin: removing it would erase which source that job (and any
-- content it produced) was created for. Decide what those jobs should be first, then run it again.
--
-- Removes exactly what migration 034 created: the trigger and its function, the check constraint,
-- and the two pin columns; and restores complete_ai_generation_job to its migration 014 definition
-- (same signature and privileges). Keeps every job row and every other column, and the table's RLS,
-- policies, grants, indexes and foreign keys.

begin;

-- 0. Refuse unless migration 034 is fully applied, and while any job is pinned.

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute a
        where a.attrelid = 'public.ai_generation_jobs'::regclass and not a.attisdropped and a.attname = 'source_text_sha256')
    or to_regprocedure('public.prevent_ai_generation_job_source_pin_change()') is null then
    raise exception 'rollback_034_refused: migration 034 is not (fully) applied';
  end if;

  if exists (select 1 from public.ai_generation_jobs where source_text_sha256 is not null or source_extraction_version is not null) then
    raise exception 'rollback_034_refused: pinned jobs exist; their source pin would be lost';
  end if;
end $$;

-- 1. Completion back to its migration 014 definition (CREATE OR REPLACE keeps its privileges).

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

-- 2. The trigger and its function, the constraint, then the columns.

drop trigger prevent_ai_generation_job_source_pin_change on public.ai_generation_jobs;
drop function public.prevent_ai_generation_job_source_pin_change();

alter table public.ai_generation_jobs
  drop constraint ai_generation_jobs_source_pin_check;

alter table public.ai_generation_jobs
  drop column source_text_sha256,
  drop column source_extraction_version;

commit;
