-- Migration 037: Legacy per-row review lockdown (Phase 8, Stage R10.2-0).
--
-- Generated content is reviewed at package level (one AI generation job = one package of nine
-- rows). The legacy per-row workflow (approve, reject or publish ONE generated_content row through
-- public.review_generated_content) checks the actor, the row lock, the status transition and the
-- content hash, but none of the package rules: job linkage, provenance, source pin, grounding,
-- completeness. Any single row, of any content type, could be approved and then published, and
-- every member of the company can read PUBLISHED rows (migration 004's select policy). Decision M6
-- freezes every legacy per-row action.
--
-- After this migration public.review_generated_content(uuid, uuid, text, text, text, uuid) refuses
-- every call, before it reads or writes anything, with the fixed code 'legacy_review_disabled'
-- (SQLSTATE P0001, the project's fixed-code convention). Regardless of job_id, provenance, content
-- type, status, action or caller (service_role included):
--   * no row status changes (it is the only database code that sets the transaction-local
--     'safetyxp.review_transition' marker which migration 020's status guard requires, so no
--     other database path can perform a transition either);
--   * no content_reviews row and no audit_logs row is written.
-- The signature, return type, SECURITY INVOKER, empty search_path, volatility, owner and grants
-- (service_role-only EXECUTE) are unchanged, so callers receive a clean, mappable error.
--
-- Unchanged: every generated_content, content_reviews and audit_logs row (nothing is unpublished,
-- repaired or deleted; already-published rows and employee read access are R10.3 concerns), the
-- immutability, insert, status, delete and append-only guards (018/020), the job review-status
-- trigger (016), complete_ai_generation_job and the generation worker path (014/034), all RLS and
-- grants.
--
-- Rollback: supabase/rollbacks/037_legacy_per_row_review_lockdown.rollback.sql restores the exact
-- migration 022 function. Rolling back REOPENS the legacy per-row workflow (including per-row
-- publication); do not roll back while the package workflow is in use.

-- 0. Refuse unless the installed function is exactly the migration 022 implementation.

do $$
declare
  v_fn oid := to_regprocedure('public.review_generated_content(uuid, uuid, text, text, text, uuid)');
  v_grants text;
begin
  if v_fn is null then
    raise exception 'migration_037_refused: public.review_generated_content(uuid, uuid, text, text, text, uuid) is missing';
  end if;

  if (select count(*) from pg_catalog.pg_proc p
      where p.proname = 'review_generated_content' and p.pronamespace = 'public'::regnamespace) <> 1 then
    raise exception 'migration_037_refused: review_generated_content must exist exactly once';
  end if;

  -- Carriage returns are ignored, so the check does not depend on how the file was checked out.
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_fn
        and md5(replace(p.prosrc, chr(13), '')) = 'b7e01dc1d541c2e12d0de399252d62b0'
        and p.prolang = (select l.oid from pg_catalog.pg_language l where l.lanname = 'plpgsql')
        and p.prorettype = 'jsonb'::regtype
        and p.provolatile = 'v'
        and not p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_037_refused: the installed review_generated_content is not the migration 022 implementation';
  end if;

  select coalesce(string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1), '')
  into v_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
  where p.oid = v_fn and a.grantee <> p.proowner;
  if v_grants <> 'service_role:EXECUTE' then
    raise exception 'migration_037_refused: review_generated_content is executable by a role other than service_role';
  end if;
end $$;

-- 1. The lockdown. CREATE OR REPLACE keeps the owner and the grants; they are restated in step 2.
-- The parameters are kept (and ignored) so the signature and every caller stay valid.

create or replace function public.review_generated_content(
  p_content_id uuid,
  p_actor_id uuid,
  p_action text,
  p_expected_sha256 text,
  p_notes text,
  p_request_id uuid
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
begin
  -- Migration 037 (Stage R10.2-0): legacy per-row review, approval, rejection and publication are
  -- permanently disabled. Generated content is reviewed at package level. Nothing is read or written.
  raise exception 'legacy_review_disabled';
end;
$$;

comment on function public.review_generated_content(uuid, uuid, text, text, text, uuid) is
  'Disabled by migration 037 (Stage R10.2-0): always raises legacy_review_disabled. Generated content '
  'is reviewed at package level; no per-row approval, rejection or publication is possible.';

-- 2. Privileges, unchanged from migration 022 (restated for clarity).

revoke all on function public.review_generated_content(uuid, uuid, text, text, text, uuid) from public, anon, authenticated;

grant execute on function public.review_generated_content(uuid, uuid, text, text, text, uuid) to service_role;

-- 3. Confirm the result.

do $$
declare
  v_fn oid := to_regprocedure('public.review_generated_content(uuid, uuid, text, text, text, uuid)');
  v_grants text;
begin
  if v_fn is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_fn
        and p.prosrc like '%raise exception ''legacy_review_disabled''%'
        and p.prosrc not like '%update%'
        and p.prosrc not like '%insert%'
        and p.prosrc not like '%set_config%'
        and p.prorettype = 'jsonb'::regtype
        and p.provolatile = 'v'
        and not p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_037_failed: review_generated_content is not the lockdown implementation';
  end if;

  select coalesce(string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1), '')
  into v_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
  where p.oid = v_fn and a.grantee <> p.proowner;
  if v_grants <> 'service_role:EXECUTE' then
    raise exception 'migration_037_failed: review_generated_content is executable by a role other than service_role';
  end if;

  -- The status guard (migration 020) still refuses any transition without the marker.
  if to_regprocedure('public.guard_generated_content_status_transition()') is null
    or not exists (select 1 from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.generated_content'::regclass
        and t.tgname = 'guard_generated_content_status_transition'
        and t.tgenabled <> 'D') then
    raise exception 'migration_037_failed: the generated_content status guard is missing or disabled';
  end if;
end $$;
