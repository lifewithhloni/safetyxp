-- Migration 038: Atomic package-level approval and rejection (Phase 8, Stage R10.2-2).
--
-- One AI generation job is one package of exactly nine generated_content rows (summary, analysis,
-- learning_objectives, lessons, quiz_questions, scenarios, flashcards, key_rules, grounding).
-- public.review_ai_generation_package approves or rejects all nine rows in one transaction, or
-- changes nothing. It is the only database code that sets migration 020's transaction-local
-- 'safetyxp.review_transition' marker (the legacy per-row function is locked down by migration 037,
-- which this migration requires).
--
-- Both actions require: an active admin/super_admin reviewer whose verified profile company owns
-- the job (the company is never supplied by the caller); job status READY_FOR_REVIEW; exactly one
-- row per canonical type linked to the job (job_id, company, policy and source document all match
-- the job; rows with job_id NULL, such as orphans and regenerated copies, are never members); every
-- row UNDER_REVIEW (a mixed-status package is refused unchanged; its recovery is the separate M5
-- workflow); every stored content_sha256 equal to the hash recomputed from the locked content; the
-- caller's package digest equal to the digest recomputed here (R10.2-1 canonical form); the policy
-- still the job company's.
--
-- Approval also requires: the job's source pin (034) set; the source document present, the job's
-- company's and policy's, 'ready', with the pinned extraction version and text hash, and its
-- extracted text still hashing to that pin (locked FOR SHARE until commit); every row's provenance
-- envelope equal to the pin; policy status draft or active (archived refused); and the grounding
-- row passing the persisted, structurally verifiable necessary conditions of the R9.5 decision
-- (grounded true, confidence a number in [0, 1], issues an array of 'warning'/'error' severities
-- with no 'error', a non-empty sourceReferences array). When it has warnings, the caller must
-- acknowledge them by the exact grounding content hash and warning count.
--
-- TRUST BOUNDARY: the full R9.5 evaluator (evaluateGroundingDecision, including the confidence
-- threshold) runs in the trusted application service before this function is called. This
-- function does not reimplement it; it re-checks only what it can verify from stored data, so it
-- can refuse what R9.5 would block but never accepts a caller's eligibility assertion (there is no
-- such parameter). Service-role only.
--
-- Rejection deliberately does not require an unchanged or ready source, valid provenance or
-- passing grounding (an unusable package must be closable), nor a non-archived policy. It requires
-- a trimmed reason of 10-2000 characters, stored in content_reviews.notes and in the audit event.
--
-- Writes (all or nothing): nine content_reviews rows (reviewer, status, notes, reviewed_at and the
-- exact row hash), one UPDATE of the nine rows' status, from which migration 016's trigger derives
-- the job status (APPROVED or REJECTED), and one append-only audit_logs event with entity_type
-- 'ai_generation_package'. The client-generated request UUID is the idempotency key: a unique
-- partial index admits one package event per request id; the same request with identical inputs
-- returns the original outcome, any other reuse is refused with request_id_conflict.
--
-- Errors are fixed codes (SQLSTATE P0001); any other database error is reported as
-- package_review_failed (serialization and deadlock errors, class 40, keep their own state so they
-- can be retried). Nothing in a result or error contains content, source text, storage paths or
-- the source pin.
--
-- Unchanged: every existing row, migration 037's lockdown, migration 020's guards, 016's trigger,
-- 018's immutability and hash triggers, all RLS and grants.
-- Rollback: supabase/rollbacks/038_ai_generation_package_review.rollback.sql (removes only the
-- objects created here; the legacy lockdown stays installed).

-- 0. Refuse unless the expected post-037 state is in place. Nothing is repaired silently.

do $$
declare
  v_fn oid := to_regprocedure('public.review_generated_content(uuid, uuid, text, text, text, uuid)');
  v_guard oid := to_regprocedure('public.guard_generated_content_status_transition()');
  v_grants text;
