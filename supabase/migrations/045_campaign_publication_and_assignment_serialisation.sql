-- Migration 045: Campaign publication and assignment serialisation (Phase 10, Stage B7; defects D1, D2, D3).
--
-- Real-PostgreSQL concurrency validation (B5, PostgreSQL 17.12, READ COMMITTED) reproduced three races,
-- each 5 of 5 times:
--   D1  An administrator's edit of a campaign's AI quiz question, scenario or flashcard that runs while
--       publish_campaign is in progress either commits after the publication (the guard read the
--       campaign as draft) or is validated only in its earlier version (the publication check ran on a
--       snapshot that missed the uncommitted edit).
--   D2  Deleting the campaign's only lesson module while publish_campaign runs: the publication waited on
--       the deleted row, skipped it and published with no lesson content.
--   D3  Assigning an employee whose deactivation was in progress: the participant guard read the profile
--       without a lock, so a participant was created for an employee deactivated first, without missions.
--
-- This migration replaces exactly two functions of migration 043. Nothing else changes: no table, column,
-- constraint, index, RLS policy, table grant, trigger definition, other function, or row.
--
--   public.publish_campaign(uuid, uuid, uuid) (D1, D2). After the campaign FOR UPDATE and the status
--   checks, and before the publication check, it now locks every content row of the campaign, in this
--   order, each table in ascending id order:
--       learning_modules FOR NO KEY UPDATE (the publication updates them)
--       quiz_questions, scenarios, flashcards FOR SHARE
--   Modules come first because deleting a module cascades (ON DELETE SET NULL) into the other three
--   tables; any other order could deadlock with such a deletion. An edit or deletion that already holds
--   a row makes the publication wait and is then included in the check; one that arrives later waits
--   for the publication and then meets the published campaign (ai_content_locked, content_has_evidence).
--   Inserts already serialise through their campaign foreign key (FOR KEY SHARE against FOR UPDATE).
--   Everything else in the function is byte-identical to migration 043.
--
--   public.guard_campaign_participant_insert() (D3). The campaign FOR SHARE stays first; the employee's
--   profile is then read FOR SHARE, which conflicts with set_profile_active_state's FOR UPDATE and with
--   any update of the deactivation fields, so assignment and deactivation always run one after the
--   other. The eligibility rules and the error codes are unchanged.
--
-- Both functions keep their owner, SECURITY DEFINER, the empty search_path, their ACLs (re-asserted below)
-- and, for publish_campaign, its comment. Rollback: supabase/rollbacks/045_campaign_publication_and_assignment_serialisation.rollback.sql
-- (it restores the exact migration 043 bodies and must run before any 044 or 043 rollback).

-- 0. Preconditions.

do $$
declare
  v_fn record;
  v_grants text;
