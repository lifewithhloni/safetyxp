-- Phase 8: Durable AI generation jobs
-- Additive migration. Do not apply to a database until reviewed and tested.
--
-- Worker protocol (all functions are service_role only):
--   1. claim_ai_generation_jobs      -> atomically leases QUEUED or lease-expired jobs
--                                       with FOR UPDATE SKIP LOCKED and a fresh worker token.
--   2. advance_ai_generation_job     -> progress update + lease renewal, only while the
--                                       caller's worker token still owns the job.
--   3. complete_ai_generation_job    -> one transaction: inserts all nine generated_content
--                                       rows and marks the job READY_FOR_REVIEW.
--   4. fail_ai_generation_job        -> re-queues (bounded retries) or fails the job, only
--                                       while the caller's worker token still owns the job.
--
-- A claim always issues a new worker token, so a stale worker whose lease was
-- reclaimed can never change the job's status or persist content.
-- The maximum number of attempts (3) is enforced here, not by the caller.

-- ---------------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------------

-- Track worker ownership and bounded retry attempts.
ALTER TABLE public.ai_generation_jobs
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS worker_token uuid,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;

ALTER TABLE public.ai_generation_jobs
  DROP CONSTRAINT IF EXISTS ai_generation_jobs_attempt_count_check;

ALTER TABLE public.ai_generation_jobs
  ADD CONSTRAINT ai_generation_jobs_attempt_count_check
  CHECK (attempt_count >= 0);

-- Link generated output to its originating AI job.
-- Nullable so existing rows remain valid.
ALTER TABLE public.generated_content
  ADD COLUMN IF NOT EXISTS job_id uuid
  REFERENCES public.ai_generation_jobs(id) ON DELETE SET NULL;

-- Ensure existing data does not contain duplicate job/content-type pairs
-- before creating the uniqueness rule.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.generated_content
    WHERE job_id IS NOT NULL
    GROUP BY job_id, content_type
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Cannot add generated-content uniqueness rule: duplicate job/content_type pairs exist.';
  END IF;
END;
$$;

-- Defence in depth against duplicate content per job. Atomicity of the
-- nine-row write comes from complete_ai_generation_job, not from this index.
CREATE UNIQUE INDEX IF NOT EXISTS
  idx_generated_content_job_content_type
ON public.generated_content (job_id, content_type)
WHERE job_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Queue indexes
-- ---------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_ai_generation_jobs_queue
ON public.ai_generation_jobs (created_at)
WHERE status = 'QUEUED';

CREATE INDEX IF NOT EXISTS idx_ai_generation_jobs_expired_lease
ON public.ai_generation_jobs (lease_expires_at)
WHERE status IN ('ANALYZING', 'GENERATING', 'VALIDATING');

-- ---------------------------------------------------------------------------
-- claim_ai_generation_jobs
-- ---------------------------------------------------------------------------
-- Claims QUEUED jobs that are due, and in-progress jobs whose lease expired
-- (worker crashed or timed out). In-progress jobs created before this
-- migration have no lease; they are treated as expired 30 minutes after their
-- last update. Expired jobs that already used every attempt are marked FAILED.

DROP FUNCTION IF EXISTS public.claim_ai_generation_jobs(uuid, integer, integer);

