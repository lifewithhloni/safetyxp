-- Migration 046: Employee training completion and activity XP (Phase 10, Stage R10.3-2D.6C, T5).
--
-- Before this migration nothing wrote training evidence (docs/operations/training-evidence-write-paths.md:
-- "None yet" for employee_xp, mission_progress, daily_missions, quiz_answers, scenario_answers). After it,
-- three service-role-only SECURITY DEFINER functions are the only completion paths:
--
--   public.complete_lesson_mission(p_employee_id, p_mission_id, p_request_id)
--   public.submit_quiz_attempt(p_employee_id, p_mission_id, p_request_id, p_answers)
--   public.submit_scenario_responses(p_employee_id, p_mission_id, p_request_id, p_responses)
--
-- Owner decisions (R10.3-2D.6B, final):
--   * XP is fixed by activity type (lesson 10, quiz 30, scenario 20), awarded once, on the mission's first
--     transition to completed; never from client input, AI content or a parameter.
--   * Quiz: a passing attempt (score >= the campaign's frozen minimum_quiz_score, migration 044) completes
--     the mission; a failed attempt leaves it incomplete and retryable; after a pass, attempts are refused.
--     Failed-attempt results carry no correctness per question, no correct answers and no explanations.
--   * Scenario: a valid submission completes the mission whatever its correctness, which is recorded.
--   * Activity order is a suggestion; no sequence is enforced.
--   * XP is recorded in daily_missions.xp_reward and employee_xp.total_xp, with one audit_logs row per
--     accepted submission. No new table. current_level, levels, streaks, badges, multipliers and
--     certificates are untouched (completion issues no certificate).
--
-- The p_employee_id argument is asserted by the server, which must derive it from the verified session;
-- auth.uid() is NULL here. The functions authorise it against current data (owner of the mission, active
-- employee of the campaign's company, participant of a published campaign) but cannot authenticate it.
--
-- Lock order (every function, through public.training_lock_mission_context):
--   0. read the mission's campaign (no lock)
--   1. campaigns FOR SHARE                (serialises with publish/archive FOR UPDATE)
--   2. profiles FOR SHARE                 (serialises with deactivation FOR UPDATE)
--   3. campaign_participants FOR NO KEY UPDATE (serialises every submission of one participant)
--   4. daily_missions FOR NO KEY UPDATE   (re-verified under the lock)
--   5. request-id idempotency check
--   6. answers and mission_progress; 7. mission completion; 8. employee_xp last;
--   9. participant recompute and the audit row.
-- This is the same order as publish_campaign (campaign, then profiles) and the 045 assignment guard.
--
-- Idempotency: one audit row (entity_type 'training_submission') per request ID, enforced by a unique
-- partial index of the 018/022/038 form. A repeated request returns its stored result only for the same
-- employee, mission, action and payload hash; any other reuse raises request_id_conflict.
--
-- Nothing else changes: no existing table, column, constraint, policy, table grant, trigger or function,
-- and no existing row. Rollback: supabase/rollbacks/046_training_completion_and_activity_xp.rollback.sql.

-- 0. Preconditions.

do $$
declare
  v_def text;
begin
  -- 0a. The migration chain: 045 installed exactly as accepted, and 043's mission model (one mission per
  -- required activity, types lesson/quiz/scenario, xp_reward 0, idx_daily_missions_activity).
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.publish_campaign(uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '505b547a87e66a34626d792db18ea50c' and p.prosecdef)
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_campaign_participant_insert()')
        and md5(replace(p.prosrc, chr(13), '')) = 'ac71d19f02bd9713738bef06b3485615' and p.prosecdef)
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.create_campaign_participant_missions(uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '1748db276fefb28891de19286be2a900' and p.prosecdef)
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.archive_campaign(uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = 'c74dbe97aaa490dfe4756ea767af887c' and p.prosecdef)
    or to_regprocedure('public.guard_campaign_assessment_freeze()') is null
    or not exists (select 1 from pg_catalog.pg_index i
      where i.indexrelid = to_regclass('public.idx_daily_missions_activity') and i.indisunique) then
    raise exception 'migration_046_refused: migrations 043-045 are missing or are not the accepted implementation';
  end if;

  -- 0b. The status sets this migration relies on (001).
  select pg_catalog.pg_get_constraintdef(c.oid) into v_def from pg_catalog.pg_constraint c
  where c.conrelid = 'public.campaigns'::regclass and c.conname = 'campaigns_status_check';
  if v_def is null or v_def not like '%''published''%' or v_def not like '%''archived''%' then
    raise exception 'migration_046_refused: campaigns_status_check does not include published and archived';
  end if;
  select pg_catalog.pg_get_constraintdef(c.oid) into v_def from pg_catalog.pg_constraint c
  where c.conrelid = 'public.daily_missions'::regclass and c.conname = 'daily_missions_status_check';
  if v_def is null or v_def not like '%''in_progress''%' or v_def not like '%''completed''%' then
    raise exception 'migration_046_refused: daily_missions_status_check does not include in_progress and completed';
  end if;
  select pg_catalog.pg_get_constraintdef(c.oid) into v_def from pg_catalog.pg_constraint c
  where c.conrelid = 'public.mission_progress'::regclass and c.conname = 'mission_progress_status_check';
  if v_def is null or v_def not like '%''in_progress''%' or v_def not like '%''completed''%' then
    raise exception 'migration_046_refused: mission_progress_status_check does not include in_progress and completed';
  end if;
  select pg_catalog.pg_get_constraintdef(c.oid) into v_def from pg_catalog.pg_constraint c
  where c.conrelid = 'public.campaign_participants'::regclass and c.conname = 'campaign_participants_status_check';
  if v_def is null or v_def not like '%''assigned''%' or v_def not like '%''active''%' or v_def not like '%''completed''%' then
    raise exception 'migration_046_refused: campaign_participants_status_check does not include assigned, active and completed';
  end if;

  -- 0c. The unique keys the writes rely on (001, 007).
  if not exists (select 1 from pg_catalog.pg_constraint c where c.conrelid = 'public.mission_progress'::regclass
        and c.contype = 'u' and pg_catalog.pg_get_constraintdef(c.oid) = 'UNIQUE (mission_id, employee_id)')
    or not exists (select 1 from pg_catalog.pg_constraint c where c.conrelid = 'public.employee_xp'::regclass
        and c.contype = 'u' and pg_catalog.pg_get_constraintdef(c.oid) = 'UNIQUE (employee_id)')
    or not exists (select 1 from pg_catalog.pg_constraint c where c.conrelid = 'public.quiz_answers'::regclass
        and c.contype = 'u' and pg_catalog.pg_get_constraintdef(c.oid) = 'UNIQUE (employee_id, quiz_question_id, attempt)')
    or not exists (select 1 from pg_catalog.pg_constraint c where c.conrelid = 'public.scenario_answers'::regclass
        and c.contype = 'u' and pg_catalog.pg_get_constraintdef(c.oid) = 'UNIQUE (employee_id, scenario_id, attempt)')
    or not exists (select 1 from pg_catalog.pg_constraint c where c.conrelid = 'public.campaign_participants'::regclass
        and c.contype = 'u' and pg_catalog.pg_get_constraintdef(c.oid) = 'UNIQUE (campaign_id, employee_id)') then
    raise exception 'migration_046_refused: a unique key of the training evidence tables is missing or changed';
  end if;

  -- 0d. Migration 024's evidence boundary: no client writes to the evidence tables.
  if has_table_privilege('authenticated', 'public.daily_missions', 'INSERT')
    or has_table_privilege('authenticated', 'public.daily_missions', 'UPDATE')
    or has_table_privilege('authenticated', 'public.mission_progress', 'INSERT')
    or has_table_privilege('authenticated', 'public.mission_progress', 'UPDATE')
    or has_table_privilege('authenticated', 'public.employee_xp', 'INSERT')
    or has_table_privilege('authenticated', 'public.employee_xp', 'UPDATE')
    or has_table_privilege('authenticated', 'public.quiz_answers', 'INSERT')
    or has_table_privilege('authenticated', 'public.scenario_answers', 'INSERT')
    or has_table_privilege('authenticated', 'public.campaign_participants', 'UPDATE') then
    raise exception 'migration_046_refused: the migration 024 evidence write boundary is not installed';
  end if;

  -- 0e. The request-id index can be built without changing data (as 018 checks).
  if exists (select 1 from public.audit_logs a
      where a.entity_type = 'training_submission' and (a.metadata ->> 'requestId') is not null
      group by (a.metadata ->> 'requestId') having pg_catalog.count(*) > 1) then
    raise exception 'migration_046_refused: duplicate training_submission requestId values exist in audit_logs';
  end if;

  -- 0f. Nothing from this migration exists yet.
  if to_regprocedure('public.complete_lesson_mission(uuid, uuid, uuid)') is not null
    or to_regprocedure('public.submit_quiz_attempt(uuid, uuid, uuid, jsonb)') is not null
    or to_regprocedure('public.submit_scenario_responses(uuid, uuid, uuid, jsonb)') is not null
    or to_regprocedure('public.training_lock_mission_context(uuid, uuid, text)') is not null
    or to_regprocedure('public.training_recompute_participant(uuid, uuid)') is not null
    or to_regprocedure('public.training_activity_xp(text)') is not null
    or to_regclass('public.idx_audit_logs_training_submission_request_id') is not null then
    raise exception 'migration_046_refused: an object of migration 046 already exists';
  end if;
