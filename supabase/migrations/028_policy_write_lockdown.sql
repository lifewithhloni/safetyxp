-- Migration 028: Policy write lockdown.
-- The migration 002 "Admins can manage company policies" FOR ALL policy, with the default client
-- grants, let any active company admin or super admin write public.policies directly through the
-- Supabase client (PostgREST), bypassing every server-side check:
--   * insert or update policies with any created_by (forged attribution), any status and any title;
--   * delete their company's policies, which cascades to policy_documents, ai_generation_jobs and
--     ai_usage_records.
-- Company isolation itself held (the policy checks company_id), but no application code writes
-- policies through a user client; every legitimate write is a server-side service-role operation.
--
-- After this migration:
--   * anon and authenticated have no INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER or
--     MAINTAIN privilege on policies, and no client write policy remains on it;
--   * policies are written only by server-side services with the service role, which bypasses RLS.
--
-- Unchanged: SELECT privileges, the 002 "Users can read company policies" policy, the 022 "Active
-- users only" restrictive policy, foreign keys and their ON DELETE actions, and the service role.
-- Rollback: supabase/rollbacks/028_*.rollback.sql.

-- 0. Reads continue through the existing company-scoped read policy, still gated by the 022
-- restrictive policy; refuse if either is missing.

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'policies'
      and policyname = 'Users can read company policies' and cmd = 'SELECT'
  ) then
    raise exception 'migration_028_refused: policies read policy from migration 002 is missing';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'policies'
      and policyname = 'Active users only' and permissive = 'RESTRICTIVE' and cmd = 'ALL'
  ) then
    raise exception 'migration_028_refused: policies restrictive active-user policy from migration 022 is missing';
  end if;
end $$;

-- 1. Remove the client write policy.

drop policy if exists "Admins can manage company policies" on public.policies;

-- 2. Privileges. Clients keep SELECT on policies.

revoke insert, update, delete, truncate, references, trigger on public.policies from anon, authenticated;

do $$
begin
  -- MAINTAIN exists from PostgreSQL 17.
  if current_setting('server_version_num')::integer >= 170000 then
    execute 'revoke maintain on public.policies from anon, authenticated';
  end if;
end $$;
