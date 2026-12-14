-- Migration 048: Training submission content locking (Phase 10, Stage R10.3-2D.6D; T5 review 1b and 4b).
--
-- Migration 046's three submission functions read the campaign's lesson module, quiz questions and
-- scenarios without locks, in several statements, each with its own READ COMMITTED snapshot (T5 review
-- 1b). Migration 047 freezes the content of every non-draft campaign, so those rows can no longer change
-- while a campaign accepts submissions; this migration adds the matching row locks, so that each
-- submission's expected set, validation, grading, stored answers and feedback are read from one locked
-- version of the content even if the freeze were ever absent.
--
-- This migration replaces exactly three functions of migration 046, with CREATE OR REPLACE (same
-- signatures, owner, SECURITY DEFINER, empty search_path, ACLs and comments; the grants are re-asserted
-- below). Nothing else changes: no table, column, constraint, index, RLS policy, table grant, trigger,
-- other function (046's three helpers included) or row.
--
--   public.complete_lesson_mission: the mission's learning module FOR SHARE (step 5).
--   public.submit_quiz_attempt: every quiz question of the campaign FOR SHARE, ascending id (step 5).
--     T5 review 4b: the result's missionStatus is now the status as stored. Before, a failed attempt on a
--     missed or overdue mission (which keeps its status) reported 'in_progress'. Nothing else changes.
--   public.submit_scenario_responses: every scenario of the campaign FOR SHARE, ascending id (step 5).
--
-- Every row of the campaign is locked, archived rows included, a superset of the active set: no row can
-- be reactivated or archived while it is read. Inserts cannot add to the set: 047 refuses content writes
-- into a campaign that is not draft, and submissions are accepted only while it is published.
--
-- Lock order (every function; steps 0-4 unchanged, in public.training_lock_mission_context):
--   0. read the mission's campaign (no lock)
--   1. campaigns FOR SHARE
--   2. profiles FOR SHARE
--   3. campaign_participants FOR NO KEY UPDATE
--   4. daily_missions FOR NO KEY UPDATE
--   5. content FOR SHARE: the lesson module; or the campaign's quiz questions or scenarios by ascending id
--   6. request-id idempotency check (unchanged position relative to every check: a replay still returns
--      its stored result before any content or payload validation)
--   7. answers and mission_progress; 8. mission completion; 9. employee_xp;
--   10. participant recompute and the audit row.
-- Content after the campaign is the order of publish_campaign (045: campaign FOR UPDATE, then modules,
-- quiz questions, scenarios, flashcards). Real-PostgreSQL concurrency validation is a separate stage (T6).
--
-- Rollback: supabase/rollbacks/048_training_submission_content_locking.rollback.sql restores the exact
-- 046 bodies; run it before the 047 and 046 rollbacks.

-- 0. Preconditions.

do $$
begin
  -- 0a. Not applied yet, and migration 046 exactly as accepted: its three submission functions and three
  -- helpers (the helpers are called, not replaced).
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.complete_lesson_mission(uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '577e9cf43559a07e0cbbf0e9d909a86c')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.submit_quiz_attempt(uuid, uuid, uuid, jsonb)')
        and md5(replace(p.prosrc, chr(13), '')) = '76f33ebc632342fe6117674b8942d19f')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.submit_scenario_responses(uuid, uuid, uuid, jsonb)')
        and md5(replace(p.prosrc, chr(13), '')) = '169eaa3d10367bba793244daa13f3bf2')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.training_activity_xp(text)')
        and md5(replace(p.prosrc, chr(13), '')) = 'be6a4134e42323320a8ce948da22db94')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.training_lock_mission_context(uuid, uuid, text)')
        and md5(replace(p.prosrc, chr(13), '')) = '4fb0b9b3e97bec442b54bc627eebdeff')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.training_recompute_participant(uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '76c67b5c4e37729acf9aa4294a9f6aa3') then
    raise exception 'migration_048_refused: migration 046 is missing, is not the accepted implementation, or 048 is already applied';
  end if;

  -- 0b. The migration chain: migration 047 is installed (its freeze is what keeps inserts out of the
  -- locked sets).
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_campaign_content_freeze()')
        and md5(replace(p.prosrc, chr(13), '')) = '00a5c2b8e8b4fe9994e09f8ca3a2cbda')
    or (select pg_catalog.count(*) from pg_catalog.pg_trigger t
      where not t.tgisinternal and t.tgenabled = 'O' and t.tgname = 'guard_campaign_content_freeze' and t.tgtype = 31
        and t.tgrelid in ('public.learning_modules'::regclass, 'public.quiz_questions'::regclass,
                          'public.scenarios'::regclass, 'public.flashcards'::regclass)) <> 4 then
    raise exception 'migration_048_refused: migration 047 is not installed';
  end if;
