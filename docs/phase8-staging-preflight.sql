-- Phase 8 staging preflight: read-only checks before applying migrations 014-017.
--
-- Every statement below is a read-only query: a SELECT, or a WITH ... SELECT. Nothing
-- here inserts, updates, deletes, creates, locks, or calls a function that changes state.
--
-- ROLLOUT WINDOW (operator checks; this script cannot perform or verify any of them)
-- ---------------------------------------------------------------------------------
-- R1. Confirm which application version Staging runs, and whether anything invokes the
--     AI worker: an external scheduler, pg_cron, a deployment calling
--     /api/cron/process-ai-jobs, or any client calling the worker functions.
-- R2. From this preflight until BOTH (a) 017 is applied and verified AND (b) the new
--     application version from R7 is deployed and confirmed live, pause the worker and
--     every scheduler that triggers it, and freeze policy-document uploads and AI
--     generation. Do not lift the freeze between (a) and (b).
--     Reason: with 014 applied but not 017, 014's claim function picks up every QUEUED
--     job (including never-requested uploads) and reclaims lease-less legacy jobs after
--     30 minutes; the pre-Phase 8 generate route also creates lease-less jobs and
--     unlinked content, and keeps doing so after 017 until the new application
--     replaces it. Any of these makes this preflight stale.
-- R3. Re-run checks 00 through 8 immediately before applying migrations.
-- R4. Apply only migrations that check 0 shows absent, in order 014 -> 015 -> 016 -> 017.
-- R5. Never re-apply a migration once check 0 reports it as applied (this follows from
--     R4). In particular, never re-apply 014 or 016 once 017 is in place: re-running
--     014 restores 014's claim function, and re-running 016 replaces 017's status check
--     with one that has no CANCELLED.
-- R6. Stop if check 0 shows a partial or unexpected migration state, and investigate
--     before proceeding.
-- R7. Deploy application code that uses generation_requested_at only after 017 has been
--     applied and verified. Keep the R2 freeze in place until this deployment is live.
-- Not checked here (visibility only; neither can make a migration fail):
--   * In-progress jobs with an expired 014 lease: 017's claim reclaims each once or
--     marks it FAILED; this is designed behavior, not a migration step.
--   * Jobs moved by 016's review-status backfill: its UPDATE only sets statuses inside
--     the 016 set and only moves jobs out of the 015 active set.
--
-- Run order: run check 00 (execution role) first and confirm visibility as described
-- there. Check 0b is a mandatory gate. Run it before any of checks 4-8 and apply
-- its stop rules (see check 0b) before running or relying on them.
--
-- Execution role: complete read visibility is required
-- ----------------------------------------------------
-- Do not assume which database role a client runs as; confirm it with check 00
-- before trusting any result. The role must be able to read every row and every
-- column of public.ai_generation_jobs and public.generated_content:
-- * Row-level security is enabled on both tables (002, 004). Unless the role bypasses
--   RLS (superuser, BYPASSRLS, or table owner without FORCE ROW LEVEL SECURITY), the
--   policies silently filter rows. A filtered run still succeeds and returns counts
--   that look valid but are incomplete; such results are not trustworthy.
-- * 015 limits authenticated to column-level SELECT on ai_generation_jobs, and other
--   roles may have similar limits. Missing column privileges make the to_jsonb(row)
--   and direct column reads below fail with a permission error rather than return
--   partial data; do not work around such an error with a narrower query, since the
--   result would no longer match the migration guards.
-- * information_schema views only list objects the current role has privileges on, so
--   catalog checks here read pg_catalog instead, which is not filtered that way.
--
-- Suggested: run each statement on its own and save the output for the rollout record.
--
-- Schema assumptions
-- ------------------
-- * ai_generation_jobs (004) and generated_content (001) exist with their 001/004
--   columns. These are referenced directly.
-- * Columns added by 014 (attempt_count, lease_expires_at, claimed_at, next_attempt_at,
--   generated_content.job_id) and by 017 (generation_requested_at, lease_expiry_count,
--   closed_reason) may not exist yet on staging. They are read through
--   to_jsonb(row) ->> 'column', which yields NULL when the column is absent instead of
--   raising an error. Check 0 reports which of them exist, so a NULL can be read
--   correctly. Where a missing column is coalesced, the fallback equals the column's
--   DEFAULT in the migration that adds it (attempt_count and lease_expiry_count
--   DEFAULT 0), i.e. the value every existing row receives when that migration runs.
-- * to_jsonb is only used internally to look up named keys; whole rows are never
--   returned. worker_token is never selected. (Building to_jsonb(row) still needs
--   SELECT on every column, worker_token included; see "Execution role" above.)
-- * job_id is cast with (to_jsonb(...) ->> 'job_id')::uuid in checks 4, 4b, 4c, 7, 8a,
--   and 8b.
--   ai_generation_jobs.id is uuid (004) and 014 adds generated_content.job_id as uuid,
--   so on a schema matching the migrations the text is always a valid uuid and the cast
--   cannot fail. A malformed value is only possible through drift: a pre-existing
--   job_id of another type, which 014's ADD COLUMN IF NOT EXISTS would silently keep.
--   In that state the 016 guard (j.id = c.job_id) itself fails with a type error, so
--   no tolerant comparison could mirror it. The cast is therefore kept on purpose: a
--   malformed value raises "invalid input syntax for type uuid" instead of being
--   silently excluded. Check 0b reports both column types and is the mandatory gate for
--   checks 4-8; its stop rules are listed with check 0b.
-- * Status literals added by later migrations (REJECTED in 016, CANCELLED in 017) are
--   plain string comparisons; they match nothing before those migrations and never
--   error.
-- * Every statement was reviewed to run on a database with only 001-013 applied: no
--   statement references a 014-017 column, index, constraint, trigger, or function
--   directly, and catalog lookups for a missing name return false or NULL rather than
--   raising.

