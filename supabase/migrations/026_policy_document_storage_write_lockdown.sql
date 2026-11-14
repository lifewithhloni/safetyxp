-- Migration 026: Policy-document write lockdown (table and Storage).
-- Two connected weaknesses let a company admin reach another company's policy documents:
--   * the migration 002 "Admins can manage policy documents" FOR ALL policy, with the default client
--     grants, let admins insert and update policy_documents rows with any storage_path and
--     extracted_text, checking only company_id;
--   * the migration 006 policy-documents Storage policies trust policy_documents.storage_path, so a
--     row pointing at another company's file let the admin read, overwrite and delete that file, and
--     let every member of the admin's company read it. The 006 admin write policy also let admins
--     overwrite and delete their own company's documents.
--
-- After this migration:
--   * anon and authenticated have no INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER or
--     MAINTAIN privilege on policy_documents, and no client write policy remains on it;
--   * no client role has a write policy on the 'policy-documents' bucket;
--   * policy documents are written only by server-side services with the service role (the upload
--     route and text extraction), which bypasses RLS.
--
-- Unchanged: SELECT privileges, the 002 "Users can read policy documents in their company" policy,
-- the 006 policy-documents Storage read policy, the 022 "Active users only" restrictive policies,
-- the certificates and company-assets Storage policies, bucket settings and the service role.
-- Rollback: supabase/rollbacks/026_*.rollback.sql.

-- 0. Reads continue through the existing company-scoped read policies; refuse if they are missing.

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'policy_documents'
      and policyname = 'Users can read policy documents in their company' and cmd = 'SELECT'
  ) then
    raise exception 'migration_026_refused: policy_documents read policy from migration 002 is missing';
  end if;
  -- 006 names this policy "...own-company documents"; PostgreSQL stores it truncated to 63 bytes.
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname = 'Policy documents: company members can read own-company document' and cmd = 'SELECT'
  ) then
    raise exception 'migration_026_refused: policy-documents Storage read policy from migration 006 is missing';
  end if;
end $$;

-- 1. Remove the client write policies.

drop policy if exists "Admins can manage policy documents" on public.policy_documents;
drop policy if exists "Policy documents: admins can write own-company documents" on storage.objects;

-- 2. Privileges. Clients keep SELECT on policy_documents.

revoke insert, update, delete, truncate, references, trigger on public.policy_documents from anon, authenticated;

do $$
begin
  -- MAINTAIN exists from PostgreSQL 17.
  if current_setting('server_version_num')::integer >= 170000 then
    execute 'revoke maintain on public.policy_documents from anon, authenticated';
  end if;
end $$;