end;
$$;

-- 1. One audit event per training-submission request ID. The participant lock serialises retries of
-- one participant; this index rejects a request ID reused concurrently by anyone else.

create unique index idx_audit_logs_training_submission_request_id
  on public.audit_logs ((metadata ->> 'requestId'))
  where entity_type = 'training_submission' and (metadata ->> 'requestId') is not null;

-- 2. The fixed XP of an activity (owner decision; internal).

create function public.training_activity_xp(p_type text)
returns integer
language plpgsql
immutable
security definer
set search_path = ''
as $fn$
begin
  case p_type
    when 'lesson' then return 10;
    when 'quiz' then return 30;
    when 'scenario' then return 20;
    else raise exception 'unsupported_activity_type';
  end case;
end;
$fn$;

-- 3. Locks and authorises one submission's context, in the fixed order (internal). Every refusal is a
-- fixed code; a mission that is missing, another employee's, another company's or without a participant
-- row is indistinguishable (mission_not_found).

create function public.training_lock_mission_context(
  p_employee_id uuid,
  p_mission_id uuid,
  p_expected_type text,
  out o_company_id uuid,
  out o_campaign_id uuid,
  out o_module_id uuid,
  out o_mission_status text,
  out o_minimum_quiz_score numeric
)
returns record
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_mission_employee uuid;
  v_campaign_status text;
  v_profile_company uuid;
  v_profile_role text;
  v_deactivated_at timestamptz;
  v_mission record;