-- ===========================================================================
-- 00. Execution-role diagnostic (run first)
-- ===========================================================================
-- Reports who the session runs as and the RLS-relevant facts for both tables, so the
-- operator can confirm complete read visibility before trusting any other check.
-- Returns one row per table. No credentials are selected (pg_roles masks passwords;
-- rolpassword is not read).
-- This query alone does NOT prove complete row visibility. Visibility is complete on a
-- table only if one of these holds, and the operator must confirm which:
--   * current_role_is_superuser or current_role_has_bypassrls is true (both bypass
--     RLS, including FORCE ROW LEVEL SECURITY); or
--   * rls_enabled is false for that table; or
--   * the role owns the table and rls_forced is false. current_user_is_owner only
--     reports direct ownership; ownership inherited through role membership also
--     counts but must be confirmed manually.
-- RLS policies that happen to show every row do not count: they cannot be verified
-- here. has_table_select false means the to_jsonb(row) checks will fail unless
-- column-level SELECT covers every column. Confirm one visibility condition and full
-- SELECT access for EACH table; if either table fails, stop and fix the execution role.
SELECT
  current_user AS current_user_name,
  session_user AS session_user_name,
  r.rolsuper AS current_role_is_superuser,
  r.rolbypassrls AS current_role_has_bypassrls,
  expected.table_name,
  owner_role.rolname AS table_owner,
  owner_role.rolname = current_user AS current_user_is_owner,
  cls.relrowsecurity AS rls_enabled,
  cls.relforcerowsecurity AS rls_forced,
  has_table_privilege(cls.oid, 'SELECT') AS has_table_select
FROM pg_catalog.pg_roles AS r
CROSS JOIN (
  VALUES ('ai_generation_jobs'), ('generated_content')
) AS expected (table_name)
LEFT JOIN pg_catalog.pg_class AS cls
  ON cls.oid = to_regclass('public.' || expected.table_name)
LEFT JOIN pg_catalog.pg_roles AS owner_role
  ON owner_role.oid = cls.relowner
WHERE r.rolname = current_user
ORDER BY expected.table_name;

