-- ROLLBACK for migration 028_policy_write_lockdown.sql. NOT a migration: run manually only, for
-- example: psql -v ON_ERROR_STOP=1 -f 028_policy_write_lockdown.rollback.sql
--
-- WARNING: this rollback REOPENS the direct policy write vulnerability:
--   * company admins and super admins can again insert, update and delete their company's policies
--     directly through the Supabase client, with any created_by, status and title, bypassing every
--     server-side check; a delete cascades to policy_documents, ai_generation_jobs and
--     ai_usage_records;
--   * anon and authenticated regain every table privilege on policies (RLS gates them).
-- Use only to recover from a defect in 028, and reapply a corrected version promptly.
--
-- Restores exactly: the migration 002 "Admins can manage company policies" policy, and the INSERT,
-- UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER (and, on PostgreSQL 17+, MAINTAIN) privileges of
-- anon and authenticated on policies. SELECT privileges, the read policy, the 022 restrictive policy,
-- the service role and data are not touched.

begin;

-- 0. Refuse unless 028 is applied: the write policy absent, client write grants revoked, and the
-- read and restrictive policies that 028 relies on present.

do $$
begin
  if exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'policies'
      and policyname = 'Admins can manage company policies'
  ) or exists (
    select 1 from information_schema.role_table_grants
    where table_schema = 'public' and table_name = 'policies'
      and grantee in ('anon', 'authenticated')
      and privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
  ) then
    raise exception 'rollback_028_refused: migration 028 is not applied';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'policies'
      and policyname = 'Users can read company policies' and cmd = 'SELECT'
  ) or not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'policies'
      and policyname = 'Active users only' and permissive = 'RESTRICTIVE' and cmd = 'ALL'
  ) then
    raise exception 'rollback_028_refused: policies read policies are not in the expected state';
  end if;
end $$;

-- 1. Restore the original policy exactly (migration 002).

create policy "Admins can manage company policies"
on public.policies
for all
using (
  exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and p.company_id = policies.company_id
      and p.role in ('admin','super_admin')
  )
)
with check (
  exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and p.company_id = policies.company_id
      and p.role in ('admin','super_admin')
  )
);

-- 2. Restore the original table privileges.

grant insert, update, delete, truncate, references, trigger on public.policies to anon, authenticated;

do $$
begin
  -- MAINTAIN exists from PostgreSQL 17.
  if current_setting('server_version_num')::integer >= 170000 then
    execute 'grant maintain on public.policies to anon, authenticated';
  end if;
end $$;

commit;
