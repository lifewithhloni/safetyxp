-- ROLLBACK for migration 019_stage3b_review_evidence_rls.sql. NOT a migration: run manually only,
-- for example: psql -v ON_ERROR_STOP=1 -f 019_stage3b_review_evidence_rls.rollback.sql
--
-- PRECONDITION: migrations 023, 022, 021 and 020 must already be rolled back, in that order.
-- The script checks this and refuses, changing nothing, otherwise. Roll the application back to
-- the Phase-8-era review path (company administrators updating content status through RLS)
-- before running it.
--
-- WARNING: this restores the less restrictive Phase-8-era review model for generated content.
-- Company administrators can again update generated_content directly through RLS, using the
-- column-level INSERT/UPDATE grants that migration 016 gave the authenticated role.
--
-- This is intentionally NOT an exact restoration of the pre-019 state. By owner decision the
-- review and audit evidence keeps its migration 019 protection:
--   * audit_logs: company administrators may read; employees may not; no client role may write.
--   * content_reviews: no client role may write; the migration 002 read policy is unchanged.
--   * ai_usage_records: company administrators may read; no client role may write.
--   * generated_content: client roles do not regain DELETE or TRUNCATE.
-- What is restored is the post-Phase-8 state needed by the Phase-8-era review path:
--   * generated_content: the migration 002 "Admins can manage generated content" policy and the
--     exact migration 016 column-level INSERT/UPDATE grants, to authenticated only;
--   * ai_generation_jobs: the migration 015 "Admins can read ai generation jobs" policy in place
--     of 019's. Nothing is granted on ai_generation_jobs (015 had already revoked client writes).

begin;

-- 1. Refuse unless migrations 020-023 are rolled back and the retained policies are present.

do $$
begin
  if pg_catalog.to_regprocedure('public.enforce_company_admin_presence(uuid[], uuid[], uuid[])') is not null then
    raise exception 'rollback_019_refused: migration 023 is still applied; roll back 023, 022, 021 and 020 first';
  end if;
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'profiles' and column_name = 'deactivated_at'
  ) then
    raise exception 'rollback_019_refused: migration 022 is still applied; roll back 022, 021 and 020 first';
  end if;
  if exists (
    select 1 from pg_catalog.pg_constraint
    where conrelid = 'public.generated_content'::regclass
      and conname = 'generated_content_created_by_fkey'
      and confdeltype = 'n'
  ) then
    raise exception 'rollback_019_refused: migration 021 is still applied; roll back 021 and 020 first';
  end if;
  if exists (
    select 1 from pg_catalog.pg_trigger
    where tgrelid = 'public.generated_content'::regclass
      and tgname = 'guard_generated_content_status_transition'
      and not tgisinternal
  ) then
    raise exception 'rollback_019_refused: migration 020 is still applied; roll back 020 first';
  end if;

  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'audit_logs' and policyname = 'Admins can read company audit logs'
  ) then
    raise exception 'rollback_019_refused: expected policy "Admins can read company audit logs" on audit_logs is missing';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'ai_usage_records' and policyname = 'Admins can read ai usage'
  ) then
    raise exception 'rollback_019_refused: expected policy "Admins can read ai usage" on ai_usage_records is missing';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'content_reviews' and policyname = 'Users can read their review records'
  ) then
    raise exception 'rollback_019_refused: expected policy "Users can read their review records" on content_reviews is missing';
  end if;
end $$;

-- 2. generated_content: the migration 002 administrator policy (copied verbatim) and the exact
-- migration 016 column-level grants. No table-level INSERT or UPDATE, no DELETE or TRUNCATE,
-- and nothing for anon.

drop policy if exists "Admins can manage generated content" on public.generated_content;

create policy "Admins can manage generated content"
on public.generated_content
for all
using (
  exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and p.company_id = generated_content.company_id
      and p.role in ('admin','super_admin')
  )
)
with check (
  exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and p.company_id = generated_content.company_id
      and p.role in ('admin','super_admin')
  )
);

grant insert (
  id, company_id, policy_id, campaign_id, content_type, content, status,
  source_document_id, created_by, created_at, updated_at
) on public.generated_content to authenticated;

grant update (
  company_id, policy_id, campaign_id, content_type, content, status,
  source_document_id, created_by, updated_at
) on public.generated_content to authenticated;

-- 3. ai_generation_jobs: migration 015's read policy (copied verbatim) replaces 019's.

drop policy if exists "Admins can read ai generation jobs" on public.ai_generation_jobs;

create policy "Admins can read ai generation jobs"
on public.ai_generation_jobs
for select
to authenticated
using (
  exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.company_id = ai_generation_jobs.company_id
      and p.role in ('admin', 'super_admin')
  )
);

-- 4. Confirm the retained protections before committing. Any failure aborts the whole rollback.

do $$
declare
  v_role text;
  v_table text;
  v_privilege text;
begin
  foreach v_role in array array['anon', 'authenticated'] loop
    foreach v_table in array array['public.audit_logs', 'public.content_reviews', 'public.ai_usage_records'] loop
      foreach v_privilege in array array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] loop
        if pg_catalog.has_table_privilege(v_role, v_table, v_privilege)
          or (v_privilege in ('INSERT', 'UPDATE') and pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege)) then
          raise exception 'rollback_019_refused: % would hold % on %', v_role, v_privilege, v_table;
        end if;
      end loop;
    end loop;
    foreach v_privilege in array array['DELETE', 'TRUNCATE'] loop
      if pg_catalog.has_table_privilege(v_role, 'public.generated_content', v_privilege) then
        raise exception 'rollback_019_refused: % would hold % on public.generated_content', v_role, v_privilege;
      end if;
    end loop;
  end loop;

  if pg_catalog.has_any_column_privilege('anon', 'public.generated_content', 'INSERT')
    or pg_catalog.has_any_column_privilege('anon', 'public.generated_content', 'UPDATE')
    or pg_catalog.has_table_privilege('authenticated', 'public.generated_content', 'INSERT')
    or pg_catalog.has_table_privilege('authenticated', 'public.generated_content', 'UPDATE') then
    raise exception 'rollback_019_refused: unexpected table-level or anon write privilege on public.generated_content';
  end if;

  if exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public'
      and ((tablename = 'audit_logs' and policyname in ('Users can read company audit logs', 'Admins can manage audit logs'))
        or (tablename = 'content_reviews' and policyname = 'Admins can manage content reviews')
        or (tablename = 'ai_usage_records' and policyname = 'Admins can manage ai usage')
        or (tablename = 'ai_generation_jobs' and policyname = 'Admins can manage ai generation jobs'))
  ) then
    raise exception 'rollback_019_refused: a broad pre-019 management or read policy is present on an evidence table';
  end if;
end $$;

commit;