end;
$$;

-- 1. Lesson completion: the module FOR SHARE.

create or replace function public.complete_lesson_mission(p_employee_id uuid, p_mission_id uuid, p_request_id uuid)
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

  -- 5. Migration 048: the lesson module FOR SHARE before its content is read, so the deliverability check
  -- and the completion see one version of it until this transaction ends.
  if v_ctx.o_module_id is not null then
    perform 1 from public.learning_modules lm where lm.id = v_ctx.o_module_id for share;
  end if;

  -- 6. A repeated request returns its original result only for the same employee, mission and action.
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

  -- 7. Progress.
  insert into public.mission_progress (mission_id, employee_id, started_at, completed_at, status, score)
  values (p_mission_id, p_employee_id, v_now, v_now, 'completed', null)
  on conflict (mission_id, employee_id) do update
  set started_at = coalesce(public.mission_progress.started_at, excluded.started_at),
      completed_at = excluded.completed_at, status = 'completed';

  -- 8. Mission completion (first transition only).
  update public.daily_missions m set status = 'completed', completed_at = v_now, xp_reward = v_xp
  where m.id = p_mission_id and m.status <> 'completed';
  if not found then
    raise exception 'transition_failed';
  end if;

  -- 9. XP last.
  insert into public.employee_xp (employee_id, total_xp, updated_at)
  values (p_employee_id, v_xp, v_now)
  on conflict (employee_id) do update
  set total_xp = public.employee_xp.total_xp + excluded.total_xp, updated_at = excluded.updated_at;

  -- 10. Participant and audit.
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

-- 2. Quiz attempt: the campaign's quiz questions FOR SHARE; the stored mission status in the result.