begin
  if p_employee_id is null or p_mission_id is null then
    raise exception 'invalid_request';
  end if;

  -- 0. The mission's identity (no lock yet).
  select m.campaign_id, m.employee_id into o_campaign_id, v_mission_employee
  from public.daily_missions m where m.id = p_mission_id;
  if not found or v_mission_employee is distinct from p_employee_id then
    raise exception 'mission_not_found';
  end if;

  -- 1. Campaign FOR SHARE.
  select c.company_id, c.status, c.minimum_quiz_score into o_company_id, v_campaign_status, o_minimum_quiz_score
  from public.campaigns c where c.id = o_campaign_id
  for share;
  if not found then
    raise exception 'mission_not_found';
  end if;

  -- 2. Employee profile FOR SHARE.
  select p.company_id, p.role, p.deactivated_at into v_profile_company, v_profile_role, v_deactivated_at
  from public.profiles p where p.id = p_employee_id
  for share;
  if not found or v_profile_company is distinct from o_company_id or v_profile_role is distinct from 'employee' then
    raise exception 'mission_not_found';
  end if;

  -- 3. Participant FOR NO KEY UPDATE: every submission of this participant runs one after the other.
  perform 1 from public.campaign_participants cp
  where cp.campaign_id = o_campaign_id and cp.employee_id = p_employee_id
  for no key update;
  if not found then
    raise exception 'mission_not_found';
  end if;

  if v_deactivated_at is not null then
    raise exception 'employee_deactivated';
  end if;
  if v_campaign_status = 'archived' then
    raise exception 'campaign_archived';
  end if;
  if v_campaign_status is distinct from 'published' then
    raise exception 'campaign_not_open';
  end if;

  -- 4. Mission FOR NO KEY UPDATE, re-verified under the lock.
  select m.campaign_id, m.employee_id, m.type, m.status, m.module_id into v_mission
  from public.daily_missions m where m.id = p_mission_id
  for no key update;
  if not found or v_mission.employee_id is distinct from p_employee_id or v_mission.campaign_id is distinct from o_campaign_id then
    raise exception 'mission_not_found';
  end if;
  if v_mission.type is distinct from p_expected_type then
    raise exception 'wrong_activity_type';
  end if;

  o_module_id := v_mission.module_id;
  o_mission_status := v_mission.status;
end;
$fn$;

-- 4. Recomputes one participant from the campaign's required missions (internal; caller holds the
-- participant lock). Required missions are the participant's missions of the campaign: migration 043
-- creates one per required activity. A completed participant is never changed again, so completed_at is
-- set exactly once.