-- ===========================================================================
-- 0. Schema state: which Phase 8 objects already exist
-- ===========================================================================
-- Detects which of 014-017 have already been applied, by the objects each migration
-- creates. Needed to interpret every later check (a missing column reads as NULL) and
-- as a fallback when no migration history table exists (check 2).
-- Columns are looked up in pg_attribute, not information_schema.columns, so a column
-- the current role cannot read is still reported as present. to_regclass returns NULL
-- (not an error) if a table is missing. Constraints are named "table.constraint" and
-- looked up on that table only, the same way as columns.
-- Interpretation: treat a migration as applied only if every row listed for it is
-- present (except generated_content_job_id_fkey, see below), and as absent only if
-- none is. Any other mix is a partial or unexpected state: stop (see Rollout window).
-- claim_ai_generation_jobs is created by 014 and replaced by 017 under the same name,
-- so its row cannot tell 014 and 017 apart.
-- generated_content_job_id_fkey is the single-column key 014 creates with job_id; 016
-- drops it and replaces it with generated_content_job_company_fkey. Expected: present
-- after 014 and before 016; absent before 014 and after 016. If job_id is present but
-- neither key exists, job_id was not created by 014, and orphaned links are possible
-- (check 4c).
SELECT
  expected.migration,
  expected.object_kind,
  expected.object_name,
  CASE expected.object_kind
    WHEN 'column' THEN EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute AS a
      WHERE a.attrelid = to_regclass('public.' || split_part(expected.object_name, '.', 1))
        AND a.attname = split_part(expected.object_name, '.', 2)
        AND a.attnum > 0
        AND NOT a.attisdropped
    )
    WHEN 'index' THEN EXISTS (
      SELECT 1 FROM pg_catalog.pg_indexes AS i
      WHERE i.schemaname = 'public' AND i.indexname = expected.object_name
    )
    WHEN 'constraint' THEN EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS con
      WHERE con.conrelid = to_regclass('public.' || split_part(expected.object_name, '.', 1))
        AND con.conname = split_part(expected.object_name, '.', 2)
    )
    WHEN 'function' THEN EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
      JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = expected.object_name
    )
    WHEN 'trigger' THEN EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger AS t
      WHERE t.tgrelid = to_regclass('public.generated_content')
        AND t.tgname = expected.object_name
        AND NOT t.tgisinternal
    )
  END AS present
FROM (
  VALUES
    ('014', 'column',     'ai_generation_jobs.attempt_count'),
    ('014', 'column',     'ai_generation_jobs.lease_expires_at'),
    ('014', 'column',     'ai_generation_jobs.claimed_at'),
    ('014', 'column',     'ai_generation_jobs.next_attempt_at'),
    ('014', 'column',     'generated_content.job_id'),
    ('014', 'constraint', 'generated_content.generated_content_job_id_fkey'),
    ('014', 'constraint', 'ai_generation_jobs.ai_generation_jobs_attempt_count_check'),
    ('014', 'index',      'idx_generated_content_job_content_type'),
    ('014', 'index',      'idx_ai_generation_jobs_queue'),
    ('014', 'index',      'idx_ai_generation_jobs_expired_lease'),
    ('014', 'function',   'claim_ai_generation_jobs'),
    ('014', 'function',   'advance_ai_generation_job'),
    ('014', 'function',   'complete_ai_generation_job'),
    ('014', 'function',   'fail_ai_generation_job'),
    ('015', 'index',      'idx_ai_generation_jobs_one_active_per_document'),
    ('016', 'constraint', 'ai_generation_jobs.ai_generation_jobs_id_company_id_key'),
    ('016', 'constraint', 'generated_content.generated_content_job_company_fkey'),
    ('016', 'trigger',    'sync_ai_generation_job_review_status'),
    ('016', 'function',   'derive_ai_generation_job_review_status'),
    ('016', 'function',   'sync_ai_generation_job_review_status'),
    ('017', 'column',     'ai_generation_jobs.generation_requested_at'),
    ('017', 'column',     'ai_generation_jobs.lease_expiry_count'),
    ('017', 'column',     'ai_generation_jobs.closed_reason'),
    ('017', 'constraint', 'ai_generation_jobs.ai_generation_jobs_lease_expiry_count_check'),
    ('017', 'constraint', 'ai_generation_jobs.ai_generation_jobs_closed_reason_check'),
    ('017', 'index',      'idx_ai_generation_jobs_requested_queue'),
    ('017', 'function',   'ai_generation_legacy_reconciliation'),
    ('017', 'function',   'link_legacy_ai_job_content'),
    ('017', 'function',   'close_legacy_ai_generation_job')
) AS expected (migration, object_kind, object_name)
ORDER BY expected.migration, expected.object_kind, expected.object_name;