begin
  -- 0a. Migration 037: the legacy per-row function is exactly the lockdown.
  if v_fn is null then
    raise exception 'migration_038_refused: public.review_generated_content(uuid, uuid, text, text, text, uuid) is missing';
  end if;

  if (select count(*) from pg_catalog.pg_proc p
      where p.proname = 'review_generated_content' and p.pronamespace = 'public'::regnamespace) <> 1 then
    raise exception 'migration_038_refused: review_generated_content must exist exactly once';
  end if;

  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_fn
        and md5(replace(p.prosrc, chr(13), '')) = '64d673c490bc2eb916ff1a04fdbefa64'
        and p.prolang = (select l.oid from pg_catalog.pg_language l where l.lanname = 'plpgsql')
        and p.prorettype = 'jsonb'::regtype
        and p.provolatile = 'v'
        and not p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_038_refused: the migration 037 legacy review lockdown is not installed';
  end if;

  select coalesce(string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1), '')
  into v_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
  where p.oid = v_fn and a.grantee <> p.proowner;
  if v_grants <> 'service_role:EXECUTE' then
    raise exception 'migration_038_refused: review_generated_content is executable by a role other than service_role';
  end if;

  -- 0b. Migration 020: the status-transition guard is the original implementation and is enabled
  -- as a BEFORE UPDATE OF status, FOR EACH ROW trigger with its WHEN clause.
  if v_guard is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_guard
        and md5(replace(p.prosrc, chr(13), '')) = '63359290027195e7c32906ef77cd464e'
        and not p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_038_refused: the migration 020 status transition guard is missing or altered';
  end if;

  if exists (select 1 from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
      where p.oid = v_guard and a.grantee <> p.proowner) then
    raise exception 'migration_038_refused: the migration 020 status transition guard is executable by a non-owner role';
  end if;

  if (select count(*) from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.generated_content'::regclass
        and t.tgname = 'guard_generated_content_status_transition'
        and not t.tgisinternal
        and t.tgfoid = v_guard
        and t.tgenabled = 'O'
        and t.tgtype = 19 -- ROW (1) | BEFORE (2) | UPDATE (16)
        and t.tgattr::text = (select a.attnum::text from pg_catalog.pg_attribute a
                              where a.attrelid = 'public.generated_content'::regclass and a.attname = 'status' and not a.attisdropped)
        and t.tgqual is not null) <> 1 then
    raise exception 'migration_038_refused: the migration 020 status transition trigger is missing, disabled or altered';
  end if;

  -- 0c. The triggers this function relies on: content hash (018), immutability (018), job review
  -- status derivation (016), all present and enabled.
  if (select count(*) from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.generated_content'::regclass and not t.tgisinternal and t.tgenabled = 'O'
        and t.tgname in ('set_generated_content_sha256', 'prevent_generated_content_identity_changes', 'sync_ai_generation_job_review_status')) <> 3 then
    raise exception 'migration_038_refused: a generated_content hash, immutability or job status trigger is missing or disabled';
  end if;

  -- 0d. Migration 034: the job source pin columns.
  if (select count(*) from pg_catalog.pg_attribute a
      where a.attrelid = 'public.ai_generation_jobs'::regclass and not a.attisdropped
        and a.attname in ('source_text_sha256', 'source_extraction_version')) <> 2 then
    raise exception 'migration_038_refused: migration 034 (job source pinning) is not applied';
  end if;

  -- 0e. Nothing from this migration exists yet, and no other function sets the review marker.
  if to_regproc('public.review_ai_generation_package') is not null
    or to_regproc('public.ai_generation_package_digest') is not null
    or to_regclass('public.idx_audit_logs_ai_generation_package_request_id') is not null then
    raise exception 'migration_038_refused: an object of migration 038 already exists';
  end if;

  if exists (select 1 from pg_catalog.pg_proc p
      where p.prosrc like '%set_config(''safetyxp.review_transition''%') then
    raise exception 'migration_038_refused: another function sets the review transition marker';
  end if;

  -- 0f. The unique index below would fail on duplicates; refuse with a clear error instead.
  if exists (
    select 1
    from public.audit_logs a
    where a.entity_type = 'ai_generation_package'
    group by (a.metadata ->> 'requestId')
    having pg_catalog.count(*) > 1
  ) then
    raise exception 'migration_038_refused: duplicate ai_generation_package requestId values exist in audit_logs';
  end if;