create function public.training_recompute_participant(p_campaign_id uuid, p_employee_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_total integer;
  v_done integer;
  v_status text;
  v_percentage numeric;
  v_completed_at timestamptz;
begin
  select cp.status, cp.completion_percentage, cp.completed_at into v_status, v_percentage, v_completed_at
  from public.campaign_participants cp
  where cp.campaign_id = p_campaign_id and cp.employee_id = p_employee_id;
  if not found then
    raise exception 'mission_not_found';
  end if;

  if v_status is distinct from 'completed' then
    select pg_catalog.count(*)::integer, (pg_catalog.count(*) filter (where m.status = 'completed'))::integer
    into v_total, v_done
    from public.daily_missions m
    where m.campaign_id = p_campaign_id and m.employee_id = p_employee_id;

    v_percentage := case when v_total = 0 then 0 else pg_catalog.round(100.0 * v_done / v_total, 2) end;
    if v_total > 0 and v_done = v_total then
      v_status := 'completed';
      v_completed_at := pg_catalog.now();
    elsif v_status = 'assigned' then
      v_status := 'active';
    end if;

    update public.campaign_participants cp
    set status = v_status, completion_percentage = v_percentage, completed_at = v_completed_at
    where cp.campaign_id = p_campaign_id and cp.employee_id = p_employee_id;
  end if;

  return pg_catalog.jsonb_build_object('participantStatus', v_status, 'completionPercentage', v_percentage,
    'participantCompletedAt', v_completed_at);
end;
$fn$;

-- 5. Lesson completion.

create function public.complete_lesson_mission(p_employee_id uuid, p_mission_id uuid, p_request_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  c_action constant text := 'Lesson Mission Completed';
  v_ctx record;
  v_existing record;
  v_xp integer;
  v_now timestamptz := pg_catalog.now();
  v_participant jsonb;
  v_result jsonb;
  v_constraint text;
begin
  if p_employee_id is null or p_mission_id is null or p_request_id is null then
    raise exception 'invalid_request';
  end if;

  -- 0-4.
  select * into v_ctx from public.training_lock_mission_context(p_employee_id, p_mission_id, 'lesson');

  -- 5. A repeated request returns its original result only for the same employee, mission and action.
  select a.user_id, a.entity_id, a.action, a.metadata into v_existing
  from public.audit_logs a
  where a.entity_type = 'training_submission'
    and (a.metadata ->> 'requestId') is not null
    and (a.metadata ->> 'requestId') = p_request_id::text
  limit 1;
  if found then
    if v_existing.user_id = p_employee_id and v_existing.entity_id = p_mission_id and v_existing.action = c_action then
      return (v_existing.metadata -> 'result') || pg_catalog.jsonb_build_object('replayed', true);
    end if;
    raise exception 'request_id_conflict';
  end if;

  -- Already completed by another request: nothing is written and no XP is awarded.
  if v_ctx.o_mission_status = 'completed' then
    return pg_catalog.jsonb_build_object('missionId', p_mission_id, 'missionType', 'lesson', 'requestId', p_request_id,
      'missionStatus', 'completed', 'alreadyCompleted', true, 'xpAwarded', 0, 'replayed', false);
  end if;

  -- The lesson must belong to the mission's campaign and be deliverable (043's publication rules).
  if v_ctx.o_module_id is null or not exists (select 1 from public.learning_modules lm
      where lm.id = v_ctx.o_module_id and lm.campaign_id = v_ctx.o_campaign_id and lm.status = 'published'
        and pg_catalog.btrim(coalesce(lm.title, '')) <> '' and pg_catalog.btrim(coalesce(lm.content, '')) <> '') then
    raise exception 'lesson_content_unavailable';
  end if;

  v_xp := public.training_activity_xp('lesson');

  -- 6. Progress.
  insert into public.mission_progress (mission_id, employee_id, started_at, completed_at, status, score)
  values (p_mission_id, p_employee_id, v_now, v_now, 'completed', null)
  on conflict (mission_id, employee_id) do update
  set started_at = coalesce(public.mission_progress.started_at, excluded.started_at),
      completed_at = excluded.completed_at, status = 'completed';

  -- 7. Mission completion (first transition only).
  update public.daily_missions m set status = 'completed', completed_at = v_now, xp_reward = v_xp
  where m.id = p_mission_id and m.status <> 'completed';
  if not found then
    raise exception 'transition_failed';
  end if;

  -- 8. XP last.
  insert into public.employee_xp (employee_id, total_xp, updated_at)
  values (p_employee_id, v_xp, v_now)
  on conflict (employee_id) do update
  set total_xp = public.employee_xp.total_xp + excluded.total_xp, updated_at = excluded.updated_at;

  -- 9. Participant and audit.
  v_participant := public.training_recompute_participant(v_ctx.o_campaign_id, p_employee_id);
  v_result := pg_catalog.jsonb_build_object('missionId', p_mission_id, 'missionType', 'lesson', 'requestId', p_request_id,
    'missionStatus', 'completed', 'alreadyCompleted', false, 'xpAwarded', v_xp, 'replayed', false) || v_participant;

  begin
    insert into public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
    values (v_ctx.o_company_id, p_employee_id, c_action, 'training_submission', p_mission_id,
      pg_catalog.jsonb_build_object('requestId', p_request_id::text, 'campaignId', v_ctx.o_campaign_id,
        'missionType', 'lesson', 'payloadSha256', null, 'result', v_result));
  exception
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'idx_audit_logs_training_submission_request_id' then
        raise exception 'request_id_conflict';
      end if;
      raise;
  end;

  return v_result;
end;
$fn$;

-- 6. Quiz attempt. p_answers: a JSON array of {"questionId": uuid, "selectedOptionIndex": integer >= 0},
-- exactly one per active quiz question of the campaign. Graded here against correct_answer; the score is
-- the percentage of correct answers; the attempt passes when 100 * correct >= minimum_quiz_score * total
-- (exact, no rounding).

create function public.submit_quiz_attempt(p_employee_id uuid, p_mission_id uuid, p_request_id uuid, p_answers jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  c_action constant text := 'Quiz Attempt Submitted';
  c_uuid constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_ctx record;
  v_existing record;
  v_hash text;
  v_total integer;
  v_correct integer;
  v_attempt integer;
  v_score numeric;
  v_passed boolean;
  v_xp integer := 0;
  v_now timestamptz := pg_catalog.now();
  v_feedback jsonb;
  v_participant jsonb;
  v_result jsonb;
  v_constraint text;
begin
  if p_employee_id is null or p_mission_id is null or p_request_id is null then
    raise exception 'invalid_request';
  end if;

  -- 0-4.
  select * into v_ctx from public.training_lock_mission_context(p_employee_id, p_mission_id, 'quiz');

  -- 5. Idempotency: same employee, mission, action and payload, or a conflict.
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(coalesce(p_answers::text, 'null'), 'UTF8')), 'hex');
  select a.user_id, a.entity_id, a.action, a.metadata into v_existing
  from public.audit_logs a
  where a.entity_type = 'training_submission'
    and (a.metadata ->> 'requestId') is not null
    and (a.metadata ->> 'requestId') = p_request_id::text
  limit 1;
  if found then
    if v_existing.user_id = p_employee_id and v_existing.entity_id = p_mission_id and v_existing.action = c_action
      and (v_existing.metadata ->> 'payloadSha256') = v_hash then
      return (v_existing.metadata -> 'result') || pg_catalog.jsonb_build_object('replayed', true);
    end if;
    raise exception 'request_id_conflict';
  end if;

  if v_ctx.o_mission_status = 'completed' then
    raise exception 'mission_already_completed';
  end if;

  -- Structure: an array of objects with exactly the two keys, a UUID and a small non-negative integer.
  if p_answers is null or pg_catalog.jsonb_typeof(p_answers) is distinct from 'array' then
    raise exception 'invalid_submission' using detail = 'not_an_array';
  end if;
  if exists (select 1 from pg_catalog.jsonb_array_elements(p_answers) e(v)
      where case when pg_catalog.jsonb_typeof(e.v) is distinct from 'object' then true
                 else (select pg_catalog.array_agg(k.k order by k.k) from pg_catalog.jsonb_object_keys(e.v) k(k))
                        is distinct from array['questionId', 'selectedOptionIndex']
                   or pg_catalog.jsonb_typeof(e.v -> 'questionId') is distinct from 'string'
                   or (e.v ->> 'questionId') !~ c_uuid
                   or pg_catalog.jsonb_typeof(e.v -> 'selectedOptionIndex') is distinct from 'number'
                   or (e.v ->> 'selectedOptionIndex') !~ '^[0-9]{1,4}$' end) then
    raise exception 'invalid_submission' using detail = 'invalid_item';
  end if;
  if (select pg_catalog.count(distinct (e.v ->> 'questionId')::uuid) from pg_catalog.jsonb_array_elements(p_answers) e(v))
      <> pg_catalog.jsonb_array_length(p_answers) then
    raise exception 'invalid_submission' using detail = 'duplicate_item';
  end if;

  -- The exact active question set of the campaign.
  select pg_catalog.count(*)::integer into v_total
  from public.quiz_questions q where q.campaign_id = v_ctx.o_campaign_id and q.status = 'active';
  if v_total = 0 then
    raise exception 'quiz_content_unavailable';
  end if;
  if pg_catalog.jsonb_array_length(p_answers) <> v_total
    or exists (select 1 from pg_catalog.jsonb_array_elements(p_answers) e(v)
      where not exists (select 1 from public.quiz_questions q
        where q.id = (e.v ->> 'questionId')::uuid and q.campaign_id = v_ctx.o_campaign_id and q.status = 'active')) then
    raise exception 'invalid_submission' using detail = 'item_set_mismatch';
  end if;
  if exists (select 1 from pg_catalog.jsonb_array_elements(p_answers) e(v)
      join public.quiz_questions q on q.id = (e.v ->> 'questionId')::uuid
      where pg_catalog.jsonb_typeof(q.options) is distinct from 'array'
        or (e.v ->> 'selectedOptionIndex')::integer >= pg_catalog.jsonb_array_length(q.options)
        or pg_catalog.jsonb_typeof(q.options -> (e.v ->> 'selectedOptionIndex')::integer) is distinct from 'string') then
    raise exception 'invalid_submission' using detail = 'option_out_of_range';
  end if;

  select coalesce(pg_catalog.max(a.attempt), 0) + 1 into v_attempt
  from public.quiz_answers a where a.employee_id = p_employee_id and a.campaign_id = v_ctx.o_campaign_id;

  -- 6. Answers, graded against the database.
  with ins as (
    insert into public.quiz_answers (company_id, employee_id, campaign_id, mission_id, quiz_question_id,
                                     selected_answer, is_correct, score, attempt, completed_at)
    select v_ctx.o_company_id, p_employee_id, v_ctx.o_campaign_id, p_mission_id, q.id,
           q.options ->> (e.v ->> 'selectedOptionIndex')::integer,
           (q.options ->> (e.v ->> 'selectedOptionIndex')::integer) = q.correct_answer,
           case when (q.options ->> (e.v ->> 'selectedOptionIndex')::integer) = q.correct_answer then 100 else 0 end,
           v_attempt, v_now
    from pg_catalog.jsonb_array_elements(p_answers) e(v)
    join public.quiz_questions q on q.id = (e.v ->> 'questionId')::uuid
    returning is_correct
  )
  select (pg_catalog.count(*) filter (where ins.is_correct))::integer into v_correct from ins;

  v_score := pg_catalog.round(100.0 * v_correct / v_total, 2);
  v_passed := 100 * v_correct >= v_ctx.o_minimum_quiz_score * v_total;

  insert into public.mission_progress (mission_id, employee_id, started_at, completed_at, status, score)
  values (p_mission_id, p_employee_id, v_now, case when v_passed then v_now end,
          case when v_passed then 'completed' else 'in_progress' end, v_score)
  on conflict (mission_id, employee_id) do update
  set started_at = coalesce(public.mission_progress.started_at, excluded.started_at),
      completed_at = excluded.completed_at, status = excluded.status, score = excluded.score;

  -- 7-8. Completion and XP only on a pass.
  if v_passed then
    v_xp := public.training_activity_xp('quiz');
    update public.daily_missions m set status = 'completed', completed_at = v_now, xp_reward = v_xp
    where m.id = p_mission_id and m.status <> 'completed';
    if not found then
      raise exception 'transition_failed';
    end if;
    insert into public.employee_xp (employee_id, total_xp, updated_at)
    values (p_employee_id, v_xp, v_now)
    on conflict (employee_id) do update
    set total_xp = public.employee_xp.total_xp + excluded.total_xp, updated_at = excluded.updated_at;
  else
    update public.daily_missions m set status = 'in_progress'
    where m.id = p_mission_id and m.status = 'scheduled';
  end if;

  -- 9. Participant and audit. A failed attempt reveals only its score: no per-question correctness, no
  -- correct answers, no explanations.
  v_participant := public.training_recompute_participant(v_ctx.o_campaign_id, p_employee_id);
  v_result := pg_catalog.jsonb_build_object('missionId', p_mission_id, 'missionType', 'quiz', 'requestId', p_request_id,
    'attempt', v_attempt, 'score', v_score, 'minimumScore', v_ctx.o_minimum_quiz_score, 'passed', v_passed,
    'correctCount', v_correct, 'questionCount', v_total,
    'missionStatus', case when v_passed then 'completed' else 'in_progress' end,
    'xpAwarded', v_xp, 'replayed', false) || v_participant;
  if v_passed then
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
             'questionId', q.id,
             'selectedOptionIndex', (e.v ->> 'selectedOptionIndex')::integer,
             'isCorrect', (q.options ->> (e.v ->> 'selectedOptionIndex')::integer) = q.correct_answer,
             'correctAnswer', q.correct_answer,
             'correctOptionIndex', (select o.i - 1 from pg_catalog.jsonb_array_elements_text(q.options) with ordinality o(t, i)
                                    where o.t = q.correct_answer order by o.i limit 1),
             'explanation', q.explanation) order by e.n)
    into v_feedback
    from pg_catalog.jsonb_array_elements(p_answers) with ordinality e(v, n)
    join public.quiz_questions q on q.id = (e.v ->> 'questionId')::uuid;
    v_result := v_result || pg_catalog.jsonb_build_object('feedback', v_feedback);
  end if;

  begin
    insert into public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
    values (v_ctx.o_company_id, p_employee_id, c_action, 'training_submission', p_mission_id,
      pg_catalog.jsonb_build_object('requestId', p_request_id::text, 'campaignId', v_ctx.o_campaign_id,
        'missionType', 'quiz', 'payloadSha256', v_hash, 'result', v_result));
  exception
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'idx_audit_logs_training_submission_request_id' then
        raise exception 'request_id_conflict';
      end if;
      raise;
  end;

  return v_result;
