-- ROLLBACK for migration 038_ai_generation_package_review.sql. NOT a migration: run manually
-- only, for example: psql -v ON_ERROR_STOP=1 -f 038_ai_generation_package_review.rollback.sql
--
-- Removes package-level approval and rejection: drops public.review_ai_generation_package, its
-- internal digest helper public.ai_generation_package_digest and the unique partial index
-- idx_audit_logs_ai_generation_package_request_id. Nothing else changes.
--
-- PRESERVED: migration 037's legacy per-row lockdown (review_generated_content keeps raising
-- legacy_review_disabled; the old per-row function is NOT restored), migration 020's status guard
-- and every other trigger, every generated_content, content_reviews and audit_logs row (package
-- decisions already recorded stay, append-only), all RLS and grants. After this rollback no
-- database function sets the review transition marker, so no generated content can change status
-- at all until migration 038 is re-applied. Re-applying 038 is safe: it refuses if package request
-- ids were duplicated in the meantime.

begin;

-- 0. Refuse unless exactly migration 038 is installed, on top of the 037 lockdown.

do $$
declare
  v_fn oid := to_regprocedure('public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)');
  v_digest oid := to_regprocedure('public.ai_generation_package_digest(uuid, text[])');
begin
  if v_fn is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_fn
        and md5(replace(p.prosrc, chr(13), '')) = '46d83941f48ec3780c440bc24ee0194b'
        and p.prosecdef
        and p.prorettype = 'jsonb'::regtype
        and p.proconfig = array['search_path=""']) then
    raise exception 'rollback_038_refused: the installed review_ai_generation_package is not the migration 038 implementation';
  end if;

  if v_digest is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_digest
        and md5(replace(p.prosrc, chr(13), '')) = 'd93e41af92b9a65f2efaa98f9fb1a513') then
    raise exception 'rollback_038_refused: the installed ai_generation_package_digest is not the migration 038 implementation';
  end if;

  if not exists (select 1 from pg_catalog.pg_index i
      where i.indexrelid = to_regclass('public.idx_audit_logs_ai_generation_package_request_id')
        and i.indrelid = 'public.audit_logs'::regclass
        and i.indisunique) then
    raise exception 'rollback_038_refused: the migration 038 request id index is missing';
  end if;

  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.review_generated_content(uuid, uuid, text, text, text, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '64d673c490bc2eb916ff1a04fdbefa64') then
    raise exception 'rollback_038_refused: the migration 037 lockdown is not installed';
  end if;
end $$;

-- 1. Remove only the objects migration 038 created.

drop function public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid);

drop function public.ai_generation_package_digest(uuid, text[]);

drop index public.idx_audit_logs_ai_generation_package_request_id;

-- 2. Confirm the result.

do $$
begin
  if to_regproc('public.review_ai_generation_package') is not null
    or to_regproc('public.ai_generation_package_digest') is not null
    or to_regclass('public.idx_audit_logs_ai_generation_package_request_id') is not null then
    raise exception 'rollback_038_failed: an object of migration 038 is still present';
  end if;

  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.review_generated_content(uuid, uuid, text, text, text, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '64d673c490bc2eb916ff1a04fdbefa64') then
    raise exception 'rollback_038_failed: the migration 037 lockdown changed';
  end if;

  if not exists (select 1 from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.generated_content'::regclass
        and t.tgname = 'guard_generated_content_status_transition'
        and t.tgenabled = 'O') then
    raise exception 'rollback_038_failed: the migration 020 status guard is missing or disabled';
  end if;

  if exists (select 1 from pg_catalog.pg_proc p
      where p.prosrc like '%set_config(''safetyxp.review_transition''%') then
    raise exception 'rollback_038_failed: a function still sets the review transition marker';
  end if;
end $$;

commit;
