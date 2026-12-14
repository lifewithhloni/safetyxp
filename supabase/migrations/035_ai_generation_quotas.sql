-- Migration 035: Atomic daily AI attempt quotas, global and per company (Phase 8, Stage S2.1).
--
-- Every AI generation attempt starts with a claim (claim_ai_generation_jobs), so the claim is where
-- spend begins. This migration makes each claim reserve one attempt against two daily quotas, in the
-- claim's own transaction:
--   * a global quota (all companies together), and
--   * a per-company quota (the job's company, taken from the locked job row, never from a client).
-- A job is claimed only when both reservations succeed; neither quota can ever be exceeded. A job of
-- a company that has used its quota is skipped, so other companies' jobs can still be claimed. Once
-- the global quota is used, nothing more is claimed that day.
--
-- Quota days are UTC calendar days of the database clock: (now() AT TIME ZONE 'UTC')::date.
-- Counters are only ever incremented. Nothing is refunded (failures, cancellations, kill-switch
-- pauses, interrupted processes): over-counting is the intended, conservative behaviour.
--
-- These are ATTEMPT quotas, not monetary budgets. Each attempt makes at most eight paid requests
-- (enforced by the application), so a daily attempt quota bounds daily requests and output tokens.
--
-- Objects:
--   * public.ai_generation_quota_counters: one row per (global, UTC day) and per (company, UTC day).
--     RLS on, no policies, and no table privileges for anon, authenticated or service_role: only the
--     reservation function below (SECURITY DEFINER) reads or writes it.
--   * public.reserve_ai_generation_attempt(uuid, date, integer, integer): locks the global row, then
--     the company row (fixed order: no deadlocks), checks both limits and increments both, or neither.
--   * public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer) RETURNS jsonb: the
--     017 claim with the two daily limits as required parameters. The 017 three-argument version is
--     DROPPED so no caller can claim without the quotas.
--
-- Rollout: the three-argument function no longer exists, so application code that calls it fails
-- (claims nothing) until the matching application code is deployed: apply this migration and deploy
-- the Stage S2.1 code together. Failing to claim is fail-closed: no job runs and nothing is spent.
-- Rollback: supabase/rollbacks/035_ai_generation_quotas.rollback.sql.

-- 0. Refuse unless the schema is in the expected post-034 state.

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.ai_generation_jobs'::regclass and not a.attisdropped and a.attname = 'source_text_sha256') then
    raise exception 'migration_035_refused: migration 034 is not applied';
  end if;

  if to_regprocedure('public.claim_ai_generation_jobs(uuid, integer, integer)') is null then
    raise exception 'migration_035_refused: public.claim_ai_generation_jobs(uuid, integer, integer) is missing';
  end if;

  if to_regprocedure('public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer)') is not null
    or to_regprocedure('public.reserve_ai_generation_attempt(uuid, date, integer, integer)') is not null
    or to_regclass('public.ai_generation_quota_counters') is not null then
    raise exception 'migration_035_refused: quota objects already exist';
  end if;
end $$;

-- 1. Daily attempt counters.

create table public.ai_generation_quota_counters (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  company_id uuid references public.companies (id) on delete cascade,
  quota_date date not null,
  attempts_claimed integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ai_generation_quota_counters_scope_check
    check ((scope = 'global' and company_id is null) or (scope = 'company' and company_id is not null)),
  constraint ai_generation_quota_counters_attempts_check
    check (attempts_claimed >= 0)
);

create unique index ai_generation_quota_counters_global_day_key
  on public.ai_generation_quota_counters (quota_date) where scope = 'global';
create unique index ai_generation_quota_counters_company_day_key
  on public.ai_generation_quota_counters (company_id, quota_date) where scope = 'company';

alter table public.ai_generation_quota_counters enable row level security;
-- No policies, and no direct privileges for any API role (Supabase's default privileges would grant
-- them): only the reservation function, as its owner, can read or write counters.
revoke all on table public.ai_generation_quota_counters from public, anon, authenticated, service_role;

-- 2. One atomic reservation: both quotas, or neither.

create function public.reserve_ai_generation_attempt(
  p_company_id uuid,
  p_quota_date date,
  p_global_daily_attempt_limit integer,
  p_company_daily_attempt_limit integer
)
returns text
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_global integer;
  v_company integer;