end;
$fn$;

-- 7. Scenario responses. p_responses: a JSON array of {"scenarioId": uuid, "selectedOptionIndex": integer
-- >= 0}, exactly one per active scenario of the campaign. Correctness (against correct_response) is
-- recorded and returned; a valid submission completes the mission whatever it is. No pass threshold.

create function public.submit_scenario_responses(p_employee_id uuid, p_mission_id uuid, p_request_id uuid, p_responses jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  c_action constant text := 'Scenario Responses Submitted';
  c_uuid constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_ctx record;
  v_existing record;
  v_hash text;
  v_total integer;
  v_correct integer;
  v_attempt integer;
  v_xp integer;
  v_now timestamptz := pg_catalog.now();
  v_feedback jsonb;
  v_participant jsonb;
  v_result jsonb;
  v_constraint text;
begin
  if p_employee_id is null or p_mission_id is null or p_request_id is null then
    raise exception 'invalid_request';
  end if;

  -- 0-4.
  select * into v_ctx from public.training_lock_mission_context(p_employee_id, p_mission_id, 'scenario');

  -- 5. Idempotency.
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(coalesce(p_responses::text, 'null'), 'UTF8')), 'hex');
  select a.user_id, a.entity_id, a.action, a.metadata into v_existing
  from public.audit_logs a
  where a.entity_type = 'training_submission'
    and (a.metadata ->> 'requestId') is not null
    and (a.metadata ->> 'requestId') = p_request_id::text
  limit 1;
  if found then
    if v_existing.user_id = p_employee_id and v_existing.entity_id = p_mission_id and v_existing.action = c_action
      and (v_existing.metadata ->> 'payloadSha256') = v_hash then
      return (v_existing.metadata -> 'result') || pg_catalog.jsonb_build_object('replayed', true);
    end if;
    raise exception 'request_id_conflict';
  end if;

  if v_ctx.o_mission_status = 'completed' then
    raise exception 'mission_already_completed';
  end if;

  if p_responses is null or pg_catalog.jsonb_typeof(p_responses) is distinct from 'array' then
    raise exception 'invalid_submission' using detail = 'not_an_array';
  end if;
  if exists (select 1 from pg_catalog.jsonb_array_elements(p_responses) e(v)
      where case when pg_catalog.jsonb_typeof(e.v) is distinct from 'object' then true
                 else (select pg_catalog.array_agg(k.k order by k.k) from pg_catalog.jsonb_object_keys(e.v) k(k))
                        is distinct from array['scenarioId', 'selectedOptionIndex']
                   or pg_catalog.jsonb_typeof(e.v -> 'scenarioId') is distinct from 'string'
                   or (e.v ->> 'scenarioId') !~ c_uuid
                   or pg_catalog.jsonb_typeof(e.v -> 'selectedOptionIndex') is distinct from 'number'
                   or (e.v ->> 'selectedOptionIndex') !~ '^[0-9]{1,4}$' end) then
    raise exception 'invalid_submission' using detail = 'invalid_item';
  end if;
  if (select pg_catalog.count(distinct (e.v ->> 'scenarioId')::uuid) from pg_catalog.jsonb_array_elements(p_responses) e(v))
      <> pg_catalog.jsonb_array_length(p_responses) then
    raise exception 'invalid_submission' using detail = 'duplicate_item';
  end if;

  select pg_catalog.count(*)::integer into v_total
  from public.scenarios s where s.campaign_id = v_ctx.o_campaign_id and s.status = 'active';
  if v_total = 0 then
    raise exception 'scenario_content_unavailable';
  end if;
  if pg_catalog.jsonb_array_length(p_responses) <> v_total
    or exists (select 1 from pg_catalog.jsonb_array_elements(p_responses) e(v)
      where not exists (select 1 from public.scenarios s
        where s.id = (e.v ->> 'scenarioId')::uuid and s.campaign_id = v_ctx.o_campaign_id and s.status = 'active')) then
    raise exception 'invalid_submission' using detail = 'item_set_mismatch';
  end if;
  if exists (select 1 from pg_catalog.jsonb_array_elements(p_responses) e(v)
      join public.scenarios s on s.id = (e.v ->> 'scenarioId')::uuid
      where pg_catalog.jsonb_typeof(s.options) is distinct from 'array'
        or (e.v ->> 'selectedOptionIndex')::integer >= pg_catalog.jsonb_array_length(s.options)
        or pg_catalog.jsonb_typeof(s.options -> (e.v ->> 'selectedOptionIndex')::integer) is distinct from 'string') then
    raise exception 'invalid_submission' using detail = 'option_out_of_range';
  end if;

  select coalesce(pg_catalog.max(a.attempt), 0) + 1 into v_attempt
  from public.scenario_answers a where a.employee_id = p_employee_id and a.campaign_id = v_ctx.o_campaign_id;

  -- 6. Responses and progress.
  with ins as (
    insert into public.scenario_answers (company_id, employee_id, campaign_id, mission_id, scenario_id,
                                         selected_response, is_correct, score, attempt, completed_at)
    select v_ctx.o_company_id, p_employee_id, v_ctx.o_campaign_id, p_mission_id, s.id,
           s.options ->> (e.v ->> 'selectedOptionIndex')::integer,
           (s.options ->> (e.v ->> 'selectedOptionIndex')::integer) = s.correct_response,
           case when (s.options ->> (e.v ->> 'selectedOptionIndex')::integer) = s.correct_response then 100 else 0 end,
           v_attempt, v_now
    from pg_catalog.jsonb_array_elements(p_responses) e(v)
    join public.scenarios s on s.id = (e.v ->> 'scenarioId')::uuid
    returning is_correct
  )
  select (pg_catalog.count(*) filter (where ins.is_correct))::integer into v_correct from ins;

  insert into public.mission_progress (mission_id, employee_id, started_at, completed_at, status, score)
  values (p_mission_id, p_employee_id, v_now, v_now, 'completed', pg_catalog.round(100.0 * v_correct / v_total, 2))
  on conflict (mission_id, employee_id) do update
  set started_at = coalesce(public.mission_progress.started_at, excluded.started_at),
      completed_at = excluded.completed_at, status = 'completed', score = excluded.score;

  -- 7. Completion, whatever the correctness.
  v_xp := public.training_activity_xp('scenario');
  update public.daily_missions m set status = 'completed', completed_at = v_now, xp_reward = v_xp
  where m.id = p_mission_id and m.status <> 'completed';
  if not found then
    raise exception 'transition_failed';
  end if;

  -- 8. XP last.
  insert into public.employee_xp (employee_id, total_xp, updated_at)
  values (p_employee_id, v_xp, v_now)
  on conflict (employee_id) do update
  set total_xp = public.employee_xp.total_xp + excluded.total_xp, updated_at = excluded.updated_at;

  -- 9. Participant and audit.
  v_participant := public.training_recompute_participant(v_ctx.o_campaign_id, p_employee_id);
  select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
           'scenarioId', s.id,
           'selectedOptionIndex', (e.v ->> 'selectedOptionIndex')::integer,
           'isCorrect', (s.options ->> (e.v ->> 'selectedOptionIndex')::integer) = s.correct_response,
           'correctResponse', s.correct_response,
           'correctOptionIndex', (select o.i - 1 from pg_catalog.jsonb_array_elements_text(s.options) with ordinality o(t, i)
                                  where o.t = s.correct_response order by o.i limit 1),
           'explanation', s.explanation) order by e.n)
  into v_feedback
  from pg_catalog.jsonb_array_elements(p_responses) with ordinality e(v, n)
  join public.scenarios s on s.id = (e.v ->> 'scenarioId')::uuid;

  v_result := pg_catalog.jsonb_build_object('missionId', p_mission_id, 'missionType', 'scenario', 'requestId', p_request_id,
    'attempt', v_attempt, 'correctCount', v_correct, 'scenarioCount', v_total, 'missionStatus', 'completed',
    'xpAwarded', v_xp, 'feedback', v_feedback, 'replayed', false) || v_participant;

  begin
    insert into public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
    values (v_ctx.o_company_id, p_employee_id, c_action, 'training_submission', p_mission_id,
      pg_catalog.jsonb_build_object('requestId', p_request_id::text, 'campaignId', v_ctx.o_campaign_id,
        'missionType', 'scenario', 'payloadSha256', v_hash, 'result', v_result));
  exception
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'idx_audit_logs_training_submission_request_id' then
        raise exception 'request_id_conflict';
      end if;
      raise;
  end;

  return v_result;
