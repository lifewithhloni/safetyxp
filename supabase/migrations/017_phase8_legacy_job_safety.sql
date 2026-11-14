-- Phase 8 follow-up: legacy AI job safety and bounded timeout cost.
-- Additive migration; requires 014, 015, and 016. Do not apply to a database until reviewed and tested.
-- Manual procedure for anything this migration reports: docs/phase8-legacy-ai-jobs.md
--
-- 1. Explicit generation requests. A QUEUED job is processed only once a user has
--    explicitly requested generation (generation_requested_at). Before Phase 8 nothing
--    processed upload-created jobs; generation ran only when an admin called the
--    generate API. Every pre-existing QUEUED job is therefore held, not processed,
--    until someone requests generation for its document again.
-- 2. Interrupted legacy work is never regenerated automatically. An in-progress job
--    with no lease was not claimed through the 014 protocol (it was left by the old
--    fire-and-forget code) and may already have persisted content without a job link.
--    Once idle for 30 minutes it is closed as CANCELLED (closed_reason
--    'legacy_interrupted') instead of being reclaimed. This replaces the lease-less
--    recovery rule in 014's claim_ai_generation_jobs.
-- 3. At most one automatic recovery after a lease expiry. A worker that is killed (for
--    example by the route's 300-second limit) leaves an expired lease; the job is
--    reclaimed once, and a second expiry closes it as FAILED (closed_reason
--    'repeated_lease_expiry'), so a deterministic timeout is charged at most twice.
-- 4. Old READY_FOR_REVIEW jobs whose content has no job_id are reported, not guessed:
--    ai_generation_legacy_reconciliation() lists them with candidate content, and two
--    validated service-role functions resolve one job at a time.

-- ---------------------------------------------------------------------------
-- Columns and status
-- ---------------------------------------------------------------------------

ALTER TABLE public.ai_generation_jobs
  ADD COLUMN IF NOT EXISTS generation_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS lease_expiry_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS closed_reason text;

ALTER TABLE public.ai_generation_jobs
  DROP CONSTRAINT IF EXISTS ai_generation_jobs_lease_expiry_count_check;
ALTER TABLE public.ai_generation_jobs
  ADD CONSTRAINT ai_generation_jobs_lease_expiry_count_check CHECK (lease_expiry_count >= 0);

ALTER TABLE public.ai_generation_jobs
  DROP CONSTRAINT IF EXISTS ai_generation_jobs_closed_reason_check;
ALTER TABLE public.ai_generation_jobs
  ADD CONSTRAINT ai_generation_jobs_closed_reason_check CHECK (
    closed_reason IS NULL OR closed_reason IN (
      'legacy_interrupted', 'legacy_closed_manually', 'repeated_lease_expiry', 'attempts_exhausted'
    )
  );

-- Add CANCELLED: a terminal state for jobs closed without (further) processing. Find the
-- status check by its definition, as 016 does, rather than trusting a constraint name.
DO $$
DECLARE
  v_constraint record;
BEGIN
  FOR v_constraint IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.ai_generation_jobs'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%READY_FOR_REVIEW%'
  LOOP
    EXECUTE format('ALTER TABLE public.ai_generation_jobs DROP CONSTRAINT %I', v_constraint.conname);
  END LOOP;
END;
$$;

ALTER TABLE public.ai_generation_jobs
  ADD CONSTRAINT ai_generation_jobs_status_check
  CHECK (status IN (
    'QUEUED', 'ANALYZING', 'GENERATING', 'VALIDATING', 'READY_FOR_REVIEW',
    'FAILED', 'APPROVED', 'PUBLISHED', 'REJECTED', 'CANCELLED'
  ));

-- generation_requested_at, closed_reason, and lease_expiry_count stay hidden from
-- authenticated users: 015 granted column-level SELECT only on the progress columns.

-- ---------------------------------------------------------------------------
-- One-time handling of existing jobs
-- ---------------------------------------------------------------------------

-- Re-queued retries were claimed by the 014 protocol, so they were requested.
UPDATE public.ai_generation_jobs AS j
SET generation_requested_at = COALESCE(j.claimed_at, j.updated_at)
WHERE j.status = 'QUEUED'
  AND j.attempt_count > 0
  AND j.generation_requested_at IS NULL;

UPDATE public.ai_generation_jobs AS j
SET
  last_message = 'Awaiting a generation request.',
  updated_at = now()
WHERE j.status = 'QUEUED'
  AND j.generation_requested_at IS NULL
  AND j.last_message IS DISTINCT FROM 'Awaiting a generation request.';

UPDATE public.ai_generation_jobs AS j
SET
  status = 'CANCELLED',
  closed_reason = 'legacy_interrupted',
  last_message = 'Interrupted before durable AI jobs were enabled. Check existing content for this document before requesting generation again.',
  updated_at = now()
WHERE j.status IN ('ANALYZING', 'GENERATING', 'VALIDATING')
  AND j.lease_expires_at IS NULL
  AND j.updated_at < now() - interval '30 minutes';

DO $$
DECLARE
  v_held integer;
  v_interrupted integer;
  v_recent integer;
BEGIN
  SELECT count(*) INTO v_held FROM public.ai_generation_jobs WHERE status = 'QUEUED' AND generation_requested_at IS NULL;
  SELECT count(*) INTO v_interrupted FROM public.ai_generation_jobs WHERE closed_reason = 'legacy_interrupted';
  SELECT count(*) INTO v_recent FROM public.ai_generation_jobs
  WHERE status IN ('ANALYZING', 'GENERATING', 'VALIDATING') AND lease_expires_at IS NULL;

  RAISE NOTICE 'AI jobs held until a user requests generation: %', v_held;
  RAISE NOTICE 'AI jobs closed as legacy_interrupted: % (see ai_generation_legacy_reconciliation())', v_interrupted;
  IF v_recent > 0 THEN
    RAISE NOTICE 'Lease-less in-progress AI jobs updated within 30 minutes: % (claim_ai_generation_jobs closes them once idle)', v_recent;
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_ai_generation_jobs_requested_queue
ON public.ai_generation_jobs (created_at)
WHERE status = 'QUEUED' AND generation_requested_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- claim_ai_generation_jobs (replaces the 014 body; same signature and grants)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.claim_ai_generation_jobs(
  p_worker_token uuid,
  p_batch_size integer DEFAULT 1,
  p_lease_seconds integer DEFAULT 600
)
RETURNS SETOF public.ai_generation_jobs
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF p_worker_token IS NULL THEN
    RAISE EXCEPTION 'Worker token is required';
  END IF;

  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 20 THEN
    RAISE EXCEPTION 'Batch size must be between 1 and 20';
  END IF;

  IF p_lease_seconds IS NULL OR p_lease_seconds < 60 OR p_lease_seconds > 1800 THEN
    RAISE EXCEPTION 'Lease duration must be between 60 and 1800 seconds';
  END IF;

  -- Never reclaim work the 014 protocol did not lease: it may have persisted unlinked content.
  WITH legacy AS (
    SELECT j.id
    FROM public.ai_generation_jobs AS j
    WHERE j.status IN ('ANALYZING', 'GENERATING', 'VALIDATING')
      AND j.lease_expires_at IS NULL
      AND j.updated_at < now() - interval '30 minutes'
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.ai_generation_jobs AS j
  SET
    status = 'CANCELLED',
    closed_reason = 'legacy_interrupted',
    last_message = 'Interrupted before durable AI jobs were enabled. Check existing content for this document before requesting generation again.',
    updated_at = now()
  FROM legacy AS l
  WHERE j.id = l.id;

  -- Expired leases that may not be recovered again.
  WITH unrecoverable AS (
    SELECT j.id
    FROM public.ai_generation_jobs AS j
    WHERE j.status IN ('ANALYZING', 'GENERATING', 'VALIDATING')
      AND j.lease_expires_at < now()
      AND (j.attempt_count >= 3 OR j.lease_expiry_count >= 1)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.ai_generation_jobs AS j
  SET
    status = 'FAILED',
    closed_reason = CASE WHEN j.lease_expiry_count >= 1 THEN 'repeated_lease_expiry' ELSE 'attempts_exhausted' END,
    last_message = CASE
      WHEN j.lease_expiry_count >= 1 THEN 'Generation timed out repeatedly. The document may be too large to process; please retry.'
      ELSE 'Generation failed. Please retry.'
    END,
    lease_expires_at = NULL,
    next_attempt_at = NULL,
    updated_at = now()
  FROM unrecoverable AS u
  WHERE j.id = u.id;

  RETURN QUERY
  WITH candidates AS MATERIALIZED (
    SELECT j.id
    FROM public.ai_generation_jobs AS j
    WHERE j.attempt_count < 3
      AND (
        (
          j.status = 'QUEUED'
          AND j.generation_requested_at IS NOT NULL
          AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= now())
        )
        OR (
          j.status IN ('ANALYZING', 'GENERATING', 'VALIDATING')
          AND j.lease_expires_at < now()
          AND j.lease_expiry_count < 1
        )
      )
    ORDER BY j.created_at ASC
    LIMIT p_batch_size
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.ai_generation_jobs AS j
  SET
    status = 'ANALYZING',
    attempt_count = j.attempt_count + 1,
    -- Counts recoveries: the right-hand side sees the pre-claim status.
    lease_expiry_count = j.lease_expiry_count
      + CASE WHEN j.status IN ('ANALYZING', 'GENERATING', 'VALIDATING') THEN 1 ELSE 0 END,
    claimed_at = now(),
    lease_expires_at = now() + make_interval(secs => p_lease_seconds),
    next_attempt_at = NULL,
    worker_token = p_worker_token,
    last_message = 'Claimed by AI worker.',
    updated_at = now()
  FROM candidates AS c
  WHERE j.id = c.id
  RETURNING j.*;
END;
$$;

-- CREATE OR REPLACE keeps 014's grants; restate them so this file is self-describing.
REVOKE ALL ON FUNCTION public.claim_ai_generation_jobs(uuid, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ai_generation_jobs(uuid, integer, integer) TO service_role;

-- ---------------------------------------------------------------------------
-- Legacy reconciliation (read-only report)
-- ---------------------------------------------------------------------------
-- Lists READY_FOR_REVIEW jobs with no linked content and jobs closed as
-- legacy_interrupted, with the unlinked content that could belong to them:
-- same company, policy, and source document, created at or after the job, not a
-- per-item regeneration copy. The recommendation is advisory; nothing is changed.

CREATE OR REPLACE FUNCTION public.ai_generation_legacy_reconciliation()
RETURNS TABLE (
  job_id uuid,
  company_id uuid,
  policy_id uuid,
  policy_document_id uuid,
  job_status text,
  closed_reason text,
  job_created_at timestamptz,
  candidate_content_ids uuid[],
  candidate_count integer,
  candidate_distinct_types integer,
  candidates_shared_with_other_jobs boolean,
  recommendation text
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH legacy_jobs AS (
    SELECT j.*
    FROM public.ai_generation_jobs AS j
    WHERE (
        j.status = 'READY_FOR_REVIEW'
        AND NOT EXISTS (SELECT 1 FROM public.generated_content AS linked WHERE linked.job_id = j.id)
      )
      OR j.closed_reason = 'legacy_interrupted'
  ),
  candidates AS (
    SELECT lj.id AS job_id, c.id AS content_id, c.content_type
    FROM legacy_jobs AS lj
    JOIN public.generated_content AS c
      ON c.job_id IS NULL
     AND c.company_id = lj.company_id
     AND c.policy_id = lj.policy_id
     AND c.source_document_id = lj.policy_document_id
     AND c.created_at >= lj.created_at
     AND NOT (c.content ? 'regenerated_from')
     AND c.content_type IN (
       'analysis', 'flashcards', 'grounding', 'key_rules', 'learning_objectives',
       'lessons', 'quiz_questions', 'scenarios', 'summary'
     )
  ),
  shared AS (
    SELECT content_id FROM candidates GROUP BY content_id HAVING count(*) > 1
  ),
  summary AS (
    SELECT
      lj.id,
      COALESCE(array_agg(c.content_id ORDER BY c.content_id) FILTER (WHERE c.content_id IS NOT NULL), '{}') AS ids,
      count(c.content_id)::integer AS n,
      count(DISTINCT c.content_type)::integer AS types,
      bool_or(c.content_id IN (SELECT s.content_id FROM shared AS s)) AS is_shared
    FROM legacy_jobs AS lj
    LEFT JOIN candidates AS c ON c.job_id = lj.id
    GROUP BY lj.id
  )
  SELECT
    lj.id,
    lj.company_id,
    lj.policy_id,
    lj.policy_document_id,
    lj.status,
    lj.closed_reason,
    lj.created_at,
    s.ids,
    s.n,
    s.types,
    COALESCE(s.is_shared, false),
    CASE
      WHEN lj.status = 'READY_FOR_REVIEW' AND s.n = 9 AND s.types = 9 AND NOT COALESCE(s.is_shared, false)
        THEN 'link_candidates'
      WHEN lj.status = 'READY_FOR_REVIEW' AND s.n = 0
        THEN 'close_no_content'
      WHEN lj.status = 'CANCELLED' AND s.n = 0
        THEN 'no_content_found'
      WHEN lj.status = 'CANCELLED'
        THEN 'review_existing_content_before_regenerating'
      ELSE 'manual_review'
    END
  FROM legacy_jobs AS lj
  JOIN summary AS s ON s.id = lj.id
  ORDER BY lj.created_at;
$$;

-- ---------------------------------------------------------------------------
-- Legacy resolution (one job at a time, after human review)
-- ---------------------------------------------------------------------------

-- Links exactly one unlinked row of each of the nine content types to a legacy
-- READY_FOR_REVIEW job. The 016 trigger then derives the job's review status.
CREATE OR REPLACE FUNCTION public.link_legacy_ai_job_content(p_job_id uuid, p_content_ids uuid[])
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_job public.ai_generation_jobs%ROWTYPE;
  v_matching integer;
  v_types integer;
BEGIN
  SELECT * INTO v_job FROM public.ai_generation_jobs AS j WHERE j.id = p_job_id FOR UPDATE;

  IF NOT FOUND OR v_job.status <> 'READY_FOR_REVIEW' THEN
    RAISE EXCEPTION 'Only a READY_FOR_REVIEW job can be linked to legacy content.';
  END IF;

  IF EXISTS (SELECT 1 FROM public.generated_content AS c WHERE c.job_id = p_job_id) THEN
    RAISE EXCEPTION 'Job already has linked content; it is not a legacy job.';
  END IF;

  IF p_content_ids IS NULL OR cardinality(p_content_ids) <> 9
    OR (SELECT count(DISTINCT id) FROM unnest(p_content_ids) AS t(id)) <> 9 THEN
    RAISE EXCEPTION 'Exactly nine distinct content ids are required.';
  END IF;

  -- Lock the rows first (FOR UPDATE cannot be combined with aggregates).
  PERFORM 1 FROM public.generated_content AS c WHERE c.id = ANY (p_content_ids) FOR UPDATE;

  SELECT count(*), count(DISTINCT c.content_type)
  INTO v_matching, v_types
  FROM public.generated_content AS c
  WHERE c.id = ANY (p_content_ids)
    AND c.job_id IS NULL
    AND c.company_id = v_job.company_id
    AND c.policy_id = v_job.policy_id
    AND c.source_document_id = v_job.policy_document_id
    AND NOT (c.content ? 'regenerated_from')
    AND c.content_type IN (
      'analysis', 'flashcards', 'grounding', 'key_rules', 'learning_objectives',
      'lessons', 'quiz_questions', 'scenarios', 'summary'
    );

  IF v_matching <> 9 OR v_types <> 9 THEN
    RAISE EXCEPTION 'Content must be nine unlinked original rows, one per content type, for this job''s company, policy, and document.';
  END IF;

  UPDATE public.generated_content AS c
  SET job_id = p_job_id, updated_at = now()
  WHERE c.id = ANY (p_content_ids);

  RETURN (SELECT j.status FROM public.ai_generation_jobs AS j WHERE j.id = p_job_id);
END;
$$;

-- Closes a legacy READY_FOR_REVIEW job that has no linked content so the document
-- can be generated again. Content rows are left exactly as they are.
CREATE OR REPLACE FUNCTION public.close_legacy_ai_generation_job(p_job_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.ai_generation_jobs AS j
  SET
    status = 'CANCELLED',
    closed_reason = 'legacy_closed_manually',
    last_message = 'Closed during legacy reconciliation. Existing content is unchanged; generation may be requested again.',
    updated_at = now()
  WHERE j.id = p_job_id
    AND j.status = 'READY_FOR_REVIEW'
    AND NOT EXISTS (SELECT 1 FROM public.generated_content AS c WHERE c.job_id = j.id);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only a READY_FOR_REVIEW job without linked content can be closed this way.';
  END IF;

  RETURN 'CANCELLED';
END;
$$;

REVOKE ALL ON FUNCTION public.ai_generation_legacy_reconciliation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.link_legacy_ai_job_content(uuid, uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.close_legacy_ai_generation_job(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_generation_legacy_reconciliation() TO service_role;
GRANT EXECUTE ON FUNCTION public.link_legacy_ai_job_content(uuid, uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.close_legacy_ai_generation_job(uuid) TO service_role;
