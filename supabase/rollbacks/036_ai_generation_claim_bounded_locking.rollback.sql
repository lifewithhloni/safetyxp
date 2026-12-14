-- ROLLBACK for migration 036_ai_generation_claim_bounded_locking.sql. NOT a migration: run manually
-- only, for example: psql -v ON_ERROR_STOP=1 -f 036_ai_generation_claim_bounded_locking.rollback.sql
--
-- ORDER: roll back 036 first, then (only if needed) 035 with
-- supabase/rollbacks/035_ai_generation_quotas.rollback.sql. Never run the 035 rollback while 036
-- is applied.
--
-- Restores claim_ai_generation_jobs(uuid, integer, integer, integer, integer) exactly as migration
-- 035 defined it (same signature, owner, SECURITY INVOKER, empty search_path, service_role-only
-- execution). The reservation function, the counter table, counters, jobs and every other object are
-- unchanged. After this rollback the claim may again lock more jobs than it claims (Stage S2.1F).

begin;

-- 0. Refuse unless exactly the 036 claim is installed.

do $$
declare
  v_claim oid := to_regprocedure('public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer)');
begin
  if v_claim is null
    or to_regprocedure('public.reserve_ai_generation_attempt(uuid, date, integer, integer)') is null
    or to_regclass('public.ai_generation_quota_counters') is null then
    raise exception 'rollback_036_refused: migration 035 objects are missing';
  end if;
  if to_regprocedure('public.claim_ai_generation_jobs(uuid, integer, integer)') is not null then
    raise exception 'rollback_036_refused: a three-argument claim exists';
  end if;
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_claim
        and md5(replace(p.prosrc, chr(13), '')) = 'b74879cf92c9f4df15134136252f5685'
        and p.prorettype = 'jsonb'::regtype
        and not p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'rollback_036_refused: the installed claim is not the migration 036 implementation';
  end if;
end $$;

-- 1. The migration 035 claim, byte-for-byte (CREATE OR REPLACE keeps the owner and the grants).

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

-- 2. Confirm the result.

do $$
declare
  v_claim oid := to_regprocedure('public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer)');
  v_grants text;
begin
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_claim
        and md5(replace(p.prosrc, chr(13), '')) = 'f3fb5846415ce0ec90089afd31fc2233'
        and p.prorettype = 'jsonb'::regtype
        and not p.prosecdef
        and p.proconfig = array['search_path=""']
        and p.proowner = (select r.proowner from pg_catalog.pg_proc r
                          where r.oid = to_regprocedure('public.reserve_ai_generation_attempt(uuid, date, integer, integer)'))) then
    raise exception 'rollback_036_failed: the claim is not the migration 035 implementation';
  end if;

  select coalesce(string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1), '')
  into v_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
  where p.oid = v_claim and a.grantee <> p.proowner;
  if v_grants <> 'service_role:EXECUTE' then
    raise exception 'rollback_036_failed: the claim is executable by a role other than service_role';
  end if;
end $$;

commit;