-- 0b. Key column types: MANDATORY GATE. Run this before any of checks 4-8.
-- Detects type drift on the job link. Checks 4, 4b, 4c, 7, 8a, and 8b cast job_id to
-- uuid and compare it with ai_generation_jobs.id; the migrations declare both as uuid
-- (004, 014), and 016's guard and composite foreign key only work when they are.
-- type_matches is false for any other type, including a domain over uuid
-- (conservative). Checks 5 and 6 do not read job_id, but a stop below still applies to
-- them: it means the schema does not match the migrations those checks mirror.
-- Stop rules:
--   * type_matches false on either row: HARD STOP. Do not run or rely on checks 4-8
--     until the drift is resolved.
--   * actual_type NULL for ai_generation_jobs.id: HARD STOP. The table or its key
--     column is missing.
--   * actual_type NULL for generated_content.job_id: expected before 014 (the column
--     does not exist yet); continue. If check 0 shows other 014 objects present, it
--     is a hard stop.
SELECT
  expected.table_name,
  expected.column_name,
  'uuid' AS expected_type,
  format_type(a.atttypid, a.atttypmod) AS actual_type,
  CASE WHEN a.attname IS NULL THEN NULL ELSE a.atttypid = 'uuid'::regtype END AS type_matches
FROM (
  VALUES
    ('ai_generation_jobs', 'id'),
    ('generated_content',  'job_id')
) AS expected (table_name, column_name)
LEFT JOIN pg_catalog.pg_attribute AS a
  ON a.attrelid = to_regclass('public.' || expected.table_name)
 AND a.attname = expected.column_name
 AND a.attnum > 0
 AND NOT a.attisdropped
ORDER BY expected.table_name;

-- ===========================================================================
-- 1. PostgreSQL version
-- ===========================================================================
-- Migration 016 adds generated_content_job_company_fkey with
-- ON DELETE SET NULL (job_id). A column list on SET NULL requires PostgreSQL 15+;
-- on an older server 016 fails. supabase/config.toml targets major version 17.
SELECT
  version() AS version_string,
  current_setting('server_version_num')::integer AS server_version_num,
  current_setting('server_version_num')::integer >= 150000 AS supports_016_on_delete_set_null_column_list;

-- ===========================================================================
-- 2. Migration history
-- ===========================================================================
-- Detects whether a Supabase CLI migration history table exists, and its actual
-- columns. The repository does not show how staging migrations are applied (no
-- supabase db push workflow, no reference to a history table), so neither the table
-- nor its columns are assumed: this lists whatever exists in the supabase_migrations
-- schema. If nothing is returned, migrations were probably applied by hand (for example
-- in the SQL editor); use check 0 as the source of truth instead.
-- Reads pg_catalog rather than information_schema so the listing does not depend on
-- the current role's privileges on that schema; returns no rows (no error) if the
-- schema does not exist.
SELECT
  n.nspname AS table_schema,
  cls.relname AS table_name,
  a.attnum AS ordinal_position,
  a.attname AS column_name,
  format_type(a.atttypid, a.atttypmod) AS data_type
FROM pg_catalog.pg_attribute AS a
JOIN pg_catalog.pg_class AS cls ON cls.oid = a.attrelid
JOIN pg_catalog.pg_namespace AS n ON n.oid = cls.relnamespace
WHERE n.nspname = 'supabase_migrations'
  AND cls.relkind IN ('r', 'p', 'v')
  AND a.attnum > 0
  AND NOT a.attisdropped
ORDER BY cls.relname, a.attnum;

-- 2b. Applied migration versions. Not run by default: run it only if 2 returned
-- supabase_migrations.schema_migrations with a "version" column (and "name", if you
-- uncomment it). Selects the identifying columns only, not any stored statement text.
-- SELECT version /*, name */
-- FROM supabase_migrations.schema_migrations
-- ORDER BY version;

-- ===========================================================================
-- 3. Duplicate active AI generation jobs (blocks migration 015)
-- ===========================================================================
-- Detects document groups that already have more than one active job. 015 raises an
-- exception and aborts if any exist, because it then creates the unique index
-- idx_ai_generation_jobs_one_active_per_document. Status set and grouping columns are
-- copied verbatim from 015. All columns used here exist since 004. If 015 is already
-- applied, the index guarantees this returns no rows.
SELECT
  j.company_id,
  j.policy_id,
  j.policy_document_id,
  count(*) AS active_job_count,
  array_agg(j.id ORDER BY j.created_at) AS job_ids,
  array_agg(j.status ORDER BY j.created_at) AS job_statuses,
  min(j.created_at) AS oldest_created_at,
  max(j.created_at) AS newest_created_at
