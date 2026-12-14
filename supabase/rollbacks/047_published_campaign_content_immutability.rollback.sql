-- Rollback of migration 047 (published campaign content immutability).
--
-- Drops exactly what 047 created: the row trigger guard_campaign_content_freeze and the truncate trigger
-- guard_campaign_content_freeze_truncate on learning_modules, quiz_questions, scenarios and flashcards,
-- and their two functions. The content guards that existed before 047 stay exactly as they are and are
-- re-verified below: 042's guard_ai_materialized_content and guard_ai_materialized_truncate (the AI
-- provenance protections) and 043's guard_campaign_content_evidence. Nothing else changes: no table,
-- column, constraint, policy, grant, other trigger or function, and no row (content and training
-- evidence are kept as they are).
--
-- After this rollback, manual content of a published or archived campaign is editable again through the
-- admin RLS policies (the pre-047 state).
-- Order: run this after the 048 rollback (048 relies on 047 to keep inserts out of the sets it locks)
-- and before the 046 rollback. Run as the functions' owner (postgres).

do $$
begin
  if to_regprocedure('public.guard_campaign_content_freeze()') is null
    or to_regprocedure('public.guard_campaign_content_freeze_truncate()') is null
    or (select pg_catalog.count(*) from pg_catalog.pg_trigger t
      where not t.tgisinternal
        and t.tgname in ('guard_campaign_content_freeze', 'guard_campaign_content_freeze_truncate')
        and t.tgrelid in ('public.learning_modules'::regclass, 'public.quiz_questions'::regclass,
                          'public.scenarios'::regclass, 'public.flashcards'::regclass)) <> 8 then
    raise exception 'rollback_047_refused: migration 047 is not installed';
  end if;

  -- Migration 048 must be rolled back first.
  if exists (select 1 from pg_catalog.pg_proc p
      where p.oid in (to_regprocedure('public.complete_lesson_mission(uuid, uuid, uuid)'),
                      to_regprocedure('public.submit_quiz_attempt(uuid, uuid, uuid, jsonb)'),
                      to_regprocedure('public.submit_scenario_responses(uuid, uuid, uuid, jsonb)'))
        and md5(replace(p.prosrc, chr(13), '')) in ('128a3b4c71ba26fcef24a301fadeafd3', '1dbce315979c6eab6775b4f031d72ba6',
                                                     'f4d0f07cab8d316d405bfb1a0aac0c2b')) then
    raise exception 'rollback_047_refused: migration 048 is installed; run its rollback first';
  end if;
end;
$$;

drop trigger guard_campaign_content_freeze on public.learning_modules;
drop trigger guard_campaign_content_freeze on public.quiz_questions;
drop trigger guard_campaign_content_freeze on public.scenarios;
drop trigger guard_campaign_content_freeze on public.flashcards;
drop trigger guard_campaign_content_freeze_truncate on public.learning_modules;
drop trigger guard_campaign_content_freeze_truncate on public.quiz_questions;
drop trigger guard_campaign_content_freeze_truncate on public.scenarios;
drop trigger guard_campaign_content_freeze_truncate on public.flashcards;
drop function public.guard_campaign_content_freeze();
drop function public.guard_campaign_content_freeze_truncate();

do $$
begin
  if to_regprocedure('public.guard_campaign_content_freeze()') is not null
    or to_regprocedure('public.guard_campaign_content_freeze_truncate()') is not null
    or exists (select 1 from pg_catalog.pg_trigger t
      where t.tgname in ('guard_campaign_content_freeze', 'guard_campaign_content_freeze_truncate')) then
    raise exception 'rollback_047_failed: an object of migration 047 remains';
  end if;

  -- The pre-047 guard configuration is intact.
  if (select pg_catalog.count(*) from pg_catalog.pg_trigger t
      where not t.tgisinternal and t.tgenabled = 'O'
        and t.tgrelid in ('public.learning_modules'::regclass, 'public.quiz_questions'::regclass,
                          'public.scenarios'::regclass, 'public.flashcards'::regclass)
        and ((t.tgname = 'guard_ai_materialized_content' and t.tgtype = 31
              and t.tgfoid = 'public.guard_ai_materialized_content()'::regprocedure)
          or (t.tgname = 'guard_ai_materialized_truncate' and t.tgtype = 34
              and t.tgfoid = 'public.guard_ai_materialized_truncate()'::regprocedure)
          or (t.tgname = 'guard_campaign_content_evidence' and t.tgtype = 11
              and t.tgfoid = 'public.guard_campaign_content_evidence()'::regprocedure))) <> 11
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_ai_materialized_content()')
        and md5(replace(p.prosrc, chr(13), '')) = 'bcbaf3b4a574411ae9adf5affba16a05')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_ai_materialized_truncate()')
        and md5(replace(p.prosrc, chr(13), '')) = 'fea37d46651bf0c06eb3d53a870b9af9')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_campaign_content_evidence()')
        and md5(replace(p.prosrc, chr(13), '')) = '06c41faab4e6239c8fecd921bd4728b1') then
    raise exception 'rollback_047_failed: the 042/043 content guards are not intact';
  end if;
end;
$$;
