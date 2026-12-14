-- ROLLBACK for migration 035_ai_generation_quotas.sql. NOT a migration: run manually only,
-- for example: psql -v ON_ERROR_STOP=1 -f 035_ai_generation_quotas.rollback.sql
--
-- WARNING: revert the Stage S2.1 application code (the worker's five-argument claim call) BEFORE
-- running this rollback: afterwards only the three-argument claim exists again.
--
-- Removes exactly what migration 035 created: the quota-aware claim, the reservation function and
-- the counter table (with today's and earlier counters: daily quotas are no longer enforced after
-- this). Restores claim_ai_generation_jobs(uuid, integer, integer) exactly as migration 017 defined
-- it, with its grants. Job rows, their attempt counts and every other object are unchanged.

begin;

-- 0. Refuse unless migration 035 is fully applied.

do $$
begin
  if to_regprocedure('public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer)') is null
    or to_regprocedure('public.reserve_ai_generation_attempt(uuid, date, integer, integer)') is null
    or to_regclass('public.ai_generation_quota_counters') is null then
    raise exception 'rollback_035_refused: migration 035 is not (fully) applied';
  end if;
  if to_regprocedure('public.claim_ai_generation_jobs(uuid, integer, integer)') is not null then
    raise exception 'rollback_035_refused: a three-argument claim already exists';
  end if;
end $$;

-- 1. The quota-aware claim, then the reservation and the counters.

drop function public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer);
drop function public.reserve_ai_generation_attempt(uuid, date, integer, integer);
drop table public.ai_generation_quota_counters;

-- 2. The migration 017 claim, byte-for-byte, with its grants.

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

commit;
