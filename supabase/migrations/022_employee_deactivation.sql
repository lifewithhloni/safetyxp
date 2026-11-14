-- Migration 022: Employee deactivation.
-- A deactivated profile keeps every historical record but loses all access: restrictive RLS
-- policies refuse inactive users on every application table and storage, which also stops
-- still-valid JWTs immediately. Deactivation and reactivation happen only through
-- public.set_profile_active_state, which updates the profile and writes the audit event in one
-- transaction. NULL deactivated_at means active. review_generated_content also refuses an
-- inactive reviewer (section 7).

-- 1. Deactivation state on profiles.

alter table public.profiles
  add column if not exists deactivated_at timestamptz,
  add column if not exists deactivated_by uuid references public.profiles(id) on delete set null,
  add column if not exists deactivation_reason text;

alter table public.profiles
  drop constraint if exists profiles_deactivation_reason_check;

alter table public.profiles
  add constraint profiles_deactivation_reason_check
  check (deactivation_reason is null
    or deactivation_reason in ('left_company', 'leave_of_absence', 'role_change', 'disciplinary_action', 'other'));

-- deactivated_by may be NULL on a deactivated profile once the acting profile is deleted.
alter table public.profiles
  drop constraint if exists profiles_deactivation_state_check;

alter table public.profiles
  add constraint profiles_deactivation_state_check
  check (
    (deactivated_at is null and deactivated_by is null and deactivation_reason is null)
    or (deactivated_at is not null and deactivation_reason is not null)
  );

-- Active administrators per company, counted by set_profile_active_state.
create index if not exists idx_profiles_active_admins
  on public.profiles (company_id)
  where deactivated_at is null and role in ('admin', 'super_admin');

-- 2. The deactivation fields change only inside set_profile_active_state, which sets the
-- transaction-local marker '<profile id>:<action>' around its update, or when the acting
-- profile is deleted (ON DELETE SET NULL on deactivated_by, recognised as in migration 021).

create or replace function public.guard_profile_deactivation_fields()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if new.deactivated_at is not null or new.deactivated_by is not null or new.deactivation_reason is not null then
      raise exception 'profile_deactivation_fields_protected';
    end if;
    return new;
  end if;

  if pg_catalog.current_setting('safetyxp.profile_state', true)
      = new.id::text || ':' || (case when new.deactivated_at is null then 'reactivate' else 'deactivate' end)
    and (old.deactivated_at is null) = (new.deactivated_at is not null)
    and (pg_catalog.to_jsonb(new) - array['deactivated_at', 'deactivated_by', 'deactivation_reason', 'updated_at'])
      = (pg_catalog.to_jsonb(old) - array['deactivated_at', 'deactivated_by', 'deactivation_reason', 'updated_at']) then
    return new;
  end if;

  if pg_catalog.pg_trigger_depth() > 1
    and old.deactivated_by is not null
    and new.deactivated_by is null
    and (pg_catalog.to_jsonb(new) - 'deactivated_by') = (pg_catalog.to_jsonb(old) - 'deactivated_by') then
    if not exists (select 1 from public.profiles p where p.id = old.deactivated_by) then
      return new;
    end if;
  end if;

  raise exception 'profile_deactivation_fields_protected';
end;
$$;

drop trigger if exists guard_profile_deactivation_fields on public.profiles;

create trigger guard_profile_deactivation_fields
before update of deactivated_at, deactivated_by, deactivation_reason on public.profiles
for each row
when (old.deactivated_at is distinct from new.deactivated_at
  or old.deactivated_by is distinct from new.deactivated_by
  or old.deactivation_reason is distinct from new.deactivation_reason)
execute function public.guard_profile_deactivation_fields();

drop trigger if exists guard_profile_deactivation_fields_insert on public.profiles;

create trigger guard_profile_deactivation_fields_insert
before insert on public.profiles
for each row
execute function public.guard_profile_deactivation_fields();

revoke all on function public.guard_profile_deactivation_fields() from public, anon, authenticated, service_role;

-- 3. Helpers. SECURITY DEFINER (owner postgres, which bypasses RLS) so reading profiles here
-- does not re-enter the profiles policies. Both report only the caller's own state.

create or replace function public.is_active_user()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.deactivated_at is null
  );
$$;

revoke all on function public.is_active_user() from public, anon, authenticated, service_role;
grant execute on function public.is_active_user() to authenticated;

create or replace function public.current_account_status()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select case when p.deactivated_at is null then 'active' else 'deactivated' end
     from public.profiles p
     where p.id = auth.uid()),
    'missing'
  );
$$;

revoke all on function public.current_account_status() from public, anon, authenticated, service_role;
grant execute on function public.current_account_status() to authenticated;