begin
  -- 0a. Not applied yet.
  if exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.publish_campaign(uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '505b547a87e66a34626d792db18ea50c')
    or exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_campaign_participant_insert()')
        and md5(replace(p.prosrc, chr(13), '')) = 'ac71d19f02bd9713738bef06b3485615') then
    raise exception 'migration_045_refused: migration 045 is already applied';
  end if;

  -- 0b. The migration chain: migration 044 is installed.
  if to_regprocedure('public.guard_campaign_assessment_freeze()') is null
    or not exists (select 1 from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.campaigns'::regclass and t.tgname = 'guard_campaign_assessment_freeze' and t.tgenabled = 'O') then
    raise exception 'migration_045_refused: migration 044 is not installed';
  end if;

  -- 0c. The two functions replaced here and the five they depend on, exactly as accepted: body, owner,
  -- SECURITY DEFINER and the empty search_path.
  for v_fn in
    select f.sig, f.md5, p.oid, p.prosrc, p.proowner, p.prosecdef, p.proconfig from (values
      ('public.publish_campaign(uuid, uuid, uuid)', 'd0f8b53d4b3d646331ee71eab3227b03'),
      ('public.guard_campaign_participant_insert()', 'b2aa58dc675eeb4d179c455c302d3e1b'),
      ('public.campaign_publication_issues(uuid)', '90a01e52aaa055cb6b07828805491d09'),
      ('public.create_campaign_participant_missions(uuid, uuid)', '1748db276fefb28891de19286be2a900'),
      ('public.create_missions_for_new_participant()', '15be49b1bc47f8442d41ef0942d9b1a6'),
      ('public.guard_ai_materialized_content()', 'bcbaf3b4a574411ae9adf5affba16a05'),
      ('public.guard_campaign_content_evidence()', '06c41faab4e6239c8fecd921bd4728b1')) as f(sig, md5)
    left join pg_catalog.pg_proc p on p.oid = to_regprocedure(f.sig)
  loop
    if v_fn.oid is null or md5(replace(v_fn.prosrc, chr(13), '')) is distinct from v_fn.md5 then
      raise exception 'migration_045_refused: % is missing or is not the accepted implementation', v_fn.sig;
    end if;
    if v_fn.proowner <> 'postgres'::regrole then
      raise exception 'migration_045_refused: % is not owned by postgres', v_fn.sig;
    end if;
    if not v_fn.prosecdef or v_fn.proconfig is distinct from array['search_path=""'] then
      raise exception 'migration_045_refused: % is not SECURITY DEFINER with an empty search_path', v_fn.sig;
    end if;
  end loop;

  -- 0d. The ACLs of the two replaced functions: publish_campaign for service_role only, the participant
  -- guard for nobody but its owner (absent ACLs counted as the built-in default, which includes PUBLIC).
  select coalesce(pg_catalog.string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end
           || ':' || a.privilege_type || ':' || a.is_grantable, ',' order by 1), '') into v_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))) a
  where p.oid = to_regprocedure('public.publish_campaign(uuid, uuid, uuid)') and a.grantee <> p.proowner;
  if v_grants is distinct from 'service_role:EXECUTE:false' then
    raise exception 'migration_045_refused: publish_campaign is executable by a role other than service_role';
  end if;
  select coalesce(pg_catalog.string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end
           || ':' || a.privilege_type, ',' order by 1), '') into v_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))) a
  where p.oid = to_regprocedure('public.guard_campaign_participant_insert()') and a.grantee <> p.proowner;
  if v_grants <> '' then
    raise exception 'migration_045_refused: guard_campaign_participant_insert is executable by a role other than its owner';
  end if;

  -- 0e. The triggers the protocol relies on: present, enabled, on the accepted functions.
  if (select pg_catalog.count(*) from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.campaign_participants'::regclass and t.tgenabled = 'O' and not t.tgisinternal
        and ((t.tgname = 'guard_campaign_participant_insert' and t.tgtype = 7
              and t.tgfoid = 'public.guard_campaign_participant_insert()'::regprocedure)
          or (t.tgname = 'create_missions_for_new_participant' and t.tgtype = 5
              and t.tgfoid = 'public.create_missions_for_new_participant()'::regprocedure))) <> 2
    or not exists (select 1 from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.campaigns'::regclass and t.tgname = 'guard_campaign_lifecycle' and t.tgenabled = 'O')
    or (select pg_catalog.count(*) from pg_catalog.pg_trigger t
        where t.tgname = 'guard_ai_materialized_content' and t.tgenabled = 'O'
          and t.tgfoid = 'public.guard_ai_materialized_content()'::regprocedure
          and t.tgrelid in ('public.learning_modules'::regclass, 'public.quiz_questions'::regclass,
                            'public.scenarios'::regclass, 'public.flashcards'::regclass)) <> 4
    or (select pg_catalog.count(*) from pg_catalog.pg_trigger t
        where t.tgname = 'guard_campaign_content_evidence' and t.tgenabled = 'O'
          and t.tgfoid = 'public.guard_campaign_content_evidence()'::regprocedure
          and t.tgrelid in ('public.learning_modules'::regclass, 'public.quiz_questions'::regclass,
                            'public.scenarios'::regclass)) <> 3 then
    raise exception 'migration_045_refused: a required trigger is missing, disabled or altered';
  end if;
end;
$$;

-- 1. Publication: lock the campaign's content before validating it (D1, D2).

create or replace function public.publish_campaign(p_actor_id uuid, p_company_id uuid, p_campaign_id uuid)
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

  -- Migration 045 (D1, D2): hold every content row of the campaign before the publication check, so no
  -- edit, deletion or insertion can change what is published after it was validated. Fixed order:
  -- modules first (deleting a module cascades into the other three tables), then quiz questions,
  -- scenarios and flashcards; ascending id within each table (ORDER BY is applied before locking).
  perform 1 from public.learning_modules m where m.campaign_id = p_campaign_id order by m.id for no key update;
  perform 1 from public.quiz_questions q where q.campaign_id = p_campaign_id order by q.id for share;
  perform 1 from public.scenarios s where s.campaign_id = p_campaign_id order by s.id for share;
  perform 1 from public.flashcards f where f.campaign_id = p_campaign_id order by f.id for share;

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

-- 2. Assignment: lock the employee's profile before deciding eligibility (D3).

create or replace function public.guard_campaign_participant_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_status text;
  v_company uuid;
  v_role text;
  v_employee_company uuid;
  v_deactivated_at timestamptz;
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
  -- Migration 045 (D3): FOR SHARE on the employee's profile conflicts with a deactivation in progress
  -- (FOR UPDATE, then the update of the deactivation fields), so this waits for it and decides on the
  -- latest row; and a deactivation waits until this assignment and its missions are committed.
  select p.role, p.company_id, p.deactivated_at into v_role, v_employee_company, v_deactivated_at
  from public.profiles p where p.id = new.employee_id
  for share;
  if not found or v_role is distinct from 'employee' or v_employee_company is distinct from v_company
    or v_deactivated_at is not null then
    raise exception 'participant_ineligible';
  end if;
  return new;
end;
$fn$;

-- 3. ACLs re-asserted exactly as migration 043 set them.

revoke all on function public.publish_campaign(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.publish_campaign(uuid, uuid, uuid) to service_role;
revoke all on function public.guard_campaign_participant_insert() from public, anon, authenticated, service_role;

-- 4. Confirm the result.

do $$
declare
  v_fn record;
  v_grants text;
begin
  for v_fn in
    select f.sig, f.md5, p.oid, p.prosrc, p.proowner, p.prosecdef, p.proconfig from (values
      ('public.publish_campaign(uuid, uuid, uuid)', '505b547a87e66a34626d792db18ea50c'),
      ('public.guard_campaign_participant_insert()', 'ac71d19f02bd9713738bef06b3485615'),
      ('public.campaign_publication_issues(uuid)', '90a01e52aaa055cb6b07828805491d09'),
      ('public.create_campaign_participant_missions(uuid, uuid)', '1748db276fefb28891de19286be2a900'),
      ('public.create_missions_for_new_participant()', '15be49b1bc47f8442d41ef0942d9b1a6'),
      ('public.guard_ai_materialized_content()', 'bcbaf3b4a574411ae9adf5affba16a05'),
      ('public.guard_campaign_content_evidence()', '06c41faab4e6239c8fecd921bd4728b1')) as f(sig, md5)
    left join pg_catalog.pg_proc p on p.oid = to_regprocedure(f.sig)
  loop
    if v_fn.oid is null or md5(replace(v_fn.prosrc, chr(13), '')) is distinct from v_fn.md5
      or v_fn.proowner <> 'postgres'::regrole or not v_fn.prosecdef or v_fn.proconfig is distinct from array['search_path=""'] then
      raise exception 'migration_045_failed: % is not the expected implementation', v_fn.sig;
    end if;
  end loop;

  select coalesce(pg_catalog.string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end
           || ':' || a.privilege_type || ':' || a.is_grantable, ',' order by 1), '') into v_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))) a
  where p.oid = to_regprocedure('public.publish_campaign(uuid, uuid, uuid)') and a.grantee <> p.proowner;
  if v_grants is distinct from 'service_role:EXECUTE:false' then
    raise exception 'migration_045_failed: publish_campaign is executable by a role other than service_role';
  end if;
  if exists (select 1 from pg_catalog.pg_proc p, pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))) a
      where p.oid = to_regprocedure('public.guard_campaign_participant_insert()') and a.grantee <> p.proowner) then
    raise exception 'migration_045_failed: guard_campaign_participant_insert is executable by a role other than its owner';
  end if;

  if (select pg_catalog.count(*) from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.campaign_participants'::regclass and t.tgenabled = 'O' and not t.tgisinternal
        and ((t.tgname = 'guard_campaign_participant_insert' and t.tgtype = 7
              and t.tgfoid = 'public.guard_campaign_participant_insert()'::regprocedure)
          or (t.tgname = 'create_missions_for_new_participant' and t.tgtype = 5
              and t.tgfoid = 'public.create_missions_for_new_participant()'::regprocedure))) <> 2 then
    raise exception 'migration_045_failed: the campaign_participants triggers are missing, disabled or altered';
  end if;
end;
$$;