end $$;

-- 1. Idempotency: one package decision event per client request id. Other audit events are
-- unaffected (partial index); the append-only guards of migration 020 are unchanged.

create unique index idx_audit_logs_ai_generation_package_request_id
  on public.audit_logs ((metadata ->> 'requestId'))
  where entity_type = 'ai_generation_package';

-- 2. The canonical package digest (identical to computePackageDigest, Stage R10.2-1):
--   sha256_hex(utf8("<lowercase job uuid>\n" || "<type>:<content_sha256>\n" for each type in
--   canonical order)). p_content_sha256 holds the nine row hashes in canonical type order. Returns
-- NULL unless the input is exactly nine lowercase SHA-256 hashes. No API role may call it.

create function public.ai_generation_package_digest(p_job_id uuid, p_content_sha256 text[])
returns text
language sql
stable
security invoker
set search_path = ''
as $fn$
  select case
    when p_job_id is null
      or p_content_sha256 is null
      or pg_catalog.array_ndims(p_content_sha256) is distinct from 1
      or pg_catalog.array_lower(p_content_sha256, 1) is distinct from 1
      or pg_catalog.cardinality(p_content_sha256) <> 9
      or exists (select 1 from pg_catalog.unnest(p_content_sha256) as h(v) where h.v is null or h.v !~ '^[0-9a-f]{64}$')
      then null
    else pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
      p_job_id::text || pg_catalog.chr(10) || (
        select pg_catalog.string_agg(t.type || ':' || p_content_sha256[t.ord::integer] || pg_catalog.chr(10), '' order by t.ord)
        from pg_catalog.unnest(array[
          'summary', 'analysis', 'learning_objectives', 'lessons', 'quiz_questions',
          'scenarios', 'flashcards', 'key_rules', 'grounding'
        ]::text[]) with ordinality as t(type, ord)
      ),
      'UTF8')), 'hex')
  end;
$fn$;

revoke all on function public.ai_generation_package_digest(uuid, text[]) from public, anon, authenticated, service_role;

comment on function public.ai_generation_package_digest(uuid, text[]) is
  'Migration 038: canonical AI generation package digest (R10.2-1). Internal to review_ai_generation_package.';

-- 3. The package decision.
--
-- Lock order (identical in both branches, deadlock-free with complete_ai_generation_job, which
-- locks job then document): reviewer profile FOR SHARE -> job FOR UPDATE -> request-id replay
-- lookup (a plain read, serialised for one job by the job lock and across jobs by the unique
-- index) -> the job's content rows FOR UPDATE (id order) -> source document FOR SHARE -> policy
-- FOR SHARE.

