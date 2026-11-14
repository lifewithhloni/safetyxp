-- Migration 027: Company-bound path checks for policy-document and certificate Storage reads.
-- The migration 006 Storage read policies grant access to any object whose name equals the
-- storage_path of a row the reader may see. They do not check that the path lies in the row's own
-- company, so a forged row (possible before migration 024 for certificates and before 026 for
-- policy documents) pointing at another company's object still grants read access to it.
--
-- This migration replaces those two SELECT policies with equivalents that keep every existing check
-- and also require the object path to be bound to the row's company:
--   * policy documents: the first path segment is the row's company_id (application format
--     {companyId}/{policyId}/{file}), or the path is company/{companyId}/... (the format used by
--     scripts/security/live-rls-cleanup.mjs);
--   * certificates: the path is company/{company_id}/certificates/..., which covers the application
--     format company/{companyId}/certificates/{certificateId}.pdf and the security-script format
--     company/{companyId}/certificates/{runId}-{id}.pdf.
-- The replacement policies have new names so the applied state is unambiguous.
--
-- Unchanged: every other storage.objects policy (including the 022 "Active users only" restrictive
-- policy and the company-assets policies), all policies and grants on public.policy_documents and
-- public.certificates, storage privileges, and the service role, which bypasses RLS.
-- Rollback: supabase/rollbacks/027_*.rollback.sql.

-- 0. Refuse unless the 006 read policies are present and 027 has not been applied.

do $$
begin
  -- 006 names this policy "...own-company documents"; PostgreSQL stores it truncated to 63 bytes.
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects' and cmd = 'SELECT' and permissive = 'PERMISSIVE'
      and policyname = 'Policy documents: company members can read own-company document'
  ) then
    raise exception 'migration_027_refused: policy-documents Storage read policy from migration 006 is missing';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects' and cmd = 'SELECT' and permissive = 'PERMISSIVE'
      and policyname = 'Certificates: owner or company admin can read'
  ) then
    raise exception 'migration_027_refused: certificates Storage read policy from migration 006 is missing';
  end if;
  if exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname in ('Policy documents: members read company-bound paths',
                         'Certificates: owner or company admin read company-bound paths')
  ) then
    raise exception 'migration_027_refused: migration 027 is already applied';
  end if;
end $$;

-- 1. Policy documents.

drop policy "Policy documents: company members can read own-company document" on storage.objects;

create policy "Policy documents: members read company-bound paths"
on storage.objects
for select
using (
  bucket_id = 'policy-documents'
  and exists (
    select 1
    from public.policy_documents d
    join public.profiles p on p.id = auth.uid()
    where d.storage_path = storage.objects.name
      and d.company_id = p.company_id
      and (
        split_part(storage.objects.name, '/', 1) = d.company_id::text
        or (
          split_part(storage.objects.name, '/', 1) = 'company'
          and split_part(storage.objects.name, '/', 2) = d.company_id::text
        )
      )
  )
);

-- 2. Certificates.

drop policy "Certificates: owner or company admin can read" on storage.objects;

create policy "Certificates: owner or company admin read company-bound paths"
on storage.objects
for select
using (
  bucket_id = 'certificates'
  and exists (
    select 1
    from public.certificates c
    join public.profiles p on p.id = auth.uid()
    where c.storage_path = storage.objects.name
      and split_part(storage.objects.name, '/', 1) = 'company'
      and split_part(storage.objects.name, '/', 2) = c.company_id::text
      and split_part(storage.objects.name, '/', 3) = 'certificates'
      and (
        c.employee_id = p.id
        or (c.company_id = p.company_id and p.role in ('admin','super_admin'))
      )
  )
);