create or replace function public.submit_quiz_attempt(p_employee_id uuid, p_mission_id uuid, p_request_id uuid, p_answers jsonb)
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
  v_mission_status text;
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

  -- 5. Migration 048: every quiz question of the campaign FOR SHARE, ascending id, before the active set
  -- is determined. The expected set, the validation, the grading, the stored answers and the feedback
  -- below all read these locked rows, so none of them changes until this transaction ends.
  perform 1 from public.quiz_questions q where q.campaign_id = v_ctx.o_campaign_id order by q.id for share;

  -- 6. Idempotency: same employee, mission, action and payload, or a conflict.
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

  -- 7. Answers, graded against the database.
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

  -- 8-9. Completion and XP only on a pass.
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

  -- Migration 048: the result reports the mission status as stored. A failed attempt moves only a
  -- scheduled mission to in_progress; missed, overdue and in_progress stay as they are.
  select m.status into v_mission_status from public.daily_missions m where m.id = p_mission_id;

  -- 10. Participant and audit. A failed attempt reveals only its score: no per-question correctness, no
  -- correct answers, no explanations.
  v_participant := public.training_recompute_participant(v_ctx.o_campaign_id, p_employee_id);
  v_result := pg_catalog.jsonb_build_object('missionId', p_mission_id, 'missionType', 'quiz', 'requestId', p_request_id,
    'attempt', v_attempt, 'score', v_score, 'minimumScore', v_ctx.o_minimum_quiz_score, 'passed', v_passed,
    'correctCount', v_correct, 'questionCount', v_total,
    'missionStatus', v_mission_status,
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

-- 3. Scenario responses: the campaign's scenarios FOR SHARE.

create or replace function public.submit_scenario_responses(p_employee_id uuid, p_mission_id uuid, p_request_id uuid, p_responses jsonb)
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

  -- 5. Migration 048: every scenario of the campaign FOR SHARE, ascending id, before the active set is
  -- determined. The expected set, the validation, the grading, the stored responses and the feedback
  -- below all read these locked rows, so none of them changes until this transaction ends.
  perform 1 from public.scenarios s where s.campaign_id = v_ctx.o_campaign_id order by s.id for share;

  -- 6. Idempotency.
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

  -- 7. Responses and progress.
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

  -- 8. Completion, whatever the correctness.
  v_xp := public.training_activity_xp('scenario');
  update public.daily_missions m set status = 'completed', completed_at = v_now, xp_reward = v_xp
  where m.id = p_mission_id and m.status <> 'completed';
  if not found then
    raise exception 'transition_failed';
  end if;

  -- 9. XP last.
  insert into public.employee_xp (employee_id, total_xp, updated_at)
  values (p_employee_id, v_xp, v_now)
  on conflict (employee_id) do update
  set total_xp = public.employee_xp.total_xp + excluded.total_xp, updated_at = excluded.updated_at;

  -- 10. Participant and audit.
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

-- 4. ACLs re-asserted exactly as migration 046 set them.

revoke all on function public.complete_lesson_mission(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.submit_quiz_attempt(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.submit_scenario_responses(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.complete_lesson_mission(uuid, uuid, uuid) to service_role;
grant execute on function public.submit_quiz_attempt(uuid, uuid, uuid, jsonb) to service_role;
grant execute on function public.submit_scenario_responses(uuid, uuid, uuid, jsonb) to service_role;

-- 5. Confirm the result.

do $$
declare
  v_fn record;
  v_grants text;
begin
  for v_fn in
    select f.sig, f.md5, f.public_fn, p.oid, p.prosrc, p.proowner, p.prosecdef, p.proconfig from (values
      ('public.complete_lesson_mission(uuid, uuid, uuid)', '128a3b4c71ba26fcef24a301fadeafd3', true),
      ('public.submit_quiz_attempt(uuid, uuid, uuid, jsonb)', '1dbce315979c6eab6775b4f031d72ba6', true),
      ('public.submit_scenario_responses(uuid, uuid, uuid, jsonb)', 'f4d0f07cab8d316d405bfb1a0aac0c2b', true),
      ('public.training_activity_xp(text)', 'be6a4134e42323320a8ce948da22db94', false),
      ('public.training_lock_mission_context(uuid, uuid, text)', '4fb0b9b3e97bec442b54bc627eebdeff', false),
      ('public.training_recompute_participant(uuid, uuid)', '76c67b5c4e37729acf9aa4294a9f6aa3', false)) as f(sig, md5, public_fn)
    left join pg_catalog.pg_proc p on p.oid = to_regprocedure(f.sig)
  loop
    if v_fn.oid is null or md5(replace(v_fn.prosrc, chr(13), '')) is distinct from v_fn.md5
      or v_fn.proowner <> 'postgres'::regrole or not v_fn.prosecdef or v_fn.proconfig is distinct from array['search_path=""'] then
      raise exception 'migration_048_failed: % is not the expected implementation', v_fn.sig;
    end if;
    select coalesce(pg_catalog.string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end
             || ':' || a.privilege_type || ':' || a.is_grantable, ',' order by 1), '') into v_grants
    from pg_catalog.pg_proc p, pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))) a
    where p.oid = v_fn.oid and a.grantee <> p.proowner;
    if v_grants is distinct from (case when v_fn.public_fn then 'service_role:EXECUTE:false' else '' end) then
      raise exception 'migration_048_failed: % has unexpected EXECUTE grants (%)', v_fn.sig, v_grants;
    end if;
    if v_fn.public_fn and not exists (select 1 from pg_catalog.pg_description d
        where d.classoid = 'pg_catalog.pg_proc'::regclass and d.objoid = v_fn.oid and d.description like 'Migration 046 %') then
      raise exception 'migration_048_failed: % lost its comment', v_fn.sig;
    end if;
  end loop;
end;
$$;
