-- ROLLBACK for migration 026_policy_document_storage_write_lockdown.sql. NOT a migration: run manually
-- only, for example: psql -v ON_ERROR_STOP=1 -f 026_policy_document_storage_write_lockdown.rollback.sql
--
-- WARNING: this rollback REOPENS the policy-document write vulnerability:
--   * company admins can again insert and update policy_documents rows with any storage_path and
--     extracted_text, and so read, overwrite and delete ANOTHER COMPANY's policy document files,
--     which every member of the admin's company can then read;
--   * company admins can again overwrite and delete their own company's policy document files;
--   * anon and authenticated regain every table privilege on policy_documents (RLS gates them).
-- Use only to recover from a defect in 026, and reapply a corrected version promptly.
--
-- Restores exactly: the migration 002 "Admins can manage policy documents" policy, the migration 006
-- "Policy documents: admins can write own-company documents" Storage policy, and the INSERT,
-- UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER (and, on PostgreSQL 17+, MAINTAIN) privileges of
-- anon and authenticated on policy_documents. SELECT privileges, read policies, the service role,
-- other Storage policies and data are not touched.

begin;

-- 0. Refuse unless 026 is applied: both write policies absent, client write grants revoked, and the
-- read policies that 026 relies on present.

do $$
begin
  if exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'policy_documents'
      and policyname = 'Admins can manage policy documents'
  ) or exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname = 'Policy documents: admins can write own-company documents'
  ) or exists (
    select 1 from information_schema.role_table_grants
    where table_schema = 'public' and table_name = 'policy_documents'
      and grantee in ('anon', 'authenticated')
      and privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
  ) then
    raise exception 'rollback_026_refused: migration 026 is not applied';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'policy_documents'
      and policyname = 'Users can read policy documents in their company'
  ) or not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname = 'Policy documents: company members can read own-company document'
  ) then
    raise exception 'rollback_026_refused: policy-document read policies are not in the expected state';
  end if;
end $$;

-- 1. Restore the original policies exactly.

create policy "Admins can manage policy documents"
on public.policy_documents
for all
using (
  exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and p.company_id = policy_documents.company_id
      and p.role in ('admin','super_admin')
  )
)
with check (
  exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and p.company_id = policy_documents.company_id
      and p.role in ('admin','super_admin')
  )
);

create policy "Policy documents: admins can write own-company documents"
on storage.objects
for all
using (
  bucket_id = 'policy-documents'
  and exists (
    select 1
    from public.policy_documents d
    join public.profiles p on p.id = auth.uid()
    where d.storage_path = storage.objects.name
      and d.company_id = p.company_id
      and p.role in ('admin','super_admin')
  )
)
with check (
  bucket_id = 'policy-documents'
  and exists (
    select 1
    from public.policy_documents d
    join public.profiles p on p.id = auth.uid()
    where d.storage_path = storage.objects.name
      and d.company_id = p.company_id
      and p.role in ('admin','super_admin')
  )
);

-- 2. Restore the original table privileges.

grant insert, update, delete, truncate, references, trigger on public.policy_documents to anon, authenticated;

do $$
begin
  -- MAINTAIN exists from PostgreSQL 17.
  if current_setting('server_version_num')::integer >= 170000 then
    execute 'grant maintain on public.policy_documents to anon, authenticated';
  end if;
end $$;

commit;
