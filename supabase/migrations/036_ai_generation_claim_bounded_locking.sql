-- Migration 036: Bounded job locking in the quota-aware claim (Phase 8, Stage S2.1H).
--
-- Migration 035's claim walked its candidates with a PL/pgSQL `FOR ... IN <query> LOOP` over
-- `SELECT ... FOR UPDATE SKIP LOCKED` without a LIMIT (a LIMIT would let jobs of companies that
-- have used their quota block every other company). Such a loop fetches rows ahead in batches, and
-- every fetched row is locked; its exit check also ran only after the next row was fetched. A claim
-- could therefore lock more eligible jobs than it claimed, until its transaction ended, so a
-- concurrent claim skipped them and could return no job although work and quota were available
-- (observed with two real sessions in Stage S2.1F).
--
-- This migration replaces only the candidate loop of claim_ai_generation_jobs (same signature, same
-- jsonb result). The claim now:
--   * checks the batch size BEFORE it selects another candidate (nothing is locked once full);
--   * selects exactly one candidate at a time: the 035 eligibility predicate, oldest first,
--     LIMIT 1, FOR UPDATE SKIP LOCKED (at most one row locked per selection);
--   * reserves one global and one company attempt for it (reserve_ai_generation_attempt, unchanged:
--     global row first, then the company row; both or neither);
--   * on global_exhausted: sets the flag and stops (nothing more can be claimed today);
--   * on company_exhausted: counts the company once, adds it to an exclusion list for this call and
--     keeps searching. The exclusion is required: SKIP LOCKED does not skip rows this transaction
--     already locked, and a job of an exhausted company stays eligible, so without it the same row
--     would be selected again forever. company_quota_skips therefore counts distinct companies
--     found over quota in this call, not their individual jobs;
--   * on reserved: claims the job exactly as 035 did.
-- There is no candidate cap: every eligible company can be reached. Locks held until commit are at
-- most the claimed jobs plus one job per exhausted company met (jobs no worker may claim today).
--
-- Everything else (argument checks, legacy and unrecoverable cleanup, eligibility, attempts,
-- leases, worker token, status transition, quota date and the result shape) is the 035 claim
-- unchanged. The reservation function, the counter table and all privileges are unchanged.
--
-- Rollback: supabase/rollbacks/036_ai_generation_claim_bounded_locking.rollback.sql restores the
-- exact 035 claim. Roll back 036 BEFORE 035.

-- 0. Refuse unless the database is in the exact post-035 state.

do $$
declare
  v_claim oid := to_regprocedure('public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer)');
  v_reserve oid := to_regprocedure('public.reserve_ai_generation_attempt(uuid, date, integer, integer)');
  v_counters oid := to_regclass('public.ai_generation_quota_counters');
  v_grants text;
begin
  if to_regprocedure('public.claim_ai_generation_jobs(uuid, integer, integer)') is not null then
    raise exception 'migration_036_refused: the three-argument claim without quotas exists';
  end if;
  if v_claim is null then
    raise exception 'migration_036_refused: public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer) is missing';
  end if;
  if v_reserve is null or v_counters is null then
    raise exception 'migration_036_refused: the migration 035 quota objects are missing';
  end if;

  -- The installed claim must be exactly the 035 implementation (carriage returns ignored, so the
  -- check does not depend on how the file was checked out).
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_claim
        and md5(replace(p.prosrc, chr(13), '')) = 'f3fb5846415ce0ec90089afd31fc2233'
        and p.prolang = (select l.oid from pg_catalog.pg_language l where l.lanname = 'plpgsql')
        and p.prorettype = 'jsonb'::regtype
        and not p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_036_refused: the installed claim is not the migration 035 implementation';
  end if;

  -- The reservation must be exactly the 035 implementation (with the F3 guard).
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_reserve
        and md5(replace(p.prosrc, chr(13), '')) = '1fe899436d5ad6551d9e108b1d8661ec'
        and p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_036_refused: the installed reservation is not the migration 035 implementation';
  end if;

  -- One owner for the claim, the reservation and the counters.
  if (select p.proowner from pg_catalog.pg_proc p where p.oid = v_claim) <> (select p.proowner from pg_catalog.pg_proc p where p.oid = v_reserve)
    or (select p.proowner from pg_catalog.pg_proc p where p.oid = v_claim) <> (select c.relowner from pg_catalog.pg_class c where c.oid = v_counters) then
    raise exception 'migration_036_refused: the claim, the reservation and the counters do not share one owner';
  end if;

  -- Both functions are executable by service_role only (besides their owner).
  for v_grants in
    select coalesce((select string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1)
                     from pg_catalog.aclexplode(p.proacl) a where a.grantee <> p.proowner), '')
    from pg_catalog.pg_proc p where p.oid in (v_claim, v_reserve)
  loop
    if v_grants <> 'service_role:EXECUTE' then
      raise exception 'migration_036_refused: a quota function is executable by a role other than service_role';
    end if;
  end loop;

  -- The counters: row level security on, no privileges for anyone but their owner.
  if not exists (select 1 from pg_catalog.pg_class c where c.oid = v_counters and c.relrowsecurity) then
    raise exception 'migration_036_refused: row level security is not enabled on the quota counters';
  end if;
  if exists (select 1 from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
      where c.oid = v_counters and a.grantee <> c.relowner) then
    raise exception 'migration_036_refused: a role other than the owner has privileges on the quota counters';
  end if;
