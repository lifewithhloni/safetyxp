-- Migration 044: Published campaign assessment configuration freeze (Phase 10, Stage R10.3-2D.4.1).
--
-- Owner decision (R10.3-2D.4.1): once a campaign is published, its assessment requirements and pass
-- marks cannot change, also after archiving; different requirements need a new campaign. Before this
-- migration an administrator could change them directly through the API (002 "Admins can manage
-- company campaigns", FOR ALL), which silently changes what completion and certificate eligibility
-- mean for employees already training (certificate.service.ts resolveRequirementConfig reads them).
--
-- Frozen columns (migration 003; the only completion and eligibility configuration in the schema):
--   required_lesson_completion, required_quiz_completion, required_scenario_completion,
--   requires_final_assessment, minimum_quiz_score, minimum_final_assessment_score.
-- Not frozen: certificate_expiry_days (how long a certificate stays valid, not whether it is earned),
-- and every other campaign field (name, description, deadlines, ...), which stay editable as before.
--
-- public.guard_campaign_assessment_freeze (BEFORE UPDATE on campaigns) refuses, with the fixed code
-- campaign_assessment_locked, any change of a frozen column when the campaign was published or
-- archived (OLD.status). It applies to every role, service_role and the owner included, and NO marker
-- bypasses it: migration 043's lifecycle functions never change these columns, so they keep working.
-- Draft campaigns are unaffected. Nothing is read or written besides the row being updated; no data,
-- RLS policy, grant or earlier function changes. Rollback: supabase/rollbacks/044_….rollback.sql.

-- 0. Preconditions.

do $$
declare
  v_check text;
begin
  -- 0a. Migration 043 exactly as accepted: its lifecycle guard, publish and archive functions.
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_campaign_lifecycle()')
        and md5(replace(p.prosrc, chr(13), '')) = '7b49166d6091fba9c218c89731f1f433' and p.prosecdef)
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.publish_campaign(uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = 'd0f8b53d4b3d646331ee71eab3227b03' and p.prosecdef)
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.archive_campaign(uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = 'c74dbe97aaa490dfe4756ea767af887c' and p.prosecdef)
    or not exists (select 1 from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.campaigns'::regclass and t.tgname = 'guard_campaign_lifecycle' and t.tgenabled = 'O') then
    raise exception 'migration_044_refused: migration 043 is missing or is not the accepted implementation';
  end if;

  -- 0b. The status set (001) and the six frozen columns with their 003 types.
  select pg_catalog.pg_get_constraintdef(c.oid) into v_check
  from pg_catalog.pg_constraint c
  where c.conrelid = 'public.campaigns'::regclass and c.conname = 'campaigns_status_check';
  if v_check is null or v_check not like '%''published''%' or v_check not like '%''archived''%' then
    raise exception 'migration_044_refused: campaigns_status_check does not include published and archived';
  end if;
  if (select pg_catalog.count(*) from pg_catalog.pg_attribute a
      where a.attrelid = 'public.campaigns'::regclass and not a.attisdropped and a.attnotnull
        and ((a.attname in ('required_lesson_completion', 'required_quiz_completion', 'required_scenario_completion',
                            'requires_final_assessment') and a.atttypid = 'boolean'::regtype)
          or (a.attname in ('minimum_quiz_score', 'minimum_final_assessment_score') and a.atttypid = 'numeric'::regtype))) <> 6 then
    raise exception 'migration_044_refused: the migration 003 assessment columns are missing or changed';
  end if;

  -- 0c. Nothing from this migration exists yet.
  if to_regprocedure('public.guard_campaign_assessment_freeze()') is not null then
    raise exception 'migration_044_refused: an object of migration 044 already exists';
  end if;
end;
$$;

-- 1. The freeze.

create function public.guard_campaign_assessment_freeze()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
begin
  if old.status in ('published', 'archived') and (
      new.required_lesson_completion is distinct from old.required_lesson_completion
      or new.required_quiz_completion is distinct from old.required_quiz_completion
      or new.required_scenario_completion is distinct from old.required_scenario_completion
      or new.requires_final_assessment is distinct from old.requires_final_assessment
      or new.minimum_quiz_score is distinct from old.minimum_quiz_score
      or new.minimum_final_assessment_score is distinct from old.minimum_final_assessment_score) then
    raise exception 'campaign_assessment_locked';
  end if;
  return new;
end;
$fn$;

create trigger guard_campaign_assessment_freeze
before update on public.campaigns
for each row execute function public.guard_campaign_assessment_freeze();

-- Trigger functions run when their trigger fires without any EXECUTE check (as in 039).
revoke all on function public.guard_campaign_assessment_freeze() from public, anon, authenticated, service_role;

comment on function public.guard_campaign_assessment_freeze() is
  'Migration 044 (Stage R10.3-2D.4.1): the assessment requirements and pass marks of a published or archived '
  'campaign cannot change, for any role; no marker bypasses it.';

-- 2. Confirm the result.

do $$
begin
  if not exists (select 1 from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.campaigns'::regclass and t.tgname = 'guard_campaign_assessment_freeze' and t.tgenabled = 'O') then
    raise exception 'migration_044_failed: guard_campaign_assessment_freeze is missing or disabled';
  end if;
  if exists (select 1 from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
      where p.oid = to_regprocedure('public.guard_campaign_assessment_freeze()') and a.grantee <> p.proowner) then
    raise exception 'migration_044_failed: guard_campaign_assessment_freeze is executable by a client role';
  end if;
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_campaign_assessment_freeze()')
        and p.prosecdef and p.proconfig = array['search_path=""']) then
    raise exception 'migration_044_failed: guard_campaign_assessment_freeze is not SECURITY DEFINER with an empty search_path';
  end if;
end;
$$;