create function public.review_ai_generation_package(
  p_job_id uuid,
  p_actor_id uuid,
  p_action text,
  p_package_digest text,
  p_grounding_sha256 text,
  p_grounding_warning_count integer,
  p_rejection_reason text,
  p_request_id uuid
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  c_types constant text[] := array[
    'summary', 'analysis', 'learning_objectives', 'lessons', 'quiz_questions',
    'scenarios', 'flashcards', 'key_rules', 'grounding'
  ];
  v_now timestamptz := pg_catalog.now();
  v_to_status text;
  v_review_status text;
  v_event text;
  v_reason text;
  v_request jsonb;
  v_actor_role text;
  v_actor_company_id uuid;
  v_actor_deactivated_at timestamptz;
  v_job public.ai_generation_jobs%rowtype;
  v_existing record;
  v_count integer;
  v_distinct integer;
  v_types_ok boolean;
  v_links_ok boolean;
  v_status_ok boolean;
  v_hashes_ok boolean;
  v_hashes text[];
  v_hash_map jsonb;
  v_id_map jsonb;
  v_digest text;
  v_doc_found boolean;
  v_doc_company_id uuid;
  v_doc_policy_id uuid;
  v_doc_status text;
  v_doc_extraction_version smallint;
  v_doc_text_sha256 text;
  v_doc_text_matches boolean;
  v_policy_found boolean;
  v_policy_company_id uuid;
  v_policy_status text;
  v_provenance_ok boolean;
  v_grounding jsonb;
  v_grounding_sha256 text;
  v_warning_count integer;
  v_error_count integer;
  v_invalid_count integer;
  v_acknowledged boolean := false;
  v_review_count integer;
  v_updated integer;
  v_job_status text;
  v_audit_id uuid;
  v_constraint text;
begin
  -- 1. Input validation. Nothing is read or written before these pass.
  if p_job_id is null or p_actor_id is null or p_request_id is null then
    raise exception 'invalid_request';
  end if;

  if p_action is null or p_action not in ('approve', 'reject') then
    raise exception 'invalid_action';
  end if;

  if p_package_digest is null or p_package_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_package_digest';
  end if;

  -- An acknowledgement is the pair (grounding content hash, warning count >= 1), or absent.
  if (p_grounding_sha256 is null) <> (p_grounding_warning_count is null)
    or (p_grounding_sha256 is not null and p_grounding_sha256 !~ '^[0-9a-f]{64}$')
    or (p_grounding_warning_count is not null and p_grounding_warning_count < 1) then
    raise exception 'invalid_grounding_acknowledgement';
  end if;

  if p_action = 'approve' then
    if p_rejection_reason is not null then
      raise exception 'rejection_reason_not_allowed';
    end if;
    v_to_status := 'APPROVED';
    v_review_status := 'approved';
    v_event := 'AI Generation Package Approved';
  else
    if p_grounding_sha256 is not null then
      raise exception 'grounding_acknowledgement_not_allowed';
    end if;
    if p_rejection_reason is null or pg_catalog.char_length(p_rejection_reason) > 10000 then
      raise exception 'invalid_rejection_reason';
    end if;
    v_reason := pg_catalog.regexp_replace(p_rejection_reason, '^[[:space:]]+|[[:space:]]+$', '', 'g');
    if pg_catalog.char_length(v_reason) < 10 or pg_catalog.char_length(v_reason) > 2000 then
      raise exception 'invalid_rejection_reason';
    end if;
    v_to_status := 'REJECTED';
    v_review_status := 'rejected';
    v_event := 'AI Generation Package Rejected';
  end if;

  -- The decision inputs a replay must repeat exactly.
  v_request := pg_catalog.jsonb_build_object(
    'action', p_action,
    'packageDigest', p_package_digest,
    'groundingSha256', p_grounding_sha256,
    'groundingWarningCount', p_grounding_warning_count,
    'rejectionReason', v_reason
  );

  -- 2. Reviewer. FOR SHARE makes a concurrent role, company or deactivation change wait until this
  -- transaction ends. A super_admin is restricted to the company of their own verified profile.
  select p.role, p.company_id, p.deactivated_at
  into v_actor_role, v_actor_company_id, v_actor_deactivated_at
  from public.profiles p
  where p.id = p_actor_id
  for share;

  if not found
    or v_actor_company_id is null
    or v_actor_deactivated_at is not null
    or coalesce(v_actor_role, '') not in ('admin', 'super_admin') then
    raise exception 'forbidden';
  end if;

  -- 3. Job, scoped to the reviewer's company: missing and cross-company jobs are indistinguishable.
  -- FOR UPDATE serialises every decision on this package.
  select j.* into v_job
  from public.ai_generation_jobs j
  where j.id = p_job_id
    and j.company_id = v_actor_company_id
  for update;

  if not found then
    raise exception 'not_found';
  end if;

  -- 4. Replay. The original outcome is returned only for the same actor, job, company and identical
  -- decision inputs; any other reuse of the request id is refused.
  select a.id, a.user_id, a.company_id, a.entity_id, a.action, a.metadata
  into v_existing
  from public.audit_logs a
  where a.entity_type = 'ai_generation_package'
    and (a.metadata ->> 'requestId') = p_request_id::text
  limit 1;

  if found then
    if v_existing.user_id = p_actor_id
      and v_existing.company_id = v_job.company_id
      and v_existing.entity_id = v_job.id
      and v_existing.action = v_event
      and (v_existing.metadata -> 'request') = v_request then
      return pg_catalog.jsonb_build_object(
        'requestId', p_request_id,
        'jobId', v_job.id,
        'decision', v_existing.metadata ->> 'decision',
        'status', v_existing.metadata ->> 'toStatus',
        'jobStatus', v_existing.metadata ->> 'jobStatus',
        'packageDigest', v_existing.metadata ->> 'packageDigest',
        'contentCount', (v_existing.metadata ->> 'contentCount')::integer,
        'auditLogId', v_existing.id,
        'replayed', true
      );
    end if;
    raise exception 'request_id_conflict';
  end if;

  if v_job.status is distinct from 'READY_FOR_REVIEW' then
    raise exception 'package_not_reviewable';
  end if;

  -- 5. Package membership: every row linked to this job (job_id NULL rows are never members).
  perform 1
  from public.generated_content gc
  where gc.job_id = v_job.id
  order by gc.id
  for update;

  select
    pg_catalog.count(*)::integer,
    pg_catalog.count(distinct gc.content_type)::integer,
    coalesce(bool_and(coalesce(gc.content_type = any (c_types), false)), false),
    coalesce(bool_and(coalesce(
      gc.company_id = v_job.company_id
      and gc.policy_id = v_job.policy_id
      and gc.source_document_id = v_job.policy_document_id, false)), false),
    coalesce(bool_and(coalesce(gc.status = 'UNDER_REVIEW', false)), false),
    coalesce(bool_and(coalesce(
      gc.content_sha256 ~ '^[0-9a-f]{64}$'
      and gc.content_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(gc.content::text, 'UTF8')), 'hex'),
      false)), false)
  into v_count, v_distinct, v_types_ok, v_links_ok, v_status_ok, v_hashes_ok
  from public.generated_content gc
  where gc.job_id = v_job.id;

  if v_count <> 9 or v_distinct <> 9 or not v_types_ok or not v_links_ok then
    raise exception 'package_invalid';
  end if;

  -- A package with any row not UNDER_REVIEW is left unchanged for the M5 recovery workflow.
  if not v_status_ok then
    raise exception 'package_not_reviewable';
  end if;

  -- Recomputed from the locked rows rather than trusting the stored column alone.
  if not v_hashes_ok then
    raise exception 'content_changed';
  end if;

  -- 6. Canonical package digest, recomputed from the locked rows in canonical type order.
  select
    pg_catalog.array_agg(gc.content_sha256 order by t.ord),
    pg_catalog.jsonb_object_agg(t.type, gc.content_sha256),
    pg_catalog.jsonb_object_agg(t.type, gc.id)
  into v_hashes, v_hash_map, v_id_map
  from pg_catalog.unnest(c_types) with ordinality as t(type, ord)
  join public.generated_content gc on gc.job_id = v_job.id and gc.content_type = t.type;

  v_digest := public.ai_generation_package_digest(v_job.id, v_hashes);
  if v_digest is null then
    raise exception 'package_invalid';
  end if;
  if v_digest <> p_package_digest then
    raise exception 'package_changed';
  end if;

  -- 7. Source document (FOR SHARE: it cannot change before commit) and policy (FOR SHARE: its
  -- status cannot change before commit). Locked in both branches; validated as each branch needs.
  select true, d.company_id, d.policy_id, d.processing_status, d.extraction_version, d.text_sha256,
         d.text_sha256 is not null
           and d.extracted_text is not null
           and pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(d.extracted_text, 'UTF8')), 'hex') = d.text_sha256
  into v_doc_found, v_doc_company_id, v_doc_policy_id, v_doc_status, v_doc_extraction_version, v_doc_text_sha256, v_doc_text_matches
  from public.policy_documents d
  where d.id = v_job.policy_document_id
  for share;
  v_doc_found := coalesce(v_doc_found, false);

  select true, po.company_id, po.status
  into v_policy_found, v_policy_company_id, v_policy_status
  from public.policies po
  where po.id = v_job.policy_id
  for share;
  v_policy_found := coalesce(v_policy_found, false);

  if not v_policy_found or v_policy_company_id is distinct from v_job.company_id then
    raise exception 'policy_unavailable';
  end if;

  if p_action = 'approve' then
    -- 7a. Policy lifecycle (M9): draft and active may be approved; archived and anything else not.
    if v_policy_status is null or v_policy_status not in ('draft', 'active') then
      raise exception 'policy_not_approvable';
    end if;

    -- 7b. Source pin (034): the document still holds exactly the source the job was created for.
    if v_job.source_text_sha256 is null or v_job.source_extraction_version is null then
      raise exception 'source_pin_missing';
    end if;
    if not v_doc_found then
      raise exception 'source_unavailable';
    end if;
    if v_doc_company_id is distinct from v_job.company_id or v_doc_policy_id is distinct from v_job.policy_id then
      raise exception 'source_pin_mismatch';
    end if;
    if v_doc_status is distinct from 'ready' then
      raise exception 'source_not_ready';
    end if;
    if v_doc_extraction_version is distinct from v_job.source_extraction_version
      or v_doc_text_sha256 is distinct from v_job.source_text_sha256
      or not coalesce(v_doc_text_matches, false) then
      raise exception 'source_pin_mismatch';
    end if;

    -- 7c. Provenance (Stage 2E.4): every row's envelope carries exactly the job's pin.
    select coalesce(bool_and(coalesce(
      pg_catalog.jsonb_typeof(gc.content) = 'object'
      and pg_catalog.jsonb_typeof(gc.content -> 'source_text_sha256') = 'string'
      and (gc.content ->> 'source_text_sha256') = v_job.source_text_sha256
      and pg_catalog.jsonb_typeof(gc.content -> 'source_extraction_version') = 'number'
      and (gc.content -> 'source_extraction_version') = pg_catalog.to_jsonb(v_job.source_extraction_version::integer),
      false)), false)
    into v_provenance_ok
    from public.generated_content gc
    where gc.job_id = v_job.id;

    if not v_provenance_ok then
      raise exception 'provenance_mismatch';
    end if;

    -- 7d. Grounding: necessary conditions of an eligible R9.5 decision that are verifiable from the
    -- stored result. The application's evaluateGroundingDecision remains the authority (threshold).
    select gc.content -> 'data', gc.content_sha256
    into v_grounding, v_grounding_sha256
    from public.generated_content gc
    where gc.job_id = v_job.id and gc.content_type = 'grounding';

    -- Separate statements: each later check (a numeric cast, an array length) only runs once the
    -- earlier type checks have passed.
    if pg_catalog.jsonb_typeof(v_grounding) is distinct from 'object'
      or (v_grounding -> 'grounded') is distinct from 'true'::jsonb
      or pg_catalog.jsonb_typeof(v_grounding -> 'confidence') is distinct from 'number'
      or pg_catalog.jsonb_typeof(v_grounding -> 'issues') is distinct from 'array'
      or pg_catalog.jsonb_typeof(v_grounding -> 'sourceReferences') is distinct from 'array' then
      raise exception 'grounding_blocked';
    end if;
    if (v_grounding ->> 'confidence')::numeric < 0 or (v_grounding ->> 'confidence')::numeric > 1 then
      raise exception 'grounding_blocked';
    end if;
    if pg_catalog.jsonb_array_length(v_grounding -> 'sourceReferences') = 0 then
      raise exception 'grounding_blocked';
    end if;

    select
      pg_catalog.count(*) filter (where pg_catalog.jsonb_typeof(e.value -> 'severity') = 'string' and (e.value ->> 'severity') = 'warning')::integer,
      pg_catalog.count(*) filter (where pg_catalog.jsonb_typeof(e.value -> 'severity') = 'string' and (e.value ->> 'severity') = 'error')::integer,
      pg_catalog.count(*) filter (where not coalesce(
        pg_catalog.jsonb_typeof(e.value -> 'severity') = 'string' and (e.value ->> 'severity') in ('warning', 'error'), false))::integer
    into v_warning_count, v_error_count, v_invalid_count
    from pg_catalog.jsonb_array_elements(v_grounding -> 'issues') as e(value);

    if v_error_count > 0 or v_invalid_count > 0 then
      raise exception 'grounding_blocked';
    end if;

    -- Acknowledgement is bound to the exact grounding row and its exact warning count.
    if v_warning_count = 0 then
      if p_grounding_sha256 is not null then
        raise exception 'grounding_acknowledgement_unexpected';
      end if;
    else
      if p_grounding_sha256 is null then
        raise exception 'grounding_acknowledgement_required';
      end if;
      if p_grounding_sha256 <> v_grounding_sha256 or p_grounding_warning_count <> v_warning_count then
        raise exception 'grounding_acknowledgement_mismatch';
      end if;
      v_acknowledged := true;
    end if;
  end if;

  -- 8. Writes. Nine review records with the exact row hashes and the reviewer.
  with inserted as (
    insert into public.content_reviews (generated_content_id, reviewer_id, status, notes, reviewed_at, content_sha256)
    select gc.id, p_actor_id, v_review_status, v_reason, v_now, gc.content_sha256
    from public.generated_content gc
    where gc.job_id = v_job.id
    order by gc.id
    returning 1
  )
  select pg_catalog.count(*)::integer into v_review_count from inserted;

  if v_review_count <> 9 then
    raise exception 'transition_failed';
  end if;

  -- Authorises exactly this transition for the status guard (migration 020), for one statement
  -- that moves all nine rows together. Transaction-local, and cleared straight after the update.
  perform pg_catalog.set_config('safetyxp.review_transition', 'UNDER_REVIEW>' || v_to_status, true);

  update public.generated_content gc
  set status = v_to_status,
      updated_at = v_now
  where gc.job_id = v_job.id
    and gc.company_id = v_job.company_id
    and gc.status = 'UNDER_REVIEW';
  get diagnostics v_updated = row_count;

  perform pg_catalog.set_config('safetyxp.review_transition', '', true);

  if v_updated <> 9 then
    raise exception 'transition_failed';
  end if;

  -- Migration 016's trigger derived the job status from the nine rows.
  select j.status into v_job_status from public.ai_generation_jobs j where j.id = v_job.id;
  if v_job_status is distinct from v_to_status then
    raise exception 'transition_failed';
  end if;

  -- One append-only package event (internal audit: hashes and pin, never content or source text).
  begin
    insert into public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
    values (
      v_job.company_id,
      p_actor_id,
      v_event,
      'ai_generation_package',
      v_job.id,
      pg_catalog.jsonb_build_object(
        'requestId', p_request_id::text,
        'request', v_request,
        'decision', v_review_status,
        'fromStatus', 'UNDER_REVIEW',
        'toStatus', v_to_status,
        'jobStatus', v_job_status,
        'packageDigest', v_digest,
        'contentCount', 9,
        'contentSha256', v_hash_map,
        'contentIds', v_id_map,
        'policyId', v_job.policy_id,
        'policyStatus', v_policy_status,
        'sourceDocumentId', v_job.policy_document_id,
        'sourceTextSha256', v_job.source_text_sha256,
        'sourceExtractionVersion', v_job.source_extraction_version,
        'groundingSha256', v_hash_map ->> 'grounding',
        'groundingWarningCount', v_warning_count,
        'groundingAcknowledged', v_acknowledged,
        'rejectionReason', v_reason
      )
    )
    returning id into v_audit_id;
  exception
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'idx_audit_logs_ai_generation_package_request_id' then
        raise exception 'request_id_conflict';
      end if;
      raise;
  end;

  return pg_catalog.jsonb_build_object(
    'requestId', p_request_id,
    'jobId', v_job.id,
    'decision', v_review_status,
    'status', v_to_status,
    'jobStatus', v_job_status,
    'packageDigest', v_digest,
    'contentCount', 9,
    'auditLogId', v_audit_id,
    'replayed', false
  );
