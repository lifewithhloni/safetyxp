-- ROLLBACK for migration 037_legacy_per_row_review_lockdown.sql. NOT a migration: run manually
-- only, for example: psql -v ON_ERROR_STOP=1 -f 037_legacy_per_row_review_lockdown.rollback.sql
--
-- WARNING: this REOPENS the legacy per-row workflow. After it, any active administrator can again
-- approve, reject and PUBLISH a single generated_content row of any type through
-- public.review_generated_content, bypassing every package-level rule (job linkage, provenance,
-- source pin, grounding, completeness), and published rows are readable by every company member.
-- Do not run it while the package workflow is in use, and never casually.
--
-- Restores public.review_generated_content(uuid, uuid, text, text, text, uuid) exactly as migration
-- 022 defined it (same signature, owner, SECURITY INVOKER, empty search_path, service_role-only
-- execution) and removes the comment migration 037 added (022 had none). Every generated_content,
-- content_reviews and audit_logs row, every other function, trigger, policy and grant is unchanged.

begin;

-- 0. Refuse unless exactly the migration 037 lockdown is installed.

do $$
declare
  v_fn oid := to_regprocedure('public.review_generated_content(uuid, uuid, text, text, text, uuid)');
begin
  if v_fn is null then
    raise exception 'rollback_037_refused: public.review_generated_content(uuid, uuid, text, text, text, uuid) is missing';
  end if;
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_fn
        and md5(replace(p.prosrc, chr(13), '')) = '64d673c490bc2eb916ff1a04fdbefa64'
        and p.prorettype = 'jsonb'::regtype
        and not p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'rollback_037_refused: the installed review_generated_content is not the migration 037 lockdown';
  end if;
end $$;

-- 1. The migration 022 function, byte-for-byte (CREATE OR REPLACE keeps the owner and the grants).

