-- Phase 8 follow-up: AI job access hardening and enqueue uniqueness.
-- Additive migration; requires 014. Do not apply to a database until reviewed and tested.
--
-- 1. Company admins keep read access to their company's jobs but can no longer
--    insert, update, or delete them. Job state (status, attempt_count,
--    worker_token, claimed_at, lease_expires_at, next_attempt_at) is written
--    only by service_role through the enqueue service and the 014 worker RPCs.
--    Application usage checked: the only user-scoped access is the read in
--    app/api/ai/jobs/[jobId]/route.ts; every write uses the service-role client.
-- 2. At most one active job per (company, policy, policy document), enforced by
--    the database so concurrent enqueue requests cannot create duplicates.

-- ---------------------------------------------------------------------------
-- 1. Read-only access for company admins
-- ---------------------------------------------------------------------------

-- 004 granted admins FOR ALL (read and write). Replace it with SELECT only.
DROP POLICY IF EXISTS "Admins can manage ai generation jobs" ON public.ai_generation_jobs;
DROP POLICY IF EXISTS "Admins can read ai generation jobs" ON public.ai_generation_jobs;

CREATE POLICY "Admins can read ai generation jobs"
ON public.ai_generation_jobs
FOR SELECT
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.company_id = ai_generation_jobs.company_id
      AND p.role IN ('admin', 'super_admin')
  )
);

-- Defence in depth: with no write policy RLS already denies writes, but also
-- remove the table privileges so a future permissive policy cannot re-open them.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.ai_generation_jobs FROM PUBLIC, anon, authenticated;
REVOKE SELECT ON public.ai_generation_jobs FROM PUBLIC, anon;

-- Clients may read job progress, but not worker ownership or lease metadata.
REVOKE SELECT ON public.ai_generation_jobs FROM authenticated;
GRANT SELECT (
  id,
  company_id,
  policy_id,
  policy_document_id,
  campaign_id,
  created_by,
  status,
  last_message,
  attempt_count,
  created_at,
  updated_at
) ON public.ai_generation_jobs TO authenticated;

GRANT ALL ON public.ai_generation_jobs TO service_role;

-- ---------------------------------------------------------------------------
-- 2. One active job per company / policy / policy document
-- ---------------------------------------------------------------------------
-- "Active" matches the statuses createAiGenerationJob already de-duplicates on.
-- Every worker transition (claim, advance, retry re-queue, complete) keeps the
-- same row inside this set; a job leaves it only by becoming FAILED, APPROVED,
-- or PUBLISHED, after which a new job may be enqueued.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.ai_generation_jobs
    WHERE status IN ('QUEUED', 'ANALYZING', 'GENERATING', 'VALIDATING', 'READY_FOR_REVIEW')
    GROUP BY company_id, policy_id, policy_document_id
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Cannot add active AI job uniqueness rule: multiple active jobs exist for the same policy document. Resolve them before applying this migration.';
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_generation_jobs_one_active_per_document
ON public.ai_generation_jobs (company_id, policy_id, policy_document_id)
WHERE status IN ('QUEUED', 'ANALYZING', 'GENERATING', 'VALIDATING', 'READY_FOR_REVIEW');
