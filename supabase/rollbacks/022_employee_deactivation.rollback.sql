-- ROLLBACK for migration 022_employee_deactivation.sql. NOT a migration: run manually only,
-- for example: psql -v ON_ERROR_STOP=1 -f 022_employee_deactivation.rollback.sql
--
-- Refuses, changing nothing, while any profile is deactivated: dropping the columns would
-- silently give those people their access back. Reactivate them through the application first,
-- or decide on them explicitly, before rolling back.
-- Audit history ("Employee Deactivated" / "Employee Reactivated") survives a rollback; the
-- current deactivation state and reasons on profiles do not.
-- Supabase Auth bans are NOT lifted by this SQL. Review and unban affected accounts through the
-- Auth admin API as a separate, coordinated step.
-- Roll the application back first, so nothing calls set_profile_active_state or
-- current_account_status after they are removed. Migrations 014-021 are not touched, except that
-- review_generated_content is restored to its migration 020 definition.

begin;

do $$
begin
  if exists (select 1 from public.profiles where deactivated_at is not null) then
    raise exception 'rollback_018_refused: one or more profiles are deactivated; dropping the deactivation columns would restore their access. Reactivate or resolve them first.';
  end if;
end $$;

-- 1. Remove the restrictive policies added by 022 (existing policies are not touched).

drop policy if exists "Active users only" on public.achievements;
drop policy if exists "Active users only" on public.ai_generation_jobs;
drop policy if exists "Active users only" on public.ai_usage_records;
drop policy if exists "Active users only" on public.audit_logs;
drop policy if exists "Active users only" on public.automation_rules;
drop policy if exists "Active users only" on public.campaign_participants;
drop policy if exists "Active users only" on public.campaigns;
drop policy if exists "Active users only" on public.certificates;
drop policy if exists "Active users only" on public.companies;
drop policy if exists "Active users only" on public.content_reviews;
drop policy if exists "Active users only" on public.daily_missions;
drop policy if exists "Active users only" on public.departments;
drop policy if exists "Active users only" on public.employee_achievements;
drop policy if exists "Active users only" on public.employee_import_batches;
drop policy if exists "Active users only" on public.employee_import_errors;
drop policy if exists "Active users only" on public.employee_invitations;
drop policy if exists "Active users only" on public.employee_xp;
drop policy if exists "Active users only" on public.flashcards;
drop policy if exists "Active users only" on public.generated_content;
drop policy if exists "Active users only" on public.learning_modules;
drop policy if exists "Active users only" on public.mission_progress;
drop policy if exists "Active users only" on public.notification_deliveries;
drop policy if exists "Active users only" on public.notification_preferences;
drop policy if exists "Active users only" on public.notifications;
drop policy if exists "Active users only" on public.policies;
drop policy if exists "Active users only" on public.policy_documents;
drop policy if exists "Active users only" on public.profiles;
drop policy if exists "Active users only" on public.quiz_answers;
drop policy if exists "Active users only" on public.quiz_questions;
drop policy if exists "Active users only" on public.scenario_answers;
drop policy if exists "Active users only" on public.scenarios;
drop policy if exists "Active users only" on storage.objects;

-- 2. Remove the functions added by 022, restore is_company_admin exactly as in migration 010 and
-- review_generated_content exactly as in migration 020.

drop function if exists public.set_profile_active_state(uuid, uuid, text, text, uuid);
drop function if exists public.current_account_status();
drop function if exists public.is_active_user();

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
  );
$$;

-- Restore review_generated_content exactly as defined in migration 020 (without the active
-- reviewer check, which needs the deactivated_at column removed below). Owner and grants are
-- kept by CREATE OR REPLACE and restated.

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

  -- FOR SHARE makes a concurrent role or company change wait until this transaction ends.
  select p.role, p.company_id
  into v_actor_role, v_actor_company_id
  from public.profiles p
  where p.id = p_actor_id
  for share;

  if not found or v_actor_company_id is null or coalesce(v_actor_role, '') not in ('admin', 'super_admin') then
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

-- 3. Remove the request-ID index, the guard triggers and function, and the profile state.

drop index if exists public.idx_audit_logs_profile_request_id;

drop trigger if exists guard_profile_deactivation_fields on public.profiles;
drop trigger if exists guard_profile_deactivation_fields_insert on public.profiles;
drop function if exists public.guard_profile_deactivation_fields();

drop index if exists public.idx_profiles_active_admins;

alter table public.profiles
  drop constraint if exists profiles_deactivation_state_check,
  drop constraint if exists profiles_deactivation_reason_check;

alter table public.profiles
  drop column if exists deactivation_reason,
  drop column if exists deactivated_by,
  drop column if exists deactivated_at;

commit;
