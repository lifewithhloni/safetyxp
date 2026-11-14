-- ROLLBACK for migration 025_certificate_storage_write_lockdown.sql. NOT a migration: run manually only,
-- for example: psql -v ON_ERROR_STOP=1 -f 025_certificate_storage_write_lockdown.rollback.sql
--
-- WARNING: this rollback REOPENS the certificate PDF overwrite and deletion vulnerability:
--   * company admins and super admins can again upload over, update and delete the stored PDF of
--     any issued certificate in their company through the Storage API;
--   * a replaced PDF is not detectable (no PDF hash is recorded), and a deleted PDF blocks reissue.
-- Use only to recover from a defect in 025, and reapply a corrected version promptly.
--
-- Restores exactly: the migration 006 "Certificates: admins can write own-company certificates"
-- policy on storage.objects. Nothing else is changed.

begin;

-- 0. Refuse unless 025 is applied: 025 applied means the certificates read policy from 006 exists
-- and the certificates write policy does not.

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname = 'Certificates: owner or company admin can read'
  ) then
    raise exception 'rollback_025_refused: migration 006 certificate storage policies are not present';
  end if;
  if exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname = 'Certificates: admins can write own-company certificates'
  ) then
    raise exception 'rollback_025_refused: migration 025 is not applied';
  end if;
end $$;

-- 1. Restore the migration 006 policy exactly.

create policy "Certificates: admins can write own-company certificates"
on storage.objects
for all
using (
  bucket_id = 'certificates'
  and exists (
    select 1
    from public.certificates c
    join public.profiles p on p.id = auth.uid()
    where c.storage_path = storage.objects.name
      and c.company_id = p.company_id
      and p.role in ('admin','super_admin')
  )
)
with check (
  bucket_id = 'certificates'
  and exists (
    select 1
    from public.certificates c
    join public.profiles p on p.id = auth.uid()
    where c.storage_path = storage.objects.name
      and c.company_id = p.company_id
      and p.role in ('admin','super_admin')
  )
);

commit;