FROM public.ai_generation_jobs AS j
WHERE j.status IN ('QUEUED', 'ANALYZING', 'GENERATING', 'VALIDATING', 'READY_FOR_REVIEW')
GROUP BY j.company_id, j.policy_id, j.policy_document_id
HAVING count(*) > 1
ORDER BY active_job_count DESC, oldest_created_at;

-- 3b. Job statuses vs. the 016 and 017 status constraints (blocks 016 / 017)
-- 016 drops every status check on ai_generation_jobs and adds a 9-value CHECK; 017 does
-- the same with 10 values. Adding a CHECK re-validates every row, so any status outside
-- the set aborts that migration. The value lists below are copied from
-- 016_phase8_job_review_lifecycle_and_content_job_link.sql (ADD CONSTRAINT
-- ai_generation_jobs_status_check) and 017_phase8_legacy_job_safety.sql (same name).
-- 004's original CHECK allows 8 values, a subset of both, so a violation here means the
-- 004 check was dropped or altered, or REJECTED/CANCELLED rows exist before the
-- migration that introduces them.
-- Interpretation, using check 0's per-migration results (all rows for a migration, not
-- a single column) to see which migrations are still to be applied:
--   * 016 not yet applied: every row must have allowed_by_016 true (this also
--     satisfies 017).
--   * 016 applied, 017 not: every row must have allowed_by_017 true.
--   * both applied: informational; the 017 constraint already enforces the set.
-- Any false value for a migration still to be applied is a HARD STOP. status is
-- NOT NULL (004), so the flags are never NULL on a schema matching the migrations.
SELECT
  j.status,
  count(*) AS job_count,
  j.status IN (
    'QUEUED', 'ANALYZING', 'GENERATING', 'VALIDATING', 'READY_FOR_REVIEW',
    'FAILED', 'APPROVED', 'PUBLISHED', 'REJECTED'
  ) AS allowed_by_016,
  j.status IN (
    'QUEUED', 'ANALYZING', 'GENERATING', 'VALIDATING', 'READY_FOR_REVIEW',
    'FAILED', 'APPROVED', 'PUBLISHED', 'REJECTED', 'CANCELLED'
  ) AS allowed_by_017
FROM public.ai_generation_jobs AS j
GROUP BY j.status
ORDER BY j.status;

-- ===========================================================================
-- 4. generated_content linked to a job owned by a different company (blocks 016)
-- ===========================================================================
-- Detects cross-company job links. 016 raises an exception and aborts if any exist,
-- because it then adds the composite foreign key generated_content_job_company_fkey
-- (job_id, company_id) -> ai_generation_jobs (id, company_id). The join and
-- IS DISTINCT FROM condition match 016's guard. job_id is added by 014: if check 0
-- shows it missing, no row has a link and this correctly returns nothing.
-- The ::uuid cast fails loudly on a malformed job_id rather than skipping the row;
-- see check 0b and the job_id note in the header.
SELECT
  c.id AS content_id,
  c.content_type,
  c.status AS content_status,
  c.company_id AS content_company_id,
  j.id AS job_id,
  j.company_id AS job_company_id,
  c.created_at AS content_created_at
FROM public.generated_content AS c
JOIN public.ai_generation_jobs AS j
  ON j.id = (to_jsonb(c) ->> 'job_id')::uuid
WHERE c.company_id IS DISTINCT FROM j.company_id
ORDER BY c.created_at;

-- 4b. Duplicate (job_id, content_type) pairs (blocks 014). Mirrors 014's guard: 014
-- raises an exception and aborts if any exist, because it then creates the unique index
-- idx_generated_content_job_content_type. Only relevant once job_id exists; with 014
-- unapplied, job_id reads as NULL and the WHERE clause excludes every row. A malformed
-- non-NULL job_id makes the ::uuid cast fail rather than drop out (see check 0b).
SELECT
  (to_jsonb(c) ->> 'job_id')::uuid AS job_id,
  c.content_type,
  count(*) AS row_count,
  array_agg(c.id ORDER BY c.created_at) AS content_ids
FROM public.generated_content AS c
WHERE to_jsonb(c) ->> 'job_id' IS NOT NULL
GROUP BY (to_jsonb(c) ->> 'job_id')::uuid, c.content_type
HAVING count(*) > 1;

