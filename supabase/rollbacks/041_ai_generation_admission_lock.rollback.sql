-- Rollback of migration 041 (atomic AI generation admission).
--
-- Removes public.admit_ai_generation_job and nothing else. Migration 041 changed no other object (no
-- table, index, policy, grant or other function), so the database is exactly as before 041.
--
-- The application must be rolled back with it: an application that calls admit_ai_generation_job
-- fails closed without it (every admission errors and no job is created), and the pre-041
-- application restores the earlier, non-atomic admission (which is what this migration fixed).
-- Run as the function's owner (postgres).

do $$
begin
  if to_regprocedure('public.admit_ai_generation_job(uuid, uuid, uuid, uuid, uuid, boolean, text, smallint)') is null then
    raise exception 'rollback_041_refused: admit_ai_generation_job is not installed';
  end if;
end;
$$;

drop function public.admit_ai_generation_job(uuid, uuid, uuid, uuid, uuid, boolean, text, smallint);

do $$
begin
  if exists (select 1 from pg_catalog.pg_proc p where p.proname = 'admit_ai_generation_job' and p.pronamespace = 'public'::regnamespace) then
    raise exception 'rollback_041_failed: admit_ai_generation_job still exists';
  end if;
  -- Migration 038 was never changed by 041 and must still be the accepted implementation.
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '46d83941f48ec3780c440bc24ee0194b') then
    raise exception 'rollback_041_failed: review_ai_generation_package is not the migration 038 implementation';
  end if;
end;
$$;
