-- Migration 043: Campaign lifecycle, publication and mission creation (Phase 10, Stage R10.3-2D.4).
--
-- Campaign publication is the employee-visibility gate (migration 040: is_campaign_participant is false
-- for draft campaigns). Before this migration an administrator could change campaigns.status directly
-- through the API (002 "Admins can manage company campaigns", FOR ALL), skipping every validation, and
-- nothing created daily_missions. After it:
--
--   draft -> published   only through public.publish_campaign (validated, missions created, atomic)
--   published -> archived only through public.archive_campaign (evidence preserved)
--   every other status change, and inserting a campaign in any status but draft, is refused.
--
-- Both functions set the transaction-local marker safetyxp.campaign_lifecycle (reserved by migration
-- 042), which is the only way through the status guard; even then only status, published_at and
-- updated_at may change in that update. Migration 042's AI-content guard honours the same marker for
-- status-only changes of AI rows in non-draft campaigns.
--
-- Missions (owner decisions R10.3-2D.4): one mission per REQUIRED activity, all scheduled on the start
-- date (company-local; publication date for existing participants, assignment date for later ones):
--   * one 'lesson' mission per learning module, when the campaign requires lessons;
--   * one 'quiz' mission covering all quiz questions, when it requires quizzes;
--   * one 'scenario' mission covering all scenarios, when it requires scenarios.
-- Flashcards get no mission. xp_reward is 0 (XP is a later stage). A unique per-activity index
-- (campaign, employee, type, module or none) makes every creation idempotent.
--
-- Assignment (024's insert policy is unchanged): a BEFORE INSERT trigger on campaign_participants
-- refuses deactivated, non-employee or other-company profiles and campaigns that are not draft or
-- published, and locks the campaign FOR SHARE (serialising with publication's FOR UPDATE). An AFTER
-- INSERT trigger creates the participant's missions when the campaign is published, in the same
-- statement. Evidence is written only by these SECURITY DEFINER database functions (024's boundary).
--
-- Evidence protection: a campaign may be deleted only while it is draft, holds no AI package and has
-- no missions, answers or certificates; quiz questions and scenarios with answers and modules with
-- missions cannot be deleted (each would cascade into or orphan training evidence).
--
-- RLS, tenant isolation, the employee policies (040), the evidence lockdown (024) and migrations
-- 038-042 are unchanged. Rollback: supabase/rollbacks/043_campaign_lifecycle.rollback.sql.

-- 0. Preconditions.

do $$
declare
  v_check text;
begin
  -- 0a. Migration 042 exactly as accepted (its AI-content guard reads the lifecycle marker).
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.materialize_ai_generation_package(uuid, uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '9c1d9e4273a599b34170019e84b2993d' and p.prosecdef)
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_ai_materialized_content()')
        and md5(replace(p.prosrc, chr(13), '')) = 'bcbaf3b4a574411ae9adf5affba16a05')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_ai_package_campaign()')
        and md5(replace(p.prosrc, chr(13), '')) = 'e24f3af22af0ba019751afdd4350e45e')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.ai_package_item_options_ok(jsonb, jsonb)')
        and md5(replace(p.prosrc, chr(13), '')) = '3e42b5beca7f4208f722565dfe5ae6f7')
    or to_regclass('public.campaign_ai_packages') is null then
    raise exception 'migration_043_refused: migration 042 is missing or is not the accepted implementation';
  end if;

  -- 0b. Migration 040's participant helper (draft campaigns invisible to employees).
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.is_campaign_participant(uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = 'cfb462b07dee8c3362609fb99d41e272' and p.prosecdef) then
    raise exception 'migration_043_refused: is_campaign_participant is missing or is not the migration 040 implementation';
  end if;

  -- 0c. Migration 024's evidence boundary: no client writes to missions or progress, insert-only
  -- assignment with the administrator policy.
  if has_table_privilege('authenticated', 'public.daily_missions', 'INSERT')
    or has_table_privilege('authenticated', 'public.daily_missions', 'UPDATE')
    or has_table_privilege('authenticated', 'public.mission_progress', 'INSERT')
    or has_table_privilege('authenticated', 'public.campaign_participants', 'UPDATE')
    or has_table_privilege('authenticated', 'public.campaign_participants', 'DELETE')
    or not exists (select 1 from pg_catalog.pg_policies pol
      where pol.schemaname = 'public' and pol.tablename = 'campaign_participants'
        and pol.policyname = 'Admins can assign campaign participants' and pol.cmd = 'INSERT') then
    raise exception 'migration_043_refused: the migration 024 evidence write boundary is not installed';
  end if;

  -- 0d. The status set this migration relies on (001).
  select pg_catalog.pg_get_constraintdef(c.oid) into v_check
  from pg_catalog.pg_constraint c
  where c.conrelid = 'public.campaigns'::regclass and c.conname = 'campaigns_status_check';
  if v_check is null or v_check not like '%''draft''%' or v_check not like '%''published''%' or v_check not like '%''archived''%' then
    raise exception 'migration_043_refused: campaigns_status_check does not include draft, published and archived';
  end if;

  -- 0e. No duplicate activity exists, so the per-activity index can be built without changing data.
  if exists (
      select 1 from public.daily_missions m
      group by m.campaign_id, m.employee_id, m.type, coalesce(m.module_id, '00000000-0000-0000-0000-000000000000'::uuid)
      having pg_catalog.count(*) > 1) then
    raise exception 'migration_043_refused: duplicate daily missions exist for one activity; resolve them first';
  end if;

  -- 0f. Nothing from this migration exists yet, and no function sets the lifecycle marker.
  if to_regprocedure('public.publish_campaign(uuid, uuid, uuid)') is not null
    or to_regprocedure('public.archive_campaign(uuid, uuid, uuid)') is not null
    or to_regclass('public.idx_daily_missions_activity') is not null then
    raise exception 'migration_043_refused: an object of migration 043 already exists';
  end if;
  if exists (select 1 from pg_catalog.pg_proc p
      where p.prosrc like '%set_config(''safetyxp.campaign_lifecycle''%') then
    raise exception 'migration_043_refused: another function sets the campaign lifecycle marker';
  end if;