exception
  when others then
    -- Every write of this call is already rolled back with this block; the marker is cleared too.
    perform pg_catalog.set_config('safetyxp.review_transition', '', true);
    if sqlstate = 'P0001' or left(sqlstate, 2) = '40' then
      raise;
    end if;
    raise exception 'package_review_failed';
end;
$fn$;

comment on function public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid) is
  'Migration 038 (Stage R10.2-2): atomic package-level approval or rejection of the nine generated_content rows of one '
  'AI generation job. Service-role only; the trusted application service runs the R9.5 grounding evaluator first.';

-- 4. Privileges: service_role only.

revoke all on function public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid) from public, anon, authenticated;

grant execute on function public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid) to service_role;

-- 5. Confirm the result.

do $$
declare
  v_fn oid := to_regprocedure('public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)');
  v_digest oid := to_regprocedure('public.ai_generation_package_digest(uuid, text[])');
  v_grants text;
begin
  if v_fn is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_fn
        and p.prosecdef
        and p.prorettype = 'jsonb'::regtype
        and p.provolatile = 'v'
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_038_failed: review_ai_generation_package is not SECURITY DEFINER with an empty search_path';
  end if;

  select coalesce(string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1), '')
  into v_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
  where p.oid = v_fn and a.grantee <> p.proowner;
  if v_grants <> 'service_role:EXECUTE' then
    raise exception 'migration_038_failed: review_ai_generation_package is executable by a role other than service_role';
  end if;

  if v_digest is null or exists (select 1 from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
      where p.oid = v_digest and a.grantee <> p.proowner) then
    raise exception 'migration_038_failed: ai_generation_package_digest is missing or executable by a non-owner role';
  end if;

  if not exists (select 1 from pg_catalog.pg_index i
      where i.indexrelid = 'public.idx_audit_logs_ai_generation_package_request_id'::regclass
        and i.indrelid = 'public.audit_logs'::regclass
        and i.indisunique
        and i.indpred is not null) then
    raise exception 'migration_038_failed: the package request id index is not a unique partial index on audit_logs';
  end if;

  -- The package function is the only function that sets the review transition marker.
  if exists (select 1 from pg_catalog.pg_proc p
      where p.prosrc like '%set_config(''safetyxp.review_transition''%' and p.oid <> v_fn)
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.prosrc like '%set_config(''safetyxp.review_transition''%' and p.oid = v_fn) then
    raise exception 'migration_038_failed: a function other than review_ai_generation_package sets the review transition marker';
  end if;

  -- Migration 037's lockdown is untouched.
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.review_generated_content(uuid, uuid, text, text, text, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '64d673c490bc2eb916ff1a04fdbefa64') then
    raise exception 'migration_038_failed: the migration 037 lockdown changed';
  end if;
end $$;