end $$;

-- 1. The claim with bounded locking. Same signature and result; CREATE OR REPLACE keeps the owner
-- and the grants (restated below).

create or replace function public.claim_ai_generation_jobs(
  p_worker_token uuid,
  p_batch_size integer,
  p_lease_seconds integer,
  p_global_daily_attempt_limit integer,
  p_company_daily_attempt_limit integer
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_quota_date date := (now() at time zone 'UTC')::date;
  v_candidate record;
  v_reservation text;
  v_claimed_id uuid;
  v_jobs jsonb := '[]'::jsonb;
  v_claimed integer := 0;
  v_company_skips integer := 0;
  v_global_exhausted boolean := false;
  v_exhausted_companies uuid[] := '{}'::uuid[];
  v_claimed_ids uuid[] := '{}'::uuid[];
begin
  if p_worker_token is null then
    raise exception 'Worker token is required';
  end if;

  if p_batch_size is null or p_batch_size < 1 or p_batch_size > 20 then
    raise exception 'Batch size must be between 1 and 20';
  end if;

  if p_lease_seconds is null or p_lease_seconds < 60 or p_lease_seconds > 1800 then
    raise exception 'Lease duration must be between 60 and 1800 seconds';
  end if;

  if p_global_daily_attempt_limit is null or p_global_daily_attempt_limit < 1
    or p_company_daily_attempt_limit is null or p_company_daily_attempt_limit < 1 then
    raise exception 'Daily attempt limits must be positive integers';
  end if;

  -- Never reclaim work the 014 protocol did not lease: it may have persisted unlinked content.
  with legacy as (
    select j.id
    from public.ai_generation_jobs as j
    where j.status in ('ANALYZING', 'GENERATING', 'VALIDATING')
      and j.lease_expires_at is null
      and j.updated_at < now() - interval '30 minutes'
    for update skip locked
  )
  update public.ai_generation_jobs as j
  set
    status = 'CANCELLED',
    closed_reason = 'legacy_interrupted',
    last_message = 'Interrupted before durable AI jobs were enabled. Check existing content for this document before requesting generation again.',
    updated_at = now()
  from legacy as l
  where j.id = l.id;

  -- Expired leases that may not be recovered again.
  with unrecoverable as (
    select j.id
    from public.ai_generation_jobs as j
    where j.status in ('ANALYZING', 'GENERATING', 'VALIDATING')
      and j.lease_expires_at < now()
      and (j.attempt_count >= 3 or j.lease_expiry_count >= 1)
    for update skip locked
  )
  update public.ai_generation_jobs as j
  set
    status = 'FAILED',
    closed_reason = case when j.lease_expiry_count >= 1 then 'repeated_lease_expiry' else 'attempts_exhausted' end,
    last_message = case
      when j.lease_expiry_count >= 1 then 'Generation timed out repeatedly. The document may be too large to process; please retry.'
      else 'Generation failed. Please retry.'
    end,
    lease_expires_at = null,
    next_attempt_at = null,
    updated_at = now()
  from unrecoverable as u
  where j.id = u.id;

  -- Eligible jobs, oldest first, exactly as in 017, ONE AT A TIME: the batch size is checked before
  -- each selection, and each selection locks at most one row (LIMIT 1, SKIP LOCKED), so no job is
  -- locked that this call does not consider. A job is claimed only after one global and one company
  -- attempt are reserved.
  while v_claimed < p_batch_size loop
    select j.id, j.company_id
    into v_candidate
    from public.ai_generation_jobs as j
    where j.attempt_count < 3
      and (
        (
          j.status = 'QUEUED'
          and j.generation_requested_at is not null
          and (j.next_attempt_at is null or j.next_attempt_at <= now())
        )
        or (
          j.status in ('ANALYZING', 'GENERATING', 'VALIDATING')
          and j.lease_expires_at < now()
          and j.lease_expiry_count < 1
        )
      )
      -- Required: a job of a company found over quota stays eligible and stays locked by this
      -- transaction (SKIP LOCKED does not skip our own locks), so it must not be selected again.
      and j.company_id <> all (v_exhausted_companies)
      -- Safeguard only: a claimed job is no longer eligible (its new lease has not expired).
      and j.id <> all (v_claimed_ids)
    order by j.created_at asc
    limit 1
    for update skip locked;

    exit when not found;

    v_reservation := public.reserve_ai_generation_attempt(
      v_candidate.company_id, v_quota_date, p_global_daily_attempt_limit, p_company_daily_attempt_limit
    );

    if v_reservation = 'global_exhausted' then
      v_global_exhausted := true;
      exit;
    elsif v_reservation = 'company_exhausted' then
      -- This company has used its quota today; its jobs stay as they are. Count the company once,
      -- pass over all its jobs for the rest of this call, and try other companies.
      v_company_skips := v_company_skips + 1;
      v_exhausted_companies := array_append(v_exhausted_companies, v_candidate.company_id);
      continue;
    elsif v_reservation is distinct from 'reserved' then
      raise exception 'Unexpected quota reservation result';
    end if;

    update public.ai_generation_jobs as j
    set
      status = 'ANALYZING',
      attempt_count = j.attempt_count + 1,
      -- Counts recoveries: the right-hand side sees the pre-claim status.
      lease_expiry_count = j.lease_expiry_count
        + case when j.status in ('ANALYZING', 'GENERATING', 'VALIDATING') then 1 else 0 end,
      claimed_at = now(),
      lease_expires_at = now() + make_interval(secs => p_lease_seconds),
      next_attempt_at = null,
      worker_token = p_worker_token,
      last_message = 'Claimed by AI worker.',
      updated_at = now()
    where j.id = v_candidate.id
    returning j.id into v_claimed_id;

    v_claimed_ids := array_append(v_claimed_ids, v_claimed_id);
    v_jobs := v_jobs || jsonb_build_array(jsonb_build_object('id', v_claimed_id));
    v_claimed := v_claimed + 1;
  end loop;

  -- Only counts and flags: never another company's identity or usage.
  return jsonb_build_object(
    'jobs', v_jobs,
    'global_quota_exhausted', v_global_exhausted,
    'company_quota_skips', v_company_skips
  );
end;
$$;

revoke all on function public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer) to service_role;