-- Company-admin checks also require an active profile. Same definition as migration 010 plus
-- the deactivated_at condition; owner, security model and grants are unchanged.
create or replace function public.is_company_admin(company_id_input uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles
    where id = auth.uid()
      and company_id = company_id_input
      and role in ('admin', 'super_admin')
      and deactivated_at is null
  );
$$;

-- 4. Inactive users are refused on every table with client policies and on storage objects.
-- Restrictive policies are ANDed with all existing permissive policies. cron_job_locks has no
-- client policies and already refuses every client.

drop policy if exists "Active users only" on public.achievements;
create policy "Active users only" on public.achievements as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.ai_generation_jobs;
create policy "Active users only" on public.ai_generation_jobs as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.ai_usage_records;
create policy "Active users only" on public.ai_usage_records as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.audit_logs;
create policy "Active users only" on public.audit_logs as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.automation_rules;
create policy "Active users only" on public.automation_rules as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.campaign_participants;
create policy "Active users only" on public.campaign_participants as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.campaigns;
create policy "Active users only" on public.campaigns as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.certificates;
create policy "Active users only" on public.certificates as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.companies;
create policy "Active users only" on public.companies as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.content_reviews;
create policy "Active users only" on public.content_reviews as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.daily_missions;
create policy "Active users only" on public.daily_missions as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.departments;
create policy "Active users only" on public.departments as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.employee_achievements;
create policy "Active users only" on public.employee_achievements as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.employee_import_batches;
create policy "Active users only" on public.employee_import_batches as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.employee_import_errors;
create policy "Active users only" on public.employee_import_errors as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.employee_invitations;
create policy "Active users only" on public.employee_invitations as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.employee_xp;
create policy "Active users only" on public.employee_xp as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.flashcards;
create policy "Active users only" on public.flashcards as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.generated_content;
create policy "Active users only" on public.generated_content as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.learning_modules;
create policy "Active users only" on public.learning_modules as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.mission_progress;
create policy "Active users only" on public.mission_progress as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.notification_deliveries;
create policy "Active users only" on public.notification_deliveries as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.notification_preferences;
create policy "Active users only" on public.notification_preferences as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.notifications;
create policy "Active users only" on public.notifications as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.policies;
create policy "Active users only" on public.policies as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.policy_documents;
create policy "Active users only" on public.policy_documents as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.profiles;
create policy "Active users only" on public.profiles as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.quiz_answers;
create policy "Active users only" on public.quiz_answers as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.quiz_questions;
create policy "Active users only" on public.quiz_questions as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.scenario_answers;
create policy "Active users only" on public.scenario_answers as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on public.scenarios;
create policy "Active users only" on public.scenarios as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

drop policy if exists "Active users only" on storage.objects;
create policy "Active users only" on storage.objects as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

-- 5. One audit event per profile-state request ID. The company lock serialises retries; this
-- index rejects a request ID reused concurrently.

create unique index if not exists idx_audit_logs_profile_request_id
  on public.audit_logs ((metadata ->> 'requestId'))
  where entity_type = 'profile' and (metadata ->> 'requestId') is not null;

-- 6. Deactivation and reactivation.