-- 4c. Orphaned job links (blocks 016). Detects generated_content rows whose non-NULL
-- job_id matches no ai_generation_jobs.id. 016's guard (check 4) only catches
-- cross-company links and, being an inner join, skips orphans; but 016 then adds
-- generated_content_job_company_fkey, and validating that key fails on any orphaned
-- row, aborting 016. company_id is NOT NULL (001), so under MATCH SIMPLE every row with
-- a job_id is validated. Orphans cannot exist while 014's generated_content_job_id_fkey
-- is in place (it nulls job_id when a job is deleted); they indicate drift, a missing
-- key (check 0), or data loaded with triggers disabled. Every row returned must be
-- resolved before rollout. Rows from 4 and 4c together are exactly those the new key
-- would reject. With 014 unapplied, job_id reads as NULL and nothing is returned; a
-- malformed job_id makes the ::uuid cast fail (see check 0b).
-- Visibility: if RLS or permissions hide rows in ai_generation_jobs, valid links to
-- the hidden jobs appear here as orphans. Do not trust 4c's results unless complete
-- row visibility on both tables has been confirmed (check 00). If it cannot be
-- confirmed, stop and resolve the execution role before interpreting these results.
SELECT
  c.id AS content_id,
  c.company_id,
  (to_jsonb(c) ->> 'job_id')::uuid AS missing_job_id,
  c.content_type,
  c.status AS content_status,
  c.created_at AS content_created_at
FROM public.generated_content AS c
WHERE to_jsonb(c) ->> 'job_id' IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.ai_generation_jobs AS j
    WHERE j.id = (to_jsonb(c) ->> 'job_id')::uuid
  )
ORDER BY c.created_at;