-- 2. Confirm the result.

do $$
declare
  v_claim oid := to_regprocedure('public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer)');
  v_reserve oid := to_regprocedure('public.reserve_ai_generation_attempt(uuid, date, integer, integer)');
  v_grants text;
begin
  if to_regprocedure('public.claim_ai_generation_jobs(uuid, integer, integer)') is not null
    or (select count(*) from pg_catalog.pg_proc p
        where p.proname = 'claim_ai_generation_jobs' and p.pronamespace = 'public'::regnamespace) <> 1 then
    raise exception 'migration_036_failed: claim_ai_generation_jobs must exist exactly once, with five arguments';
  end if;

  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_claim
        and md5(replace(p.prosrc, chr(13), '')) = 'b74879cf92c9f4df15134136252f5685'
        and p.prorettype = 'jsonb'::regtype
        and not p.prosecdef
        and p.proconfig = array['search_path=""']
        and p.proowner = (select r.proowner from pg_catalog.pg_proc r where r.oid = v_reserve)) then
    raise exception 'migration_036_failed: the claim is not the 036 implementation, SECURITY INVOKER with an empty search_path, owned by the reservation owner';
  end if;

  select coalesce(string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1), '')
  into v_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
  where p.oid = v_claim and a.grantee <> p.proowner;
  if v_grants <> 'service_role:EXECUTE' then
    raise exception 'migration_036_failed: the claim is executable by a role other than service_role';
  end if;

  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_reserve
        and md5(replace(p.prosrc, chr(13), '')) = '1fe899436d5ad6551d9e108b1d8661ec'
        and p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_036_failed: the reservation changed';
  end if;

  if exists (select 1 from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
      where c.oid = 'public.ai_generation_quota_counters'::regclass and a.grantee <> c.relowner) then
    raise exception 'migration_036_failed: a role other than the owner has privileges on the quota counters';
  end if;
end $$;