CREATE FUNCTION public.claim_ai_generation_jobs(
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

  WITH exhausted AS (
    SELECT j.id
    FROM public.ai_generation_jobs AS j
    WHERE j.status IN ('ANALYZING', 'GENERATING', 'VALIDATING')
      AND j.attempt_count >= 3
      AND COALESCE(j.lease_expires_at, j.updated_at + interval '30 minutes') < now()
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.ai_generation_jobs AS j
  SET
    status = 'FAILED',
    last_message = 'Generation failed. Please retry.',
    lease_expires_at = NULL,
    next_attempt_at = NULL,
    updated_at = now()
  FROM exhausted AS e
  WHERE j.id = e.id;

  RETURN QUERY
  WITH candidates AS (
    SELECT j.id
    FROM public.ai_generation_jobs AS j
    WHERE j.attempt_count < 3
      AND (
        (
          j.status = 'QUEUED'
          AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= now())
        )
        OR (
          j.status IN ('ANALYZING', 'GENERATING', 'VALIDATING')
          AND COALESCE(j.lease_expires_at, j.updated_at + interval '30 minutes') < now()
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

-- ---------------------------------------------------------------------------
-- advance_ai_generation_job
-- ---------------------------------------------------------------------------
-- Returns false when the caller no longer owns the job; the worker must stop.

CREATE OR REPLACE FUNCTION public.advance_ai_generation_job(
  p_job_id uuid,
  p_worker_token uuid,
  p_status text,
  p_message text,
  p_lease_seconds integer DEFAULT 600
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF p_job_id IS NULL OR p_worker_token IS NULL THEN
    RAISE EXCEPTION 'Job id and worker token are required';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('ANALYZING', 'GENERATING', 'VALIDATING') THEN
    RAISE EXCEPTION 'Invalid in-progress status';
  END IF;

  IF p_lease_seconds IS NULL OR p_lease_seconds < 60 OR p_lease_seconds > 1800 THEN
    RAISE EXCEPTION 'Lease duration must be between 60 and 1800 seconds';
  END IF;

  UPDATE public.ai_generation_jobs AS j
  SET
    status = p_status,
    last_message = p_message,
    lease_expires_at = now() + make_interval(secs => p_lease_seconds),
    updated_at = now()
  WHERE j.id = p_job_id
    AND j.worker_token = p_worker_token
    AND j.status IN ('ANALYZING', 'GENERATING', 'VALIDATING');

  RETURN FOUND;
END;
$$;

-- ---------------------------------------------------------------------------
-- complete_ai_generation_job
-- ---------------------------------------------------------------------------
-- Persists exactly one row per content type and marks the job ready, in a
-- single transaction: either all nine rows and the status change commit, or
-- nothing does. Ownership columns (company, policy, campaign, document,
-- creator) are copied from the locked job row, never from the caller.
-- Returns 'completed', 'already_completed', 'not_owner' or 'not_found'.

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

-- ---------------------------------------------------------------------------
-- fail_ai_generation_job
-- ---------------------------------------------------------------------------
-- Retryable failures re-queue the job with a backoff while attempts remain;
-- otherwise the job is FAILED. Returns 'QUEUED', 'FAILED' or 'not_owner'.

CREATE OR REPLACE FUNCTION public.fail_ai_generation_job(
  p_job_id uuid,
  p_worker_token uuid,
  p_message text,
  p_retryable boolean DEFAULT true,
  p_retry_delay_seconds integer DEFAULT 60
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_status text;
BEGIN
  IF p_job_id IS NULL OR p_worker_token IS NULL THEN
    RAISE EXCEPTION 'Job id and worker token are required';
  END IF;

  IF p_retry_delay_seconds IS NULL OR p_retry_delay_seconds < 0 OR p_retry_delay_seconds > 3600 THEN
    RAISE EXCEPTION 'Retry delay must be between 0 and 3600 seconds';
  END IF;

  UPDATE public.ai_generation_jobs AS j
  SET
    status = CASE
      WHEN COALESCE(p_retryable, false) AND j.attempt_count < 3 THEN 'QUEUED'
      ELSE 'FAILED'
    END,
    next_attempt_at = CASE
      WHEN COALESCE(p_retryable, false) AND j.attempt_count < 3
        THEN now() + make_interval(secs => p_retry_delay_seconds)
      ELSE NULL
    END,
    worker_token = CASE
      WHEN COALESCE(p_retryable, false) AND j.attempt_count < 3 THEN NULL
      ELSE j.worker_token
    END,
    last_message = p_message,
    lease_expires_at = NULL,
    updated_at = now()
  WHERE j.id = p_job_id
    AND j.worker_token = p_worker_token
    AND j.status IN ('ANALYZING', 'GENERATING', 'VALIDATING')
  RETURNING j.status INTO v_status;

  IF NOT FOUND THEN
    RETURN 'not_owner';
  END IF;

  RETURN v_status;
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges: worker functions are callable by service_role only.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.claim_ai_generation_jobs(uuid, integer, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.advance_ai_generation_job(uuid, uuid, text, text, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_ai_generation_job(uuid, uuid, jsonb, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_ai_generation_job(uuid, uuid, text, boolean, integer)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.claim_ai_generation_jobs(uuid, integer, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.advance_ai_generation_job(uuid, uuid, text, text, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_ai_generation_job(uuid, uuid, jsonb, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_ai_generation_job(uuid, uuid, text, boolean, integer)
  TO service_role;