end;
$fn$;

-- 8. Privileges: the three submission functions for service_role only; the helpers for nobody but the
-- owner (the default privileges grant EXECUTE on new functions to the client roles; 039).

revoke all on function public.complete_lesson_mission(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.submit_quiz_attempt(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.submit_scenario_responses(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.complete_lesson_mission(uuid, uuid, uuid) to service_role;
grant execute on function public.submit_quiz_attempt(uuid, uuid, uuid, jsonb) to service_role;
grant execute on function public.submit_scenario_responses(uuid, uuid, uuid, jsonb) to service_role;

revoke all on function public.training_activity_xp(text) from public, anon, authenticated, service_role;
revoke all on function public.training_lock_mission_context(uuid, uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.training_recompute_participant(uuid, uuid) from public, anon, authenticated, service_role;

comment on function public.complete_lesson_mission(uuid, uuid, uuid) is
  'Migration 046 (Stage R10.3-2D.6C): completes a lesson mission once and awards 10 XP. Service-role only; '
  'p_employee_id must come from the verified session.';
comment on function public.submit_quiz_attempt(uuid, uuid, uuid, jsonb) is
  'Migration 046 (Stage R10.3-2D.6C): grades a quiz attempt; a pass completes the mission and awards 30 XP once. '
  'Service-role only; p_employee_id must come from the verified session.';
comment on function public.submit_scenario_responses(uuid, uuid, uuid, jsonb) is
  'Migration 046 (Stage R10.3-2D.6C): records scenario responses, completes the mission and awards 20 XP once. '
  'Service-role only; p_employee_id must come from the verified session.';

-- 9. Confirm the result.

do $$
declare
  v_fn text;
  v_grants text;
begin
  foreach v_fn in array array['public.complete_lesson_mission(uuid, uuid, uuid)',
                              'public.submit_quiz_attempt(uuid, uuid, uuid, jsonb)',
                              'public.submit_scenario_responses(uuid, uuid, uuid, jsonb)',
                              'public.training_activity_xp(text)',
                              'public.training_lock_mission_context(uuid, uuid, text)',
                              'public.training_recompute_participant(uuid, uuid)'] loop
    if not exists (select 1 from pg_catalog.pg_proc p
        where p.oid = to_regprocedure(v_fn) and p.prosecdef and p.proconfig = array['search_path=""']
          and p.proowner = 'postgres'::regrole) then
      raise exception 'migration_046_failed: % is not owned by postgres, SECURITY DEFINER with an empty search_path', v_fn;
    end if;
    select coalesce(pg_catalog.string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end
             || ':' || a.privilege_type || ':' || a.is_grantable, ',' order by 1), '') into v_grants
    from pg_catalog.pg_proc p, pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))) a
    where p.oid = to_regprocedure(v_fn) and a.grantee <> p.proowner;
    if v_fn like 'public.training\_%' then
      if v_grants <> '' then
        raise exception 'migration_046_failed: internal helper % is executable by a role other than its owner', v_fn;
      end if;
    elsif v_grants is distinct from 'service_role:EXECUTE:false' then
      raise exception 'migration_046_failed: % is executable by a role other than service_role', v_fn;
    end if;
  end loop;

  if not exists (select 1 from pg_catalog.pg_index i
      where i.indexrelid = to_regclass('public.idx_audit_logs_training_submission_request_id')
        and i.indisunique and i.indrelid = 'public.audit_logs'::regclass and i.indpred is not null) then
    raise exception 'migration_046_failed: the training submission request id index is not a unique partial index on audit_logs';
  end if;

  -- 024's boundary is unchanged.
  if has_table_privilege('authenticated', 'public.daily_missions', 'UPDATE')
    or has_table_privilege('authenticated', 'public.employee_xp', 'UPDATE')
    or has_table_privilege('authenticated', 'public.quiz_answers', 'INSERT') then
    raise exception 'migration_046_failed: the migration 024 evidence boundary changed';
  end if;
end;
$$;