create or replace function public.set_profile_active_state(
  p_target_id uuid,
  p_actor_id uuid,
  p_action text,
  p_reason text,
  p_request_id uuid
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_event text;
  v_company_id uuid;
  v_actor record;
  v_target record;
  v_existing record;
  v_from_state text;
  v_to_state text;
  v_other_active_admins integer;
  v_constraint text;
begin
  if p_target_id is null or p_actor_id is null or p_request_id is null then
    raise exception 'invalid_request';
  end if;

  case p_action
    when 'deactivate' then
      v_event := 'Employee Deactivated';
      v_from_state := 'active';
      v_to_state := 'deactivated';
      if p_reason is null
        or p_reason not in ('left_company', 'leave_of_absence', 'role_change', 'disciplinary_action', 'other') then
        raise exception 'invalid_reason';
      end if;
    when 'reactivate' then
      v_event := 'Employee Reactivated';
      v_from_state := 'deactivated';
      v_to_state := 'active';
      if p_reason is not null then
        raise exception 'invalid_reason';
      end if;
    else
      raise exception 'invalid_action';
  end case;

  if p_target_id = p_actor_id then
    raise exception 'forbidden_self';
  end if;

  -- Every state change in a company is serialised, so concurrent requests cannot together
  -- leave the company without an active administrator. The lock is taken before any row lock.
  select p.company_id into v_company_id from public.profiles p where p.id = p_actor_id;
  if v_company_id is null then
    raise exception 'forbidden';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('safetyxp.profile_state:' || v_company_id::text, 0));

  -- The actor is re-checked under the lock: present, active, same company, admin role.
  select p.id, p.company_id, p.role, p.deactivated_at
  into v_actor
  from public.profiles p
  where p.id = p_actor_id
  for share;

  if not found
    or v_actor.company_id is distinct from v_company_id
    or v_actor.deactivated_at is not null
    or coalesce(v_actor.role, '') not in ('admin', 'super_admin') then
    raise exception 'forbidden';
  end if;

  -- Missing and cross-company targets are indistinguishable.
  select p.id, p.role, p.deactivated_at
  into v_target
  from public.profiles p
  where p.id = p_target_id
    and p.company_id = v_company_id
  for update;

  if not found then
    raise exception 'not_found';
  end if;

  if v_target.role in ('admin', 'super_admin') and v_actor.role <> 'super_admin' then
    raise exception 'forbidden_hierarchy';
  end if;

  -- A repeated request returns its original outcome only for the same actor, target and action.
  select a.user_id, a.entity_id, a.action, a.metadata
  into v_existing
  from public.audit_logs a
  where a.entity_type = 'profile'
    and (a.metadata ->> 'requestId') is not null
    and (a.metadata ->> 'requestId') = p_request_id::text
  limit 1;

  if found then
    if v_existing.user_id = p_actor_id
      and v_existing.entity_id = p_target_id
      and v_existing.action = v_event then
      return pg_catalog.jsonb_build_object(
        'state', v_existing.metadata ->> 'toState',
        'requestId', p_request_id,
        'replayed', true
      );
    end if;
    raise exception 'request_id_conflict';
  end if;

  -- Already in the requested state: no change and no audit event. The detail carries the state.
  if (v_target.deactivated_at is null) = (v_to_state = 'active') then
    raise exception 'invalid_transition' using detail = v_to_state;
  end if;

  if v_to_state = 'deactivated' and v_target.role in ('admin', 'super_admin') then
    select pg_catalog.count(*)
    into v_other_active_admins
    from public.profiles p
    where p.company_id = v_company_id
      and p.role in ('admin', 'super_admin')
      and p.deactivated_at is null
      and p.id <> p_target_id;
    if v_other_active_admins = 0 then
      raise exception 'last_active_admin';
    end if;
  end if;

  perform pg_catalog.set_config('safetyxp.profile_state', p_target_id::text || ':' || p_action, true);

  update public.profiles
  set deactivated_at = case when v_to_state = 'deactivated' then pg_catalog.now() else null end,
      deactivated_by = case when v_to_state = 'deactivated' then p_actor_id else null end,
      deactivation_reason = case when v_to_state = 'deactivated' then p_reason else null end,
      updated_at = pg_catalog.now()
  where id = p_target_id
    and company_id = v_company_id;

  if not found then
    raise exception 'transition_failed';
  end if;

  perform pg_catalog.set_config('safetyxp.profile_state', '', true);

  begin
    insert into public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
    values (
      v_company_id,
      p_actor_id,
      v_event,
      'profile',
      p_target_id,
      pg_catalog.jsonb_build_object(
        'reasonCode', p_reason,
        'requestId', p_request_id::text,
        'fromState', v_from_state,
        'toState', v_to_state
      )
    );
  exception
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'idx_audit_logs_profile_request_id' then
        raise exception 'request_id_conflict';
      end if;
      raise;
  end;

  return pg_catalog.jsonb_build_object(
    'state', v_to_state,
    'requestId', p_request_id,
    'replayed', false
  );
end;
$$;

comment on function public.set_profile_active_state(uuid, uuid, text, text, uuid) is
  'Trust boundary: callable only by service_role. p_actor_id is asserted by the server, which must '
  'derive it from the verified session (auth.getUser) and never from request data; auth.uid() is '
  'NULL here. The function authorises that actor against current data (active, admin role, same '
  'company, hierarchy) but cannot authenticate it.';

revoke all on function public.set_profile_active_state(uuid, uuid, text, text, uuid) from public, anon, authenticated;

grant execute on function public.set_profile_active_state(uuid, uuid, text, text, uuid) to service_role;

-- 7. review_generated_content (migration 020) with one addition: the reviewer must be active.
-- The check reads deactivated_at in the same FOR SHARE row read as the role and company, so it
-- is serialised with set_profile_active_state. A deactivated reviewer gets the existing
-- 'forbidden' error before anything is read or written, including request-ID replays.
-- SECURITY INVOKER, the empty search_path, owner and grants are unchanged.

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

revoke all on function public.review_generated_content(uuid, uuid, text, text, text, uuid) from public, anon, authenticated;

grant execute on function public.review_generated_content(uuid, uuid, text, text, text, uuid) to service_role;
