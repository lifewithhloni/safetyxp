-- Rollback of migration 046 (employee training completion and activity XP).
--
-- Drops exactly what 046 created: the three service-role submission functions, the three internal
-- helpers and the unique partial index idx_audit_logs_training_submission_request_id. Nothing else
-- changes: no table, column, constraint, policy, table grant, trigger, other function or row.
--
-- Training evidence written while 046 was installed is KEPT as it is: quiz_answers, scenario_answers,
-- mission_progress, completed daily_missions with their xp_reward, employee_xp totals, participant status
-- and the append-only 'training_submission' audit rows. After this rollback nothing writes training
-- evidence again (the pre-046 state). Re-applying 046 later is accepted as long as those audit rows hold
-- no duplicate requestId, which the dropped index guaranteed.
-- Order: run this before any rollback of 045, 044 or 043. Run as the functions' owner (postgres).

do $$
begin
  if to_regprocedure('public.complete_lesson_mission(uuid, uuid, uuid)') is null
    or to_regprocedure('public.submit_quiz_attempt(uuid, uuid, uuid, jsonb)') is null
    or to_regprocedure('public.submit_scenario_responses(uuid, uuid, uuid, jsonb)') is null
    or to_regprocedure('public.training_lock_mission_context(uuid, uuid, text)') is null
    or to_regprocedure('public.training_recompute_participant(uuid, uuid)') is null
    or to_regprocedure('public.training_activity_xp(text)') is null
    or to_regclass('public.idx_audit_logs_training_submission_request_id') is null then
    raise exception 'rollback_046_refused: migration 046 is not installed';
  end if;
end;
$$;

drop function public.complete_lesson_mission(uuid, uuid, uuid);
drop function public.submit_quiz_attempt(uuid, uuid, uuid, jsonb);
drop function public.submit_scenario_responses(uuid, uuid, uuid, jsonb);
drop function public.training_lock_mission_context(uuid, uuid, text);
drop function public.training_recompute_participant(uuid, uuid);
drop function public.training_activity_xp(text);
drop index public.idx_audit_logs_training_submission_request_id;

do $$
begin
  if to_regprocedure('public.complete_lesson_mission(uuid, uuid, uuid)') is not null
    or to_regprocedure('public.submit_quiz_attempt(uuid, uuid, uuid, jsonb)') is not null
    or to_regprocedure('public.submit_scenario_responses(uuid, uuid, uuid, jsonb)') is not null
    or to_regprocedure('public.training_lock_mission_context(uuid, uuid, text)') is not null
    or to_regprocedure('public.training_recompute_participant(uuid, uuid)') is not null
    or to_regprocedure('public.training_activity_xp(text)') is not null
    or to_regclass('public.idx_audit_logs_training_submission_request_id') is not null then
    raise exception 'rollback_046_failed: an object of migration 046 remains';
  end if;
end;
$$;