-- ===========================================================================
-- 5. QUEUED jobs: requested retries, requested without attempts, held (017 hold logic)
-- ===========================================================================
-- Forecasts how 017 treats each QUEUED job. 017 sets generation_requested_at =
-- COALESCE(claimed_at, updated_at) on QUEUED jobs with attempt_count > 0 (retries the
-- 014 worker already claimed), and the 017 claim function only picks up QUEUED jobs
-- with generation_requested_at IS NOT NULL. Every other QUEUED job is held until an
-- admin requests generation, which matters because releasing them would bill AI
-- generation for historical uploads.
-- Buckets, evaluated in this order (each label states exactly its CASE condition):
--   requested_retry                attempt_count > 0, whatever generation_requested_at
--                                  holds. Before 017 the timestamp is absent; 017's
--                                  backfill sets it for every such row, so these are
--                                  treated as requested.
--   requested_no_attempts          attempt_count = 0 and generation_requested_at IS NOT
--                                  NULL. Only possible once 017 is applied and an admin
--                                  has requested generation; always empty before 017.
--   held_no_request_no_attempts    attempt_count = 0 and generation_requested_at IS
--                                  NULL (or the column does not exist yet). 017 holds
--                                  these: its claim function never picks them up.
-- A bucket says whether a job is requested, not whether it is claimable right now:
-- the 017 claim also requires attempt_count < 3 and next_attempt_at IS NULL or due
-- (see 5b). attempt_count reads as 0 when 014 is not applied (014's column DEFAULT);
-- 014's CHECK (attempt_count >= 0) rules out negative values.
-- Anomaly after 017: a QUEUED job with attempt_count > 0 and generation_requested_at
-- NULL while the 017 column exists. 017's backfill leaves none, so one appearing later
-- was changed outside the migration; the 017 claim function will never pick it up,
-- although 5a counts it as requested_retry. 5b flags it as
-- retry_not_requested_after_017 for manual review. The flag is false before 017
-- (the column does not exist yet, so the backfill will still set the timestamp).
-- 5a. Summary.
SELECT
  queued.bucket,
  count(*) AS job_count,
  min(queued.created_at) AS oldest_created_at,
  max(queued.created_at) AS newest_created_at
FROM (
  SELECT
    j.created_at,
    CASE
      WHEN COALESCE((to_jsonb(j) ->> 'attempt_count')::integer, 0) > 0
        THEN 'requested_retry'
      WHEN (to_jsonb(j) ->> 'generation_requested_at') IS NOT NULL
        THEN 'requested_no_attempts'
      ELSE 'held_no_request_no_attempts'
    END AS bucket
  FROM public.ai_generation_jobs AS j
  WHERE j.status = 'QUEUED'
) AS queued
GROUP BY queued.bucket
ORDER BY queued.bucket;

-- 5b. Detail, for manual review of individual QUEUED jobs.
SELECT
  j.id AS job_id,
  j.company_id,
  j.policy_id,
  j.policy_document_id,
  COALESCE((to_jsonb(j) ->> 'attempt_count')::integer, 0) AS attempt_count,
  (to_jsonb(j) ->> 'claimed_at')::timestamptz AS claimed_at,
  (to_jsonb(j) ->> 'generation_requested_at')::timestamptz AS generation_requested_at,
  (to_jsonb(j) ->> 'next_attempt_at')::timestamptz AS next_attempt_at,
  -- "?" tests that the 017 column exists (to_jsonb keeps NULL-valued keys). Some SQL
  -- clients treat "?" as a parameter placeholder; the Supabase SQL editor and psql
  -- pass this jsonb operator through unchanged.
  (to_jsonb(j) ? 'generation_requested_at')
    AND to_jsonb(j) ->> 'generation_requested_at' IS NULL
    AND COALESCE((to_jsonb(j) ->> 'attempt_count')::integer, 0) > 0
    AS retry_not_requested_after_017,
  j.created_at,
  j.updated_at
FROM public.ai_generation_jobs AS j
WHERE j.status = 'QUEUED'
ORDER BY attempt_count DESC, j.created_at;

-- ===========================================================================
-- 6. Lease-less in-progress jobs, idle > 30 minutes vs. recent (017 legacy cancel)
-- ===========================================================================
-- Detects ANALYZING/GENERATING/VALIDATING jobs with lease_expires_at IS NULL, i.e. jobs
-- left by the pre-014 fire-and-forget code rather than claimed through the 014
-- protocol. 017 immediately closes those idle for 30+ minutes
-- (updated_at < now() - interval '30 minutes') as CANCELLED / 'legacy_interrupted';
-- the recent ones are closed by the 017 claim function once they go idle. They matter
-- because they may already have written content without a job_id; check 8 then lists
-- them for reconciliation. With 014 unapplied, lease_expires_at reads as NULL, which
-- matches how 017 will see these rows.
-- 6a. Summary.
SELECT
  j.status,
  CASE
    WHEN j.updated_at < now() - interval '30 minutes' THEN 'idle_over_30_min'
    ELSE 'updated_within_30_min'
  END AS idle_bucket,
  count(*) AS job_count,
  min(j.updated_at) AS oldest_updated_at,
  max(j.updated_at) AS newest_updated_at
FROM public.ai_generation_jobs AS j
WHERE j.status IN ('ANALYZING', 'GENERATING', 'VALIDATING')
  AND to_jsonb(j) ->> 'lease_expires_at' IS NULL
GROUP BY 1, 2
ORDER BY 1, 2;

-- 6b. Detail.
SELECT
  j.id AS job_id,
  j.company_id,
  j.policy_id,
  j.policy_document_id,
  j.status,
  j.updated_at,
  j.updated_at < now() - interval '30 minutes' AS idle_over_30_min,
  j.created_at
FROM public.ai_generation_jobs AS j
WHERE j.status IN ('ANALYZING', 'GENERATING', 'VALIDATING')
  AND to_jsonb(j) ->> 'lease_expires_at' IS NULL
ORDER BY j.updated_at;

-- ===========================================================================
-- 7. READY_FOR_REVIEW jobs with no linked content (016 notice, 017 report)
-- ===========================================================================
-- Detects jobs that finished before 014 added generated_content.job_id. 016 cannot
-- derive their review status, leaves them READY_FOR_REVIEW, and only raises a NOTICE.
-- Because READY_FOR_REVIEW is in the 015 active set, each one blocks new generation for
-- its document until it is linked or closed by hand (docs/phase8-legacy-ai-jobs.md).
-- With 014 unapplied, every READY_FOR_REVIEW job appears here.
-- A malformed job_id makes the ::uuid cast fail rather than count as "no link"
-- (see check 0b).
SELECT
  j.id AS job_id,
  j.company_id,
  j.policy_id,
  j.policy_document_id,
  j.campaign_id,
  j.created_at,
  j.updated_at
FROM public.ai_generation_jobs AS j
WHERE j.status = 'READY_FOR_REVIEW'
  AND NOT EXISTS (
    SELECT 1
    FROM public.generated_content AS linked
    WHERE (to_jsonb(linked) ->> 'job_id')::uuid = j.id
  )
ORDER BY j.created_at;

-- ===========================================================================
-- 8. Legacy reconciliation candidates (mirrors ai_generation_legacy_reconciliation)
-- ===========================================================================
-- Reproduces the selection and recommendation logic of 017's
-- ai_generation_legacy_reconciliation() as plain SELECTs, so it can run before 017 is
-- applied and without calling the function. Legacy jobs are READY_FOR_REVIEW jobs
-- with no linked content, or jobs with closed_reason = 'legacy_interrupted'. Candidates
-- are unlinked content for the same company, policy, and source document, created at
-- or after the job, not a per-item regeneration copy, and of one of the nine content
-- types. The recommendation is advisory, as in 017.
-- Before 017, closed_reason does not exist, so only the READY_FOR_REVIEW half
-- matches. The idle jobs from check 6 join this report as 'legacy_interrupted' once
-- 017 runs.
-- Note: "?" is the jsonb key-exists operator, copied from 017. Some client drivers
-- treat "?" as a bind placeholder; the Supabase SQL editor and psql do not.
-- job_id handling, as in 017: the "no linked content" test casts job_id to uuid, so a
-- malformed value fails the statement (see check 0b); the candidate filter only tests
-- job_id IS NULL, exactly like 017's c.job_id IS NULL, so it needs no cast.
-- 8a. Per-job detail.
WITH legacy_jobs AS (
  SELECT
    j.id,
    j.company_id,
    j.policy_id,
    j.policy_document_id,
    j.status,
    to_jsonb(j) ->> 'closed_reason' AS closed_reason,
    j.created_at
  FROM public.ai_generation_jobs AS j
  WHERE (
      j.status = 'READY_FOR_REVIEW'
      AND NOT EXISTS (
        SELECT 1 FROM public.generated_content AS linked
        WHERE (to_jsonb(linked) ->> 'job_id')::uuid = j.id
      )
    )
    OR to_jsonb(j) ->> 'closed_reason' = 'legacy_interrupted'
),
candidates AS (
  SELECT lj.id AS job_id, c.id AS content_id, c.content_type
  FROM legacy_jobs AS lj
  JOIN public.generated_content AS c
    ON to_jsonb(c) ->> 'job_id' IS NULL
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
  lj.id AS job_id,
  lj.company_id,
  lj.policy_id,
  lj.policy_document_id,
  lj.status AS job_status,
  lj.closed_reason,
  lj.created_at AS job_created_at,
  s.ids AS candidate_content_ids,
  s.n AS candidate_count,
  s.types AS candidate_distinct_types,
  COALESCE(s.is_shared, false) AS candidates_shared_with_other_jobs,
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
  END AS recommendation
FROM legacy_jobs AS lj
JOIN summary AS s ON s.id = lj.id
ORDER BY lj.created_at;

-- 8b. Summary by recommendation. Same CTEs as 8a, repeated so the statement runs alone.
-- Same job_id handling as 8a.
WITH legacy_jobs AS (
  SELECT
    j.id,
    j.company_id,
    j.policy_id,
    j.policy_document_id,
    j.status,
    j.created_at
  FROM public.ai_generation_jobs AS j
  WHERE (
      j.status = 'READY_FOR_REVIEW'
      AND NOT EXISTS (
        SELECT 1 FROM public.generated_content AS linked
        WHERE (to_jsonb(linked) ->> 'job_id')::uuid = j.id
      )
    )
    OR to_jsonb(j) ->> 'closed_reason' = 'legacy_interrupted'
),
candidates AS (
  SELECT lj.id AS job_id, c.id AS content_id, c.content_type
  FROM legacy_jobs AS lj
  JOIN public.generated_content AS c
    ON to_jsonb(c) ->> 'job_id' IS NULL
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
    count(c.content_id)::integer AS n,
    count(DISTINCT c.content_type)::integer AS types,
    bool_or(c.content_id IN (SELECT s.content_id FROM shared AS s)) AS is_shared
  FROM legacy_jobs AS lj
  LEFT JOIN candidates AS c ON c.job_id = lj.id
  GROUP BY lj.id
)
SELECT
  lj.status AS job_status,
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
  END AS recommendation,
  count(*) AS job_count
FROM legacy_jobs AS lj
JOIN summary AS s ON s.id = lj.id
GROUP BY 1, 2
ORDER BY 1, 2;