create or replace function public.review_generated_content(
  p_content_id uuid,
  p_actor_id uuid,
  p_action text,
  p_expected_sha256 text,
  p_notes text,
  p_request_id uuid
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_from_status text;
  v_to_status text;
  v_event text;
  v_review_status text;
  v_notes text;
  v_actor_role text;
  v_actor_company_id uuid;
  v_actor_deactivated_at timestamptz;
  v_content_status text;
  v_content jsonb;
  v_stored_sha256 text;
  v_current_sha256 text;
  v_approved_sha256 text;
  v_existing record;
  v_review_id uuid;
  v_constraint text;
begin
  if p_content_id is null or p_actor_id is null or p_request_id is null then
    raise exception 'invalid_request';
  end if;

  case p_action
    when 'approve' then
      v_from_status := 'UNDER_REVIEW';
      v_to_status := 'APPROVED';
      v_event := 'Generated Content Approved';
      v_review_status := 'approved';
    when 'reject' then
      v_from_status := 'UNDER_REVIEW';
      v_to_status := 'REJECTED';
      v_event := 'Generated Content Rejected';
      v_review_status := 'rejected';
    when 'publish' then
      v_from_status := 'APPROVED';
      v_to_status := 'PUBLISHED';
      v_event := 'Generated Content Published';
      v_review_status := null;
    else
      raise exception 'invalid_action';
  end case;

  if p_notes is not null and pg_catalog.char_length(p_notes) > 2000 then
    raise exception 'notes_too_long';
  end if;

  if p_action = 'publish' then
    if p_notes is not null then
      raise exception 'notes_not_allowed';
    end if;
    if p_expected_sha256 is not null then
      raise exception 'invalid_request';
    end if;
  else
    if p_expected_sha256 is null or p_expected_sha256 !~ '^[0-9a-f]{64}$' then
      raise exception 'invalid_content_hash';
    end if;
    v_notes := nullif(pg_catalog.btrim(p_notes), '');
    if p_action = 'reject' and v_notes is null then
      raise exception 'notes_required';
    end if;
  end if;

  -- FOR SHARE makes a concurrent role, company or active-state change wait until this
  -- transaction ends; a deactivation already in progress is waited for and then seen here.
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

  -- Missing and cross-company content are indistinguishable. FOR UPDATE serialises every
  -- transition on this row.
  select gc.status, gc.content, gc.content_sha256
  into v_content_status, v_content, v_stored_sha256
  from public.generated_content gc
  where gc.id = p_content_id
    and gc.company_id = v_actor_company_id
  for update;

  if not found then
    raise exception 'not_found';
  end if;

  -- A repeated request returns its original outcome only for the same actor, content and
  -- action; any other reuse of the request ID is refused.
  select a.user_id, a.entity_id, a.action, a.metadata
  into v_existing
  from public.audit_logs a
  where a.entity_type = 'generated_content'
    and (a.metadata ->> 'requestId') is not null
    and (a.metadata ->> 'requestId') = p_request_id::text
  limit 1;

  if found then
    if v_existing.user_id = p_actor_id
      and v_existing.entity_id = p_content_id
      and v_existing.action = v_event then
      return pg_catalog.jsonb_build_object(
        'status', v_existing.metadata ->> 'toStatus',
        'reviewId', v_existing.metadata -> 'reviewId',
        'contentSha256', v_existing.metadata ->> 'contentSha256',
        'requestId', p_request_id,
        'replayed', true
      );
    end if;
    raise exception 'request_id_conflict';
  end if;

  if v_content_status is distinct from v_from_status then
    raise exception 'invalid_transition' using detail = coalesce(v_content_status, '');
  end if;

  -- Recomputed from the locked row rather than trusting the stored column alone.
  v_current_sha256 := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_content::text, 'UTF8')), 'hex');
  if v_stored_sha256 is distinct from v_current_sha256 then
    raise exception 'content_changed';
  end if;

  if p_action = 'publish' then
    select r.content_sha256
    into v_approved_sha256
    from public.content_reviews r
    where r.generated_content_id = p_content_id
      and r.status = 'approved'
    order by r.reviewed_at desc nulls last
    limit 1;

    -- Approvals recorded before this migration carry no hash and cannot be published.
    if v_approved_sha256 is null then
      raise exception 'approval_hash_missing';
    end if;
    if v_approved_sha256 <> v_current_sha256 then
      raise exception 'content_changed';
    end if;
  elsif p_expected_sha256 <> v_current_sha256 then
    raise exception 'content_changed';
  end if;

  if v_review_status is not null then
    insert into public.content_reviews (generated_content_id, reviewer_id, status, notes, reviewed_at, content_sha256)
    values (p_content_id, p_actor_id, v_review_status, v_notes, pg_catalog.now(), v_current_sha256)
    returning id into v_review_id;
  end if;

  -- Authorises exactly this transition for the status guard (migration 020). The setting is
  -- transaction-local and is cleared straight after the update.
  perform pg_catalog.set_config('safetyxp.review_transition', v_from_status || '>' || v_to_status, true);

  update public.generated_content
  set status = v_to_status,
      updated_at = pg_catalog.now()
  where id = p_content_id
    and company_id = v_actor_company_id
    and status = v_from_status;

  -- Cannot happen while the row is locked; kept so a status change is never assumed.
  if not found then
    raise exception 'transition_failed';
  end if;

  perform pg_catalog.set_config('safetyxp.review_transition', '', true);

  begin
    insert into public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
    values (
      v_actor_company_id,
      p_actor_id,
      v_event,
      'generated_content',
      p_content_id,
      pg_catalog.jsonb_build_object(
        'contentSha256', v_current_sha256,
        'requestId', p_request_id::text,
        'fromStatus', v_from_status,
        'toStatus', v_to_status
      ) || case
        when v_review_id is null then '{}'::jsonb
        else pg_catalog.jsonb_build_object('reviewId', v_review_id)
      end
    );
  exception
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'idx_audit_logs_generated_content_request_id' then
        raise exception 'request_id_conflict';
      end if;
      raise;
  end;

  return pg_catalog.jsonb_build_object(
    'status', v_to_status,
    'reviewId', v_review_id,
    'contentSha256', v_current_sha256,
    'requestId', p_request_id,
    'replayed', false
  );
end;
$$;

comment on function public.review_generated_content(uuid, uuid, text, text, text, uuid) is null;

-- 2. Privileges, exactly as migration 022 left them.

revoke all on function public.review_generated_content(uuid, uuid, text, text, text, uuid) from public, anon, authenticated;

grant execute on function public.review_generated_content(uuid, uuid, text, text, text, uuid) to service_role;

-- 3. Confirm the result.

do $$
declare
  v_fn oid := to_regprocedure('public.review_generated_content(uuid, uuid, text, text, text, uuid)');
  v_grants text;
begin
  if v_fn is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_fn
        and md5(replace(p.prosrc, chr(13), '')) = 'b7e01dc1d541c2e12d0de399252d62b0'
        and p.prorettype = 'jsonb'::regtype
        and p.provolatile = 'v'
        and not p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'rollback_037_failed: review_generated_content is not the migration 022 implementation';
  end if;

  select coalesce(string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1), '')
  into v_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
  where p.oid = v_fn and a.grantee <> p.proowner;
  if v_grants <> 'service_role:EXECUTE' then
    raise exception 'rollback_037_failed: review_generated_content is executable by a role other than service_role';
  end if;

  if pg_catalog.obj_description(v_fn, 'pg_proc') is not null then
    raise exception 'rollback_037_failed: the migration 037 comment is still present';
  end if;
end $$;

commit;
