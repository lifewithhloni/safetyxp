-- Phase 8 follow-up: AI job review lifecycle and generated_content.job_id integrity.
-- Additive migration; requires 014 and 015. Do not apply to a database until reviewed and tested.
--
-- A. generated_content.job_id integrity
--    * A composite foreign key (job_id, company_id) -> ai_generation_jobs (id, company_id)
--      replaces 014's single-column key, so a job link can never cross companies.
--    * Client roles lose INSERT/UPDATE on job_id (column privileges). Only service_role,
--      through complete_ai_generation_job, assigns it. The existing review workflow
--      (admins updating status/content through RLS) is unchanged.
--
-- B. Job review lifecycle
--    A job's status after generation is derived from the review state of its own
--    linked content rows, maintained by a trigger on generated_content:
--      READY_FOR_REVIEW  while any linked row is still pending review
--      REJECTED          review complete and any row rejected (or every row deleted)
--      PUBLISHED         review complete and every row published
--      APPROVED          review complete, every row approved or published
--    READY_FOR_REVIEW stays in the 015 active-job index, so no second generation can
--    start while content is under review; once review completes the job leaves the
--    active set and a new generation may be requested. This supersedes the lifecycle
--    note in 015, where no code path ever set APPROVED or PUBLISHED on a job.
--
--    Jobs completed before 014 have content with job_id NULL; they cannot be linked
--    safely and are left unchanged (a NOTICE reports how many still block regeneration).

-- ---------------------------------------------------------------------------
-- A. job_id integrity
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.generated_content AS c
    JOIN public.ai_generation_jobs AS j ON j.id = c.job_id
    WHERE c.company_id IS DISTINCT FROM j.company_id
  ) THEN
    RAISE EXCEPTION
      'Cannot add the generated_content job/company foreign key: some rows link to a job owned by a different company. Resolve them before applying this migration.';
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.ai_generation_jobs'::regclass
      AND conname = 'ai_generation_jobs_id_company_id_key'
  ) THEN
    ALTER TABLE public.ai_generation_jobs
      ADD CONSTRAINT ai_generation_jobs_id_company_id_key UNIQUE (id, company_id);
  END IF;
END;
$$;

-- Superseded by the composite key below (both null the link when a job is deleted).
ALTER TABLE public.generated_content
  DROP CONSTRAINT IF EXISTS generated_content_job_id_fkey;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.generated_content'::regclass
      AND conname = 'generated_content_job_company_fkey'
  ) THEN
    -- MATCH SIMPLE: rows with job_id NULL are not checked. Deleting a job clears
    -- only job_id (requires PostgreSQL 15+), keeping the content and its company.
    ALTER TABLE public.generated_content
      ADD CONSTRAINT generated_content_job_company_fkey
      FOREIGN KEY (job_id, company_id)
      REFERENCES public.ai_generation_jobs (id, company_id)
      ON DELETE SET NULL (job_id);
  END IF;
END;
$$;

-- Application usage checked: admins update status/updated_at through the user-scoped
-- client (services/ai/ai-review.service.ts); all inserts use the service-role client.
REVOKE INSERT, UPDATE ON public.generated_content FROM PUBLIC, anon, authenticated;

GRANT INSERT (
  id, company_id, policy_id, campaign_id, content_type, content, status,
  source_document_id, created_by, created_at, updated_at
) ON public.generated_content TO authenticated;

GRANT UPDATE (
  company_id, policy_id, campaign_id, content_type, content, status,
  source_document_id, created_by, updated_at
) ON public.generated_content TO authenticated;

GRANT ALL ON public.generated_content TO service_role;

-- ---------------------------------------------------------------------------
-- B. Job review lifecycle
-- ---------------------------------------------------------------------------

-- Allow REJECTED as a job status. The 004 check constraint is unnamed in the SQL, so
-- find every status check on the table (by its definition) instead of trusting a name.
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
    'FAILED', 'APPROVED', 'PUBLISHED', 'REJECTED'
  ));

