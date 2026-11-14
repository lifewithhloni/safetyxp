-- ROLLBACK for migration 027_storage_canonical_path_read_hardening.sql. NOT a migration: run manually
-- only, for example: psql -v ON_ERROR_STOP=1 -f 027_storage_canonical_path_read_hardening.rollback.sql
--
-- WARNING: this rollback REOPENS cross-company reads through pre-existing forged records:
--   * a policy_documents row created before migration 026 that points at another company's file
--     again lets every member of the row's company read that file;
--   * a certificates row created before migration 024 that points at another company's PDF again
--     lets its named employee and its company's admins read that PDF.
-- Use only to recover from a defect in 027, and reapply a corrected version promptly.
--
-- Restores exactly: the migration 006 "Policy documents: company members can read own-company
-- documents" and "Certificates: owner or company admin can read" Storage policies. Nothing else is
-- changed.

begin;

-- 0. Refuse unless 027 is applied: both hardened policies present and both 006 read policies absent.

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname = 'Policy documents: members read company-bound paths'
  ) or not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname = 'Certificates: owner or company admin read company-bound paths'
  ) or exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname in ('Policy documents: company members can read own-company document',
                         'Certificates: owner or company admin can read')
  ) then
    raise exception 'rollback_027_refused: migration 027 is not applied';
  end if;
end $$;

-- 1. Remove the 027 policies.

drop policy "Policy documents: members read company-bound paths" on storage.objects;
drop policy "Certificates: owner or company admin read company-bound paths" on storage.objects;

-- 2. Restore the migration 006 policies exactly. PostgreSQL truncates the first name to 63 bytes,
-- as it did in 006.

create policy "Policy documents: company members can read own-company documents"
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
  )
);

create policy "Certificates: owner or company admin can read"
on storage.objects
for select
using (
  bucket_id = 'certificates'
  and exists (
    select 1
    from public.certificates c
    join public.profiles p on p.id = auth.uid()
    where c.storage_path = storage.objects.name
      and (
        c.employee_id = p.id
        or (c.company_id = p.company_id and p.role in ('admin','super_admin'))
      )
  )
);

commit;