end;
$$;

-- 1. One mission per activity: a module's lesson, or the campaign's quiz or scenario (no module).

create unique index idx_daily_missions_activity
  on public.daily_missions (campaign_id, employee_id, type, coalesce(module_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- 2. Publication rules (internal). Returns the fixed issue codes, empty when the campaign is publishable.
-- Content counted is what employees would receive: modules not archived, assessment items active.

create function public.campaign_publication_issues(p_campaign_id uuid)
returns text[]
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_campaign public.campaigns%rowtype;
  v_issues text[] := array[]::text[];
  v_modules integer;
  v_quiz integer;
  v_scenarios integer;
  v_flashcards integer;
  v_policy_company uuid;
  v_policy_status text;
  v_policy_found boolean;
begin
  select * into v_campaign from public.campaigns c where c.id = p_campaign_id;
  if not found then
    return array['campaign_not_found'];
  end if;

  select pg_catalog.count(*)::integer into v_modules from public.learning_modules m
  where m.campaign_id = p_campaign_id and m.status <> 'archived';
  select pg_catalog.count(*)::integer into v_quiz from public.quiz_questions q
  where q.campaign_id = p_campaign_id and q.status = 'active';
  select pg_catalog.count(*)::integer into v_scenarios from public.scenarios s
  where s.campaign_id = p_campaign_id and s.status = 'active';
  select pg_catalog.count(*)::integer into v_flashcards from public.flashcards f
  where f.campaign_id = p_campaign_id and f.status = 'active';

  if v_modules + v_quiz + v_scenarios + v_flashcards = 0 then
    v_issues := pg_catalog.array_append(v_issues, 'campaign_content_missing'::text);
  end if;

  -- Required content must exist (the requirement flags of migration 003; the quiz default stays true).
  if v_campaign.required_lesson_completion and v_modules = 0 then
    v_issues := pg_catalog.array_append(v_issues, 'lessons_missing'::text);
  end if;
  if v_campaign.required_quiz_completion and v_quiz = 0 then
    v_issues := pg_catalog.array_append(v_issues, 'quiz_questions_missing'::text);
  end if;
  if v_campaign.required_scenario_completion and v_scenarios = 0 then
    v_issues := pg_catalog.array_append(v_issues, 'scenarios_missing'::text);
  end if;

  -- Everything employees would receive must be deliverable and gradable.
  if exists (select 1 from public.learning_modules m
      where m.campaign_id = p_campaign_id and m.status <> 'archived'
        and (pg_catalog.btrim(coalesce(m.title, '')) = '' or pg_catalog.btrim(coalesce(m.content, '')) = '')) then
    v_issues := pg_catalog.array_append(v_issues, 'lesson_invalid'::text);
  end if;
  if exists (select 1 from public.quiz_questions q
      where q.campaign_id = p_campaign_id and q.status = 'active'
        and (pg_catalog.btrim(coalesce(q.question, '')) = ''
          or not public.ai_package_item_options_ok(q.options, pg_catalog.to_jsonb(q.correct_answer)))) then
    v_issues := pg_catalog.array_append(v_issues, 'quiz_question_invalid'::text);
  end if;
  if exists (select 1 from public.scenarios s
      where s.campaign_id = p_campaign_id and s.status = 'active'
        and (pg_catalog.btrim(coalesce(s.title, '')) = '' or pg_catalog.btrim(coalesce(s.situation, '')) = ''
          or not public.ai_package_item_options_ok(s.options, pg_catalog.to_jsonb(s.correct_response)))) then
    v_issues := pg_catalog.array_append(v_issues, 'scenario_invalid'::text);
  end if;
  if exists (select 1 from public.flashcards f
      where f.campaign_id = p_campaign_id and f.status = 'active'
        and (pg_catalog.btrim(coalesce(f.front, '')) = '' or pg_catalog.btrim(coalesce(f.back, '')) = '')) then
    v_issues := pg_catalog.array_append(v_issues, 'flashcard_invalid'::text);
  end if;

  -- Requirements that cannot be satisfied or are out of range (no final assessment content exists).
  if v_campaign.requires_final_assessment then
    v_issues := pg_catalog.array_append(v_issues, 'final_assessment_unsupported'::text);
  end if;
  if v_campaign.minimum_quiz_score is null or v_campaign.minimum_quiz_score < 0 or v_campaign.minimum_quiz_score > 100
    or v_campaign.minimum_final_assessment_score is null
    or v_campaign.minimum_final_assessment_score < 0 or v_campaign.minimum_final_assessment_score > 100
    or (v_campaign.certificate_expiry_days is not null and v_campaign.certificate_expiry_days <= 0) then
    v_issues := pg_catalog.array_append(v_issues, 'requirements_invalid'::text);
  end if;

  -- Deadlines: internally consistent only (existing semantics; no new deadline rule).
  if v_campaign.learning_deadline > v_campaign.official_deadline then
    v_issues := pg_catalog.array_append(v_issues, 'deadline_invalid'::text);
  end if;

  -- Policy relationship: the company's own policy, not archived.
  if v_campaign.policy_id is not null then
    select true, po.company_id, po.status into v_policy_found, v_policy_company, v_policy_status
    from public.policies po where po.id = v_campaign.policy_id;
    if not coalesce(v_policy_found, false) or v_policy_company is distinct from v_campaign.company_id then
      v_issues := pg_catalog.array_append(v_issues, 'policy_unavailable'::text);
    elsif v_policy_status is distinct from 'draft' and v_policy_status is distinct from 'active' then
      v_issues := pg_catalog.array_append(v_issues, 'policy_archived'::text);
    end if;
  end if;

  -- Participants must be employees of the campaign's company (deactivated ones simply get no missions).
  if exists (select 1 from public.campaign_participants cp
      left join public.profiles p on p.id = cp.employee_id
      where cp.campaign_id = p_campaign_id
        and (p.id is null or p.role is distinct from 'employee' or p.company_id is distinct from v_campaign.company_id)) then
    v_issues := pg_catalog.array_append(v_issues, 'participant_invalid'::text);
  end if;

  return v_issues;
end;
$fn$;

-- 3. The company-local date of "now" (companies.timezone, migration 005; UTC if unusable). Internal.

create function public.campaign_company_local_date(p_company_id uuid)
returns date
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_timezone text;
begin
  select co.timezone into v_timezone from public.companies co where co.id = p_company_id;
  begin
    return (pg_catalog.now() at time zone coalesce(nullif(v_timezone, ''), 'UTC'))::date;
  exception when others then
    return (pg_catalog.now() at time zone 'UTC')::date;
  end;
end;
$fn$;

-- 4. One participant's missions for a published campaign (internal; idempotent). Returns the number
-- of missions created. Only an active employee of the campaign's company receives missions.

create function public.create_campaign_participant_missions(p_campaign_id uuid, p_employee_id uuid)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_campaign public.campaigns%rowtype;
  v_start date;
  v_next_order integer;
  v_created integer := 0;
  v_rows integer;
begin
  select * into v_campaign from public.campaigns c where c.id = p_campaign_id;
  if not found or v_campaign.status is distinct from 'published' then
    return 0;
  end if;
  if not exists (select 1 from public.profiles p
      where p.id = p_employee_id and p.role = 'employee' and p.company_id = v_campaign.company_id
        and p.deactivated_at is null) then
    return 0;
  end if;

  v_start := public.campaign_company_local_date(v_campaign.company_id);

  if v_campaign.required_lesson_completion then
    insert into public.daily_missions (campaign_id, employee_id, module_id, scheduled_date, type, title, description,
                                       estimated_minutes, order_index, status, xp_reward)
    select p_campaign_id, p_employee_id, m.id, v_start, 'lesson', m.title, m.description,
           m.estimated_minutes, m.order_index, 'scheduled', 0
    from public.learning_modules m
    where m.campaign_id = p_campaign_id and m.status = 'published'
    order by m.order_index, m.id
    on conflict do nothing;
    get diagnostics v_rows = row_count;
    v_created := v_created + v_rows;
  end if;

  select coalesce(pg_catalog.max(m.order_index), 0) + 1 into v_next_order
  from public.learning_modules m where m.campaign_id = p_campaign_id and m.status = 'published';

  if v_campaign.required_quiz_completion
    and exists (select 1 from public.quiz_questions q where q.campaign_id = p_campaign_id and q.status = 'active') then
    insert into public.daily_missions (campaign_id, employee_id, module_id, scheduled_date, type, title,
                                       order_index, status, xp_reward)
    values (p_campaign_id, p_employee_id, null, v_start, 'quiz', 'Knowledge check', v_next_order, 'scheduled', 0)
    on conflict do nothing;
    get diagnostics v_rows = row_count;
    v_created := v_created + v_rows;
  end if;

  if v_campaign.required_scenario_completion
    and exists (select 1 from public.scenarios s where s.campaign_id = p_campaign_id and s.status = 'active') then
    insert into public.daily_missions (campaign_id, employee_id, module_id, scheduled_date, type, title,
                                       order_index, status, xp_reward)
    values (p_campaign_id, p_employee_id, null, v_start, 'scenario', 'Scenario practice', v_next_order + 1, 'scheduled', 0)
    on conflict do nothing;
    get diagnostics v_rows = row_count;
    v_created := v_created + v_rows;
  end if;

  return v_created;
end;
$fn$;

-- 5. Publication readiness for the administrator (read-only; service_role only).

create function public.check_campaign_publication(p_actor_id uuid, p_company_id uuid, p_campaign_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_status text;
  v_published_at timestamptz;
  v_issues text[];
begin
  if p_actor_id is null or p_company_id is null or p_campaign_id is null then
    raise exception 'invalid_request';
  end if;
  if not exists (select 1 from public.profiles p
      where p.id = p_actor_id and p.company_id = p_company_id and p.deactivated_at is null
        and p.role in ('admin', 'super_admin')) then
    raise exception 'forbidden';
  end if;
  select c.status, c.published_at into v_status, v_published_at
  from public.campaigns c where c.id = p_campaign_id and c.company_id = p_company_id;
  if not found then
    raise exception 'campaign_not_found';
  end if;

  v_issues := case when v_status = 'draft' then public.campaign_publication_issues(p_campaign_id) else array[]::text[] end;
  return pg_catalog.jsonb_build_object(
    'campaignId', p_campaign_id,
    'status', v_status,
    'publishedAt', v_published_at,
    'publishable', v_status = 'draft' and pg_catalog.cardinality(v_issues) = 0,
    'archivable', v_status = 'published',
    'issues', pg_catalog.to_jsonb(v_issues)
  );
end;
$fn$;

-- 6. Publication: draft -> published, modules published, missions for every active participant, one
-- audit event, atomically. Lock order: actor profile FOR SHARE -> campaign FOR UPDATE -> participant
-- profiles FOR SHARE. (A concurrent assignment locks the campaign FOR SHARE in its trigger, so the two
-- serialise and no participant can miss its missions.)

create function public.publish_campaign(p_actor_id uuid, p_company_id uuid, p_campaign_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor_role text;
  v_actor_company uuid;
  v_actor_deactivated timestamptz;
  v_campaign public.campaigns%rowtype;
  v_issues text[];
  v_participant record;
  v_participants integer := 0;
  v_skipped integer := 0;
  v_missions integer := 0;
  v_now timestamptz := pg_catalog.now();
begin
  if p_actor_id is null or p_company_id is null or p_campaign_id is null then
    raise exception 'invalid_request';
  end if;

  select p.role, p.company_id, p.deactivated_at into v_actor_role, v_actor_company, v_actor_deactivated
  from public.profiles p where p.id = p_actor_id
  for share;
  if not found or v_actor_company is distinct from p_company_id or v_actor_deactivated is not null
    or coalesce(v_actor_role, '') not in ('admin', 'super_admin') then
    raise exception 'forbidden';
  end if;

  select * into v_campaign from public.campaigns c
  where c.id = p_campaign_id and c.company_id = p_company_id
  for update;
  if not found then
    raise exception 'campaign_not_found';
  end if;

  -- Idempotent: a retry after a committed publication answers without writing anything.
  if v_campaign.status = 'published' then
    return pg_catalog.jsonb_build_object('campaignId', p_campaign_id, 'status', 'published',
      'publishedAt', v_campaign.published_at, 'alreadyPublished', true, 'missionsCreated', 0,
      'participantsWithMissions', 0, 'participantsSkipped', 0);
  end if;
  if v_campaign.status = 'archived' then
    raise exception 'campaign_archived';
  end if;
  if v_campaign.status is distinct from 'draft' then
    raise exception 'campaign_not_draft';
  end if;

  perform 1 from public.profiles p
  join public.campaign_participants cp on cp.employee_id = p.id
  where cp.campaign_id = p_campaign_id
  order by p.id
  for share of p;

  v_issues := public.campaign_publication_issues(p_campaign_id);
  if pg_catalog.cardinality(v_issues) > 0 then
    raise exception '%', v_issues[1];
  end if;

  perform pg_catalog.set_config('safetyxp.campaign_lifecycle', p_campaign_id::text, true);

  -- Modules become employee-readable (040: published modules of a non-draft campaign).
  update public.learning_modules m set status = 'published'
  where m.campaign_id = p_campaign_id and m.status = 'draft';

  update public.campaigns c
  set status = 'published', published_at = v_now, updated_at = v_now
  where c.id = p_campaign_id;

  for v_participant in
    select cp.employee_id, p.deactivated_at
    from public.campaign_participants cp
    join public.profiles p on p.id = cp.employee_id
    where cp.campaign_id = p_campaign_id
    order by cp.employee_id
  loop
    if v_participant.deactivated_at is not null then
      v_skipped := v_skipped + 1;
    else
      v_missions := v_missions + public.create_campaign_participant_missions(p_campaign_id, v_participant.employee_id);
      v_participants := v_participants + 1;
    end if;
  end loop;

  perform pg_catalog.set_config('safetyxp.campaign_lifecycle', '', true);

  insert into public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
  values (p_company_id, p_actor_id, 'Campaign Published', 'campaign', p_campaign_id,
    pg_catalog.jsonb_build_object('participantsWithMissions', v_participants, 'participantsSkipped', v_skipped,
      'missionsCreated', v_missions));

  return pg_catalog.jsonb_build_object('campaignId', p_campaign_id, 'status', 'published', 'publishedAt', v_now,
    'alreadyPublished', false, 'missionsCreated', v_missions, 'participantsWithMissions', v_participants,
    'participantsSkipped', v_skipped);
end;
$fn$;

-- 7. Archive: published -> archived. Nothing is deleted or rewritten; participants keep read access to
-- what they were trained on (040 includes archived campaigns), and no new assignment is accepted.

create function public.archive_campaign(p_actor_id uuid, p_company_id uuid, p_campaign_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor_role text;
  v_actor_company uuid;
  v_actor_deactivated timestamptz;
  v_status text;
  v_now timestamptz := pg_catalog.now();
begin
  if p_actor_id is null or p_company_id is null or p_campaign_id is null then
    raise exception 'invalid_request';
  end if;

  select p.role, p.company_id, p.deactivated_at into v_actor_role, v_actor_company, v_actor_deactivated
  from public.profiles p where p.id = p_actor_id
  for share;
  if not found or v_actor_company is distinct from p_company_id or v_actor_deactivated is not null
    or coalesce(v_actor_role, '') not in ('admin', 'super_admin') then
    raise exception 'forbidden';
  end if;

  select c.status into v_status from public.campaigns c
  where c.id = p_campaign_id and c.company_id = p_company_id
  for update;
  if not found then
    raise exception 'campaign_not_found';
  end if;

  if v_status = 'archived' then
    return pg_catalog.jsonb_build_object('campaignId', p_campaign_id, 'status', 'archived', 'alreadyArchived', true);
  end if;
  if v_status is distinct from 'published' then
    raise exception 'campaign_not_published';
  end if;

  perform pg_catalog.set_config('safetyxp.campaign_lifecycle', p_campaign_id::text, true);
  update public.campaigns c set status = 'archived', updated_at = v_now where c.id = p_campaign_id;
  perform pg_catalog.set_config('safetyxp.campaign_lifecycle', '', true);

  insert into public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
  values (p_company_id, p_actor_id, 'Campaign Archived', 'campaign', p_campaign_id, '{}'::jsonb);

  return pg_catalog.jsonb_build_object('campaignId', p_campaign_id, 'status', 'archived', 'alreadyArchived', false);
end;
$fn$;

-- 8. Status guard on campaigns.

create function public.guard_campaign_lifecycle()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
begin
  if tg_op = 'INSERT' then
    if new.status is distinct from 'draft' or new.published_at is not null then
      raise exception 'campaign_status_transition_forbidden';
    end if;
    return new;
  end if;

  if new.status is not distinct from old.status and new.published_at is not distinct from old.published_at then
    return new;
  end if;

  -- Only the lifecycle functions, only their two transitions, and nothing but status, published_at
  -- and updated_at in that update.
  if coalesce(pg_catalog.current_setting('safetyxp.campaign_lifecycle', true), '') is distinct from old.id::text
    or not ((old.status = 'draft' and new.status = 'published' and new.published_at is not null)
         or (old.status = 'published' and new.status = 'archived' and new.published_at is not distinct from old.published_at))
    or (pg_catalog.to_jsonb(new) - 'status' - 'published_at' - 'updated_at')
       is distinct from (pg_catalog.to_jsonb(old) - 'status' - 'published_at' - 'updated_at') then
    raise exception 'campaign_status_transition_forbidden';
  end if;
  return new;
end;
$fn$;

create trigger guard_campaign_lifecycle
before insert or update on public.campaigns
for each row execute function public.guard_campaign_lifecycle();

-- 9. Deletion guards: nothing that holds or anchors training evidence can be deleted.

create function public.guard_campaign_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
begin
  if old.status is distinct from 'draft'
    or exists (select 1 from public.campaign_ai_packages cap where cap.campaign_id = old.id)
    or exists (select 1 from public.daily_missions m where m.campaign_id = old.id)
    or exists (select 1 from public.quiz_answers a where a.campaign_id = old.id)
    or exists (select 1 from public.scenario_answers a where a.campaign_id = old.id)
    or exists (select 1 from public.certificates ce where ce.campaign_id = old.id) then
    raise exception 'campaign_delete_forbidden';
  end if;
  return old;
end;
$fn$;

create trigger guard_campaign_delete
before delete on public.campaigns
for each row execute function public.guard_campaign_delete();

create function public.guard_campaign_content_evidence()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
begin
  if (tg_table_name = 'quiz_questions' and exists (select 1 from public.quiz_answers a where a.quiz_question_id = old.id))
    or (tg_table_name = 'scenarios' and exists (select 1 from public.scenario_answers a where a.scenario_id = old.id))
    or (tg_table_name = 'learning_modules' and exists (select 1 from public.daily_missions m where m.module_id = old.id)) then
    raise exception 'content_has_evidence';
  end if;
  return old;
end;
$fn$;

create trigger guard_campaign_content_evidence before delete on public.learning_modules
for each row execute function public.guard_campaign_content_evidence();
create trigger guard_campaign_content_evidence before delete on public.quiz_questions
for each row execute function public.guard_campaign_content_evidence();
create trigger guard_campaign_content_evidence before delete on public.scenarios
for each row execute function public.guard_campaign_content_evidence();

-- 10. Assignment: eligibility (before) and missions for a published campaign (after).

create function public.guard_campaign_participant_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_status text;
  v_company uuid;
begin
  -- FOR SHARE: waits for a publication in progress (FOR UPDATE) and blocks one until this commits.
  select c.status, c.company_id into v_status, v_company
  from public.campaigns c where c.id = new.campaign_id
  for share;
  if not found then
    raise exception 'campaign_not_found';
  end if;
  if v_status is distinct from 'draft' and v_status is distinct from 'published' then
    raise exception 'campaign_not_assignable';
  end if;
  if not exists (select 1 from public.profiles p
      where p.id = new.employee_id and p.role = 'employee' and p.company_id = v_company and p.deactivated_at is null) then
    raise exception 'participant_ineligible';
  end if;
  return new;
end;
$fn$;

create trigger guard_campaign_participant_insert
before insert on public.campaign_participants
for each row execute function public.guard_campaign_participant_insert();

create function public.create_missions_for_new_participant()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
begin
  perform public.create_campaign_participant_missions(new.campaign_id, new.employee_id);
  return null;
end;
$fn$;

create trigger create_missions_for_new_participant
after insert on public.campaign_participants
for each row execute function public.create_missions_for_new_participant();

-- 11. Privileges: the three lifecycle functions for service_role only; the rest internal.

revoke all on function public.check_campaign_publication(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.publish_campaign(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.archive_campaign(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.check_campaign_publication(uuid, uuid, uuid) to service_role;
grant execute on function public.publish_campaign(uuid, uuid, uuid) to service_role;
grant execute on function public.archive_campaign(uuid, uuid, uuid) to service_role;

revoke all on function public.campaign_publication_issues(uuid) from public, anon, authenticated, service_role;
revoke all on function public.campaign_company_local_date(uuid) from public, anon, authenticated, service_role;
revoke all on function public.create_campaign_participant_missions(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.guard_campaign_lifecycle() from public, anon, authenticated, service_role;
revoke all on function public.guard_campaign_delete() from public, anon, authenticated, service_role;
revoke all on function public.guard_campaign_content_evidence() from public, anon, authenticated, service_role;
revoke all on function public.guard_campaign_participant_insert() from public, anon, authenticated, service_role;
revoke all on function public.create_missions_for_new_participant() from public, anon, authenticated, service_role;

comment on function public.publish_campaign(uuid, uuid, uuid) is
  'Migration 043 (Stage R10.3-2D.4): validates and publishes a draft campaign, publishes its modules and creates '
  'the missions of every active participant, atomically and idempotently. Service-role only.';
comment on function public.archive_campaign(uuid, uuid, uuid) is
  'Migration 043 (Stage R10.3-2D.4): archives a published campaign; nothing is deleted. Service-role only.';
comment on function public.check_campaign_publication(uuid, uuid, uuid) is
  'Migration 043 (Stage R10.3-2D.4): read-only publication readiness for an administrator. Service-role only.';

-- 12. Confirm the result.

do $$
declare
  v_fn text;
  v_grants text;
begin
  foreach v_fn in array array['public.check_campaign_publication(uuid, uuid, uuid)', 'public.publish_campaign(uuid, uuid, uuid)',
                              'public.archive_campaign(uuid, uuid, uuid)'] loop
    if not exists (select 1 from pg_catalog.pg_proc p
        where p.oid = to_regprocedure(v_fn) and p.prosecdef and p.prorettype = 'jsonb'::regtype
          and p.proconfig = array['search_path=""']) then
      raise exception 'migration_043_failed: % is not SECURITY DEFINER with an empty search_path', v_fn;
    end if;
    select coalesce(string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1), '')
    into v_grants
    from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
    where p.oid = to_regprocedure(v_fn) and a.grantee <> p.proowner;
    if v_grants <> 'service_role:EXECUTE' then
      raise exception 'migration_043_failed: % is executable by a role other than service_role', v_fn;
    end if;
  end loop;

  if exists (select 1 from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
      where p.oid in (
          to_regprocedure('public.campaign_publication_issues(uuid)'),
          to_regprocedure('public.campaign_company_local_date(uuid)'),
          to_regprocedure('public.create_campaign_participant_missions(uuid, uuid)'),
          to_regprocedure('public.guard_campaign_lifecycle()'),
          to_regprocedure('public.guard_campaign_delete()'),
          to_regprocedure('public.guard_campaign_content_evidence()'),
          to_regprocedure('public.guard_campaign_participant_insert()'),
          to_regprocedure('public.create_missions_for_new_participant()'))
        and a.grantee <> p.proowner) then
    raise exception 'migration_043_failed: an internal migration 043 function is executable by a client role';
  end if;

  if (select count(*) from pg_catalog.pg_trigger t where t.tgenabled = 'O' and (
        (t.tgname in ('guard_campaign_lifecycle', 'guard_campaign_delete') and t.tgrelid = 'public.campaigns'::regclass)
        or (t.tgname = 'guard_campaign_content_evidence' and t.tgrelid in ('public.learning_modules'::regclass,
              'public.quiz_questions'::regclass, 'public.scenarios'::regclass))
        or (t.tgname in ('guard_campaign_participant_insert', 'create_missions_for_new_participant')
            and t.tgrelid = 'public.campaign_participants'::regclass))) <> 7 then
    raise exception 'migration_043_failed: a migration 043 trigger is missing or disabled';
  end if;

  if not exists (select 1 from pg_catalog.pg_index i
      where i.indexrelid = to_regclass('public.idx_daily_missions_activity') and i.indisunique) then
    raise exception 'migration_043_failed: idx_daily_missions_activity is missing';
  end if;

  -- 024's boundary is unchanged.
  if has_table_privilege('authenticated', 'public.daily_missions', 'INSERT')
    or has_table_privilege('authenticated', 'public.campaign_participants', 'UPDATE') then
    raise exception 'migration_043_failed: the migration 024 evidence boundary changed';
  end if;
end;
$$;