-- Review status a job should have, derived from its linked content rows.
-- Any content status other than APPROVED, PUBLISHED, or REJECTED counts as pending.
CREATE OR REPLACE FUNCTION public.derive_ai_generation_job_review_status(p_job_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN count(*) FILTER (WHERE c.status NOT IN ('APPROVED', 'PUBLISHED', 'REJECTED')) > 0 THEN 'READY_FOR_REVIEW'
    WHEN count(*) = 0 OR count(*) FILTER (WHERE c.status = 'REJECTED') > 0 THEN 'REJECTED'
    WHEN count(*) FILTER (WHERE c.status = 'PUBLISHED') = count(*) THEN 'PUBLISHED'
    ELSE 'APPROVED'
  END
  FROM public.generated_content AS c
  WHERE c.job_id = p_job_id;
$$;

-- Runs with the owner's rights because client roles cannot update ai_generation_jobs
-- (015). It only ever writes the derived review status of the affected jobs.
CREATE OR REPLACE FUNCTION public.sync_ai_generation_job_review_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job_ids uuid[];
  v_job_id uuid;
  v_job public.ai_generation_jobs%ROWTYPE;
  v_next text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_job_ids := ARRAY[OLD.job_id];
  ELSE
    v_job_ids := ARRAY[OLD.job_id, NEW.job_id];
  END IF;

  FOR v_job_id IN
    SELECT DISTINCT id FROM unnest(v_job_ids) AS t(id) WHERE id IS NOT NULL ORDER BY id
  LOOP
    -- The row lock serialises concurrent reviews of the same job; the next
    -- statement then sees every committed sibling review.
    SELECT * INTO v_job
    FROM public.ai_generation_jobs AS j
    WHERE j.id = v_job_id
    FOR UPDATE;

    -- Jobs still being generated (or FAILED) are owned by the worker protocol.
    IF NOT FOUND OR v_job.status NOT IN ('READY_FOR_REVIEW', 'APPROVED', 'PUBLISHED', 'REJECTED') THEN
      CONTINUE;
    END IF;

    v_next := public.derive_ai_generation_job_review_status(v_job_id);

    IF v_next = v_job.status THEN
      CONTINUE;
    END IF;

    -- Re-opening a finished review must not create a second active job for the document.
    IF v_next = 'READY_FOR_REVIEW' AND EXISTS (
      SELECT 1
      FROM public.ai_generation_jobs AS other
      WHERE other.id <> v_job.id
        AND other.company_id = v_job.company_id
        AND other.policy_id = v_job.policy_id
        AND other.policy_document_id = v_job.policy_document_id
        AND other.status IN ('QUEUED', 'ANALYZING', 'GENERATING', 'VALIDATING', 'READY_FOR_REVIEW')
    ) THEN
      RAISE EXCEPTION 'Cannot reopen review: a newer AI generation job is active for this policy document.'
        USING ERRCODE = 'check_violation';
    END IF;

    UPDATE public.ai_generation_jobs AS j
    SET
      status = v_next,
      last_message = CASE v_next
        WHEN 'READY_FOR_REVIEW' THEN 'Ready for review.'
        WHEN 'APPROVED' THEN 'Review complete: content approved.'
        WHEN 'PUBLISHED' THEN 'Review complete: content published.'
        ELSE 'Review complete: content rejected. A new generation may be requested.'
      END,
      updated_at = now()
    WHERE j.id = v_job.id;
  END LOOP;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.derive_ai_generation_job_review_status(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_ai_generation_job_review_status() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS sync_ai_generation_job_review_status ON public.generated_content;

CREATE TRIGGER sync_ai_generation_job_review_status
AFTER UPDATE OF status, job_id OR DELETE ON public.generated_content
FOR EACH ROW
EXECUTE FUNCTION public.sync_ai_generation_job_review_status();

-- Backfill jobs whose linked content was reviewed before this trigger existed.
-- Jobs without linked rows (generated before 014) are skipped: an empty set must
-- not be read as "every row deleted".
UPDATE public.ai_generation_jobs AS j
SET
  status = public.derive_ai_generation_job_review_status(j.id),
  updated_at = now()
WHERE j.status = 'READY_FOR_REVIEW'
  AND EXISTS (SELECT 1 FROM public.generated_content AS c WHERE c.job_id = j.id)
  AND public.derive_ai_generation_job_review_status(j.id) <> 'READY_FOR_REVIEW';

DO $$
DECLARE
  v_legacy integer;
BEGIN
  SELECT count(*) INTO v_legacy
  FROM public.ai_generation_jobs AS j
  WHERE j.status = 'READY_FOR_REVIEW'
    AND NOT EXISTS (SELECT 1 FROM public.generated_content AS c WHERE c.job_id = j.id);

  IF v_legacy > 0 THEN
    RAISE NOTICE '% READY_FOR_REVIEW job(s) have no linked content (generated before migration 014) and still block regeneration for their documents. Review them manually.', v_legacy;
  END IF;
END;
$$;
