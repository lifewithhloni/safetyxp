-- Rollback of migration 043 (campaign lifecycle, publication and mission creation).
--
-- Removes exactly what 043 created: its triggers and their functions, the lifecycle functions, the
-- internal helpers and the per-activity mission index. No row is changed or deleted: published and
-- archived campaigns, their modules, participants and missions all stay as they are.
--
-- Rolling back REOPENS the gaps 043 closed: administrators can again change a campaign's status
-- directly (publishing without validation and without missions), delete campaigns whose deletion
-- cascades into training evidence, and assign deactivated employees. The application must be rolled
-- back with it: its publish, archive and readiness calls fail closed without the functions.
-- Run as the objects' owner (postgres).

do $$
begin
  if to_regprocedure('public.publish_campaign(uuid, uuid, uuid)') is null
    or to_regprocedure('public.archive_campaign(uuid, uuid, uuid)') is null then
    raise exception 'rollback_043_refused: migration 043 is not installed';
  end if;
end;
$$;

drop trigger create_missions_for_new_participant on public.campaign_participants;
drop trigger guard_campaign_participant_insert on public.campaign_participants;
drop trigger guard_campaign_content_evidence on public.scenarios;
drop trigger guard_campaign_content_evidence on public.quiz_questions;
drop trigger guard_campaign_content_evidence on public.learning_modules;
drop trigger guard_campaign_delete on public.campaigns;
drop trigger guard_campaign_lifecycle on public.campaigns;

drop function public.create_missions_for_new_participant();
drop function public.guard_campaign_participant_insert();
drop function public.guard_campaign_content_evidence();
drop function public.guard_campaign_delete();
drop function public.guard_campaign_lifecycle();
drop function public.archive_campaign(uuid, uuid, uuid);
drop function public.publish_campaign(uuid, uuid, uuid);
drop function public.check_campaign_publication(uuid, uuid, uuid);
drop function public.create_campaign_participant_missions(uuid, uuid);
drop function public.campaign_company_local_date(uuid);
drop function public.campaign_publication_issues(uuid);

drop index public.idx_daily_missions_activity;

do $$
begin
  if exists (select 1 from pg_catalog.pg_proc p
      where p.pronamespace = 'public'::regnamespace
        and p.proname in ('publish_campaign', 'archive_campaign', 'check_campaign_publication', 'campaign_publication_issues',
                          'campaign_company_local_date', 'create_campaign_participant_missions', 'guard_campaign_lifecycle',
                          'guard_campaign_delete', 'guard_campaign_content_evidence', 'guard_campaign_participant_insert',
                          'create_missions_for_new_participant'))
    or to_regclass('public.idx_daily_missions_activity') is not null then
    raise exception 'rollback_043_failed: an object of migration 043 still exists';
  end if;
  -- Migration 042 was never changed by 043 and must still be the accepted implementation.
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.materialize_ai_generation_package(uuid, uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '9c1d9e4273a599b34170019e84b2993d')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_ai_materialized_content()')
        and md5(replace(p.prosrc, chr(13), '')) = 'bcbaf3b4a574411ae9adf5affba16a05') then
    raise exception 'rollback_043_failed: migration 042 is not the accepted implementation';
  end if;
end;
$$;
