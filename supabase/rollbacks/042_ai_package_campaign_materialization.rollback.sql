-- Rollback of migration 042 (approved AI package materialisation into a draft campaign).
--
-- Removes exactly what 042 created: the guard triggers and their functions, the materialisation
-- function and its internal helpers, public.campaign_ai_packages, and the provenance columns,
-- constraints and indexes of learning_modules, quiz_questions, scenarios and flashcards.
--
-- REFUSES while any package has been materialised or any row carries provenance: dropping the
-- provenance columns would silently turn AI-materialised training content into apparently manual
-- content. Remove such campaigns (or their copied rows) deliberately first; this rollback never
-- deletes training content.
--
-- The application must be rolled back with it: the materialisation route fails closed without the
-- function (every request errors and nothing is copied). Run as the objects' owner (postgres).

do $$
begin
  if to_regclass('public.campaign_ai_packages') is null
    or to_regprocedure('public.materialize_ai_generation_package(uuid, uuid, uuid, uuid)') is null then
    raise exception 'rollback_042_refused: migration 042 is not installed';
  end if;
  if exists (select 1 from public.campaign_ai_packages)
    or exists (select 1 from public.learning_modules where source_generated_content_id is not null or source_item_id is not null)
    or exists (select 1 from public.quiz_questions where source_generated_content_id is not null or source_item_id is not null)
    or exists (select 1 from public.scenarios where source_generated_content_id is not null or source_item_id is not null)
    or exists (select 1 from public.flashcards where source_generated_content_id is not null or source_item_id is not null) then
    raise exception 'rollback_042_refused: AI-materialised content exists';
  end if;
end;
$$;

drop trigger guard_ai_materialized_truncate on public.campaign_ai_packages;
drop trigger guard_ai_materialized_truncate on public.campaigns;
drop trigger guard_ai_materialized_truncate on public.flashcards;
drop trigger guard_ai_materialized_truncate on public.scenarios;
drop trigger guard_ai_materialized_truncate on public.quiz_questions;
drop trigger guard_ai_materialized_truncate on public.learning_modules;
drop trigger guard_ai_package_campaign on public.campaigns;
drop trigger guard_ai_materialized_content on public.flashcards;
drop trigger guard_ai_materialized_content on public.scenarios;
drop trigger guard_ai_materialized_content on public.quiz_questions;
drop trigger guard_ai_materialized_content on public.learning_modules;

drop function public.guard_ai_materialized_truncate();
drop function public.guard_ai_package_campaign();
drop function public.guard_ai_materialized_content();
drop function public.materialize_ai_generation_package(uuid, uuid, uuid, uuid);
drop function public.ai_package_item_options_ok(jsonb, jsonb);
drop function public.ai_package_item_reference_ok(jsonb);
drop function public.ai_package_item_int_ok(jsonb, integer, integer);
drop function public.ai_package_item_text_ok(jsonb);

drop table public.campaign_ai_packages;

drop index public.idx_flashcards_ai_item;
drop index public.idx_scenarios_ai_item;
drop index public.idx_quiz_questions_ai_item;
drop index public.idx_learning_modules_ai_item;

alter table public.flashcards drop constraint flashcards_ai_provenance_check,
  drop column source_item_id, drop column source_generated_content_id;
alter table public.scenarios drop constraint scenarios_ai_provenance_check,
  drop column source_item_id, drop column source_generated_content_id;
alter table public.quiz_questions drop constraint quiz_questions_ai_provenance_check,
  drop column source_item_id, drop column source_generated_content_id;
alter table public.learning_modules drop constraint learning_modules_ai_provenance_check,
  drop column source_item_id, drop column source_generated_content_id;

do $$
begin
  if to_regclass('public.campaign_ai_packages') is not null
    or exists (select 1 from pg_catalog.pg_proc p
      where p.pronamespace = 'public'::regnamespace
        and p.proname in ('materialize_ai_generation_package', 'guard_ai_materialized_content', 'guard_ai_package_campaign',
                          'guard_ai_materialized_truncate', 'ai_package_item_text_ok', 'ai_package_item_int_ok',
                          'ai_package_item_reference_ok', 'ai_package_item_options_ok'))
    or exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid in ('public.learning_modules'::regclass, 'public.quiz_questions'::regclass,
                           'public.scenarios'::regclass, 'public.flashcards'::regclass)
        and a.attname in ('source_generated_content_id', 'source_item_id') and not a.attisdropped) then
    raise exception 'rollback_042_failed: an object of migration 042 still exists';
  end if;
  -- Migrations 038 and 041 were never changed by 042 and must still be the accepted implementations.
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '46d83941f48ec3780c440bc24ee0194b')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.admit_ai_generation_job(uuid, uuid, uuid, uuid, uuid, boolean, text, smallint)')
        and md5(replace(p.prosrc, chr(13), '')) = 'ee682d7a07ac0431c38b832a5edac2ea') then
    raise exception 'rollback_042_failed: migration 038 or 041 is not the accepted implementation';
  end if;
end;
$$;