begin
  if p_company_id is null or p_quota_date is null then
    raise exception 'Company and quota date are required';
  end if;
  if p_global_daily_attempt_limit is null or p_global_daily_attempt_limit < 1
    or p_company_daily_attempt_limit is null or p_company_daily_attempt_limit < 1 then
    raise exception 'Daily attempt limits must be positive integers';
  end if;

  -- Fixed lock order, global row first, then the company row: every reservation serialises on the
  -- global row before it can create or lock a company row, so concurrent reservations cannot deadlock.
  insert into public.ai_generation_quota_counters (scope, company_id, quota_date)
  values ('global', null, p_quota_date)
  on conflict (quota_date) where scope = 'global' do nothing;

  select c.attempts_claimed into v_global
  from public.ai_generation_quota_counters as c
  where c.scope = 'global' and c.quota_date = p_quota_date
  for update;

  insert into public.ai_generation_quota_counters (scope, company_id, quota_date)
  values ('company', p_company_id, p_quota_date)
  on conflict (company_id, quota_date) where scope = 'company' do nothing;

  select c.attempts_claimed into v_company
  from public.ai_generation_quota_counters as c
  where c.scope = 'company' and c.company_id = p_company_id and c.quota_date = p_quota_date
  for update;

  -- Fail closed: both rows were inserted (if needed) and locked above, so neither count can be
  -- missing. If one ever is, stop here: a NULL count is never read as "below the limit", nothing is
  -- incremented, and the exception aborts the whole claim transaction (no partial reservation).
  if v_global is null or v_company is null then
    raise exception 'ai_generation_quota_counter_missing';
  end if;

  if v_global >= p_global_daily_attempt_limit then
    return 'global_exhausted';
  end if;
  if v_company >= p_company_daily_attempt_limit then
    return 'company_exhausted';
  end if;

  -- Both rows are locked and both limits checked: increment both (never only one).
  update public.ai_generation_quota_counters as c
  set attempts_claimed = c.attempts_claimed + 1, updated_at = now()
  where c.scope = 'global' and c.quota_date = p_quota_date;

  update public.ai_generation_quota_counters as c
  set attempts_claimed = c.attempts_claimed + 1, updated_at = now()
  where c.scope = 'company' and c.company_id = p_company_id and c.quota_date = p_quota_date;

  return 'reserved';
end;
$fn$;

revoke all on function public.reserve_ai_generation_attempt(uuid, date, integer, integer) from public, anon, authenticated;
grant execute on function public.reserve_ai_generation_attempt(uuid, date, integer, integer) to service_role;

-- 3. The claim, with both daily quotas. Everything else is the migration 017 claim unchanged.

drop function public.claim_ai_generation_jobs(uuid, integer, integer);

create function public.claim_ai_generation_jobs(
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

  -- Eligible jobs, oldest first, exactly as in 017. Each is locked (SKIP LOCKED) as it is fetched
  -- and claimed only after one global and one company attempt are reserved.
  for v_candidate in
    select j.id, j.company_id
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
    order by j.created_at asc
    for update skip locked
  loop
    exit when v_claimed >= p_batch_size;

    v_reservation := public.reserve_ai_generation_attempt(
      v_candidate.company_id, v_quota_date, p_global_daily_attempt_limit, p_company_daily_attempt_limit
    );

    if v_reservation = 'global_exhausted' then
      v_global_exhausted := true;
      exit;
    elsif v_reservation = 'company_exhausted' then
      -- This company has used its quota today; its job stays as it is. Try the next candidate.
      v_company_skips := v_company_skips + 1;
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

-- 4. Confirm the result.

do $$
declare
  v_non_owner_grants text;
begin
  if to_regprocedure('public.claim_ai_generation_jobs(uuid, integer, integer)') is not null then
    raise exception 'migration_035_failed: the claim without quotas still exists';
  end if;

  if not exists (select 1 from pg_catalog.pg_class c
      where c.oid = 'public.ai_generation_quota_counters'::regclass and c.relrowsecurity) then
    raise exception 'migration_035_failed: row level security is not enabled on the quota counters';
  end if;

  if exists (select 1 from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
      where c.oid = 'public.ai_generation_quota_counters'::regclass and a.grantee <> c.relowner) then
    raise exception 'migration_035_failed: an API role has privileges on the quota counters';
  end if;

  select coalesce(string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1), '')
  into v_non_owner_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
  where p.oid = 'public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer)'::regprocedure and a.grantee <> p.proowner;
  if v_non_owner_grants <> 'service_role:EXECUTE' then
    raise exception 'migration_035_failed: the claim is executable by a role other than service_role';
  end if;

  select coalesce(string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1), '')
  into v_non_owner_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
  where p.oid = 'public.reserve_ai_generation_attempt(uuid, date, integer, integer)'::regprocedure and a.grantee <> p.proowner;
  if v_non_owner_grants <> 'service_role:EXECUTE' then
    raise exception 'migration_035_failed: the reservation is executable by a role other than service_role';
  end if;

  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = 'public.reserve_ai_generation_attempt(uuid, date, integer, integer)'::regprocedure
        and p.prosecdef and p.proconfig = array['search_path=""']) then
    raise exception 'migration_035_failed: the reservation is not SECURITY DEFINER with an empty search_path';
  end if;

  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = 'public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer)'::regprocedure
        and not p.prosecdef and p.proconfig = array['search_path=""']) then
    raise exception 'migration_035_failed: the claim is not SECURITY INVOKER with an empty search_path';
  end if;
end $$;
