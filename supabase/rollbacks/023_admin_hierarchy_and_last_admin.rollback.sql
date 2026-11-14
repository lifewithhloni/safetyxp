-- ROLLBACK for migration 023_admin_hierarchy_and_last_admin.sql. NOT a migration: run manually only,
-- for example: psql -v ON_ERROR_STOP=1 -f 023_admin_hierarchy_and_last_admin.rollback.sql
--
-- WARNING: this rollback REOPENS the vulnerabilities fixed by migration 023:
--   * company admins can again promote and demote any company profile, including to super_admin;
--   * company admins can again insert profiles and delete any company profile, including their own;
--   * a company can again lose its last active administrator through deletion, demotion,
--     deactivation, company transfer or Auth-user deletion;
--   * employees can again be inserted into, or moved into, a company with no active administrator.
-- Use only to recover from a defect in 023, and reapply a corrected version promptly.
--
-- Restores exactly: the migration 010 "Admins can manage company profiles" policy, the migration
-- 009 prevent_profile_security_field_changes() body (no search_path) and its ACL in the original
-- order, and the original profiles table privileges (no column-level grants). Data is not changed.
-- Objects from migrations 014-022 are not touched.

begin;

-- 1. Remove the last-administrator protection.

drop trigger if exists protect_company_admin_presence_insert on public.profiles;
drop trigger if exists protect_company_admin_presence_update on public.profiles;
drop trigger if exists protect_company_admin_presence_delete on public.profiles;
drop function if exists public.company_admin_presence_after_insert();
drop function if exists public.company_admin_presence_after_update();
drop function if exists public.company_admin_presence_after_delete();
drop function if exists public.enforce_company_admin_presence(uuid[], uuid[], uuid[]);

-- 2. Restore the migration 010 policy.

drop policy if exists "Admins can update company employee profiles" on public.profiles;
drop policy if exists "Admins can view company profiles" on public.profiles;
drop policy if exists "Admins can manage company profiles" on public.profiles;

create policy "Admins can manage company profiles"
on public.profiles
for all
using (public.is_company_admin(company_id))
with check (public.is_company_admin(company_id));

-- 3. Restore the migration 009 function exactly, then its ACL in the original order
-- (PUBLIC, postgres, anon, authenticated, service_role).

create or replace function public.prevent_profile_security_field_changes()
returns trigger
language plpgsql
as $$
begin
  if auth.role() = 'service_role' then
    return new;
  end if;

  if old.id = auth.uid() then
    raise exception 'Users cannot change their own profile id, company_id, or role.';
  end if;

  if public.is_company_admin(old.company_id) then
    return new;
  end if;

  raise exception 'Only company administrators may change profile id, company_id, or role.';
end;
$$;

revoke all on function public.prevent_profile_security_field_changes() from public, postgres, anon, authenticated, service_role;
grant execute on function public.prevent_profile_security_field_changes() to public;
grant execute on function public.prevent_profile_security_field_changes() to postgres;
grant execute on function public.prevent_profile_security_field_changes() to anon, authenticated, service_role;

-- 4. Restore the original table privileges. Revoking at table level also removes the 023
-- column-level UPDATE grants.

revoke all on public.profiles from anon, authenticated, service_role;
grant all on public.profiles to anon;
grant all on public.profiles to authenticated;
grant all on public.profiles to service_role;

commit;
