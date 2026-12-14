-- Rollback of migration 044 (published campaign assessment configuration freeze).
--
-- Removes the trigger and its function, nothing else; no row is changed. Rolling back REOPENS direct
-- changes of a published or archived campaign's assessment requirements and pass marks.
-- Run as the function's owner (postgres).

do $$
begin
  if to_regprocedure('public.guard_campaign_assessment_freeze()') is null then
    raise exception 'rollback_044_refused: migration 044 is not installed';
  end if;
end;
$$;

drop trigger guard_campaign_assessment_freeze on public.campaigns;
drop function public.guard_campaign_assessment_freeze();

do $$
begin
  if to_regprocedure('public.guard_campaign_assessment_freeze()') is not null
    or exists (select 1 from pg_catalog.pg_trigger t where t.tgname = 'guard_campaign_assessment_freeze') then
    raise exception 'rollback_044_failed: an object of migration 044 still exists';
  end if;
  -- Migration 043 was never changed by 044 and must still be the accepted implementation.
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_campaign_lifecycle()')
        and md5(replace(p.prosrc, chr(13), '')) = '7b49166d6091fba9c218c89731f1f433') then
    raise exception 'rollback_044_failed: migration 043 is not the accepted implementation';
  end if;
end;
$$;
