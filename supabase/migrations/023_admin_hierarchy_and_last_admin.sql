-- Migration 023: Administrator hierarchy and last-active-administrator protection.
-- Company administrators can no longer change profile id, company_id or role, insert or delete
-- profiles, or edit other administrators' profiles. Role management is a service-role operation.
-- Every company that still exists and has profiles keeps at least one active admin or super_admin
-- at every statement boundary: profiles cannot leave a company, and non-admin profiles cannot
-- enter one, if that would leave it without an active administrator. Deleting the company itself
-- and deleting its final profile (provisioning recovery) are allowed.
--
-- Authenticated users may update only the profile columns granted in section 3. A future profile
-- column that authenticated users must be able to update needs an explicit column grant there.

-- 1. id, company_id and role change only through the service role.

create or replace function public.prevent_profile_security_field_changes()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if auth.role() = 'service_role' then
    return new;
  end if;

  if new.id is not distinct from old.id
    and new.company_id is not distinct from old.company_id
    and new.role is not distinct from old.role then
    return new;
  end if;

  raise exception 'profile_identity_fields_protected';
end;
$$;

revoke all on function public.prevent_profile_security_field_changes() from public, anon, authenticated, service_role;

-- 2. Company administrators may read every company profile but update only employee profiles.
-- They may no longer insert or delete profiles. The self-view, self-update and "Active users
-- only" policies are unchanged.

drop policy if exists "Admins can manage company profiles" on public.profiles;

drop policy if exists "Admins can view company profiles" on public.profiles;

create policy "Admins can view company profiles"
on public.profiles
for select
to authenticated
using (public.is_company_admin(company_id));

drop policy if exists "Admins can update company employee profiles" on public.profiles;

create policy "Admins can update company employee profiles"
on public.profiles
for update
to authenticated
using (public.is_company_admin(company_id) and role = 'employee')
with check (public.is_company_admin(company_id) and role = 'employee');

-- 3. Privileges. Clients keep SELECT; authenticated keeps UPDATE on every column except id,
-- company_id and role. The service role keeps what provisioning, upserts and cleanup need.

revoke insert, update, delete, truncate, references, trigger on public.profiles from anon, authenticated;

do $$
begin
  -- MAINTAIN exists from PostgreSQL 17.
  if current_setting('server_version_num')::integer >= 170000 then
    execute 'revoke maintain on public.profiles from anon, authenticated';
  end if;
end $$;

grant update (
  email, first_name, last_name, job_title, department_id, employee_number, avatar_url,
  created_at, updated_at, deactivated_at, deactivated_by, deactivation_reason
) on public.profiles to authenticated;

revoke truncate, trigger on public.profiles from service_role;

-- 4. Last active administrator. After every INSERT, UPDATE or DELETE statement on profiles, each
-- company that an active admin or super_admin left, or that a non-admin profile entered, is
-- checked. Statement-level triggers see the statement's final state, including rows removed by
-- cascades from auth.users, regardless of row order. Plain triggers cannot be deferred.

-- p_deleted: companies an active administrator was deleted from.
-- p_left:    companies an active administrator stopped being one in (demotion, deactivation,
--            transfer). These are never allowed to end without an active administrator.
-- p_entered: companies a non-admin profile was inserted into or moved into.
create or replace function public.enforce_company_admin_presence(
  p_deleted uuid[],
  p_left uuid[],
  p_entered uuid[]
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_companies uuid[];
  v_company_id uuid;
begin
  -- A company whose row is gone is being deleted together with all of its profiles (the
  -- non-deferrable ON DELETE CASCADE foreign key), so it needs no check.
  select coalesce(pg_catalog.array_agg(s.company_id order by s.company_id), '{}')
  into v_companies
  from (
    select unnest(p_deleted) as company_id
    union
    select unnest(p_left)
    union
    select unnest(p_entered)
  ) s
  where s.company_id is not null
    and exists (select 1 from public.companies c where c.id = s.company_id);

  if pg_catalog.cardinality(v_companies) = 0 then
    return;
  end if;

  -- The checks must see transactions committed while this one waited for the locks.
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'last_admin_check_requires_read_committed';
  end if;

  -- Same lock as set_profile_active_state (migration 022), taken in ascending company order so
  -- concurrent multi-company statements cannot deadlock on these locks.
  foreach v_company_id in array v_companies loop
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('safetyxp.profile_state:' || v_company_id::text, 0));
  end loop;

  -- A company without an active administrator is valid only when it has no profiles left and
  -- was not left through an update; deleting a company's final profile is provisioning recovery.
  foreach v_company_id in array v_companies loop
    if not exists (
      select 1
      from public.profiles p
      where p.company_id = v_company_id
        and p.role in ('admin', 'super_admin')
        and p.deactivated_at is null
    ) and (
      exists (select 1 from public.profiles p where p.company_id = v_company_id)
      or v_company_id = any (p_left)
    ) then
      raise exception 'last_active_admin';
    end if;
  end loop;
end;
$$;

revoke all on function public.enforce_company_admin_presence(uuid[], uuid[], uuid[]) from public, anon, authenticated, service_role;

create or replace function public.company_admin_presence_after_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.enforce_company_admin_presence(
    '{}',
    '{}',
    (select pg_catalog.array_agg(distinct n.company_id)
     from new_rows n
     where not (n.role in ('admin', 'super_admin') and n.deactivated_at is null))
  );
  return null;
end;
$$;

-- Rows are matched by id. A row whose id changed matches nothing, so it is treated as leaving
-- its old company and entering its new one.
create or replace function public.company_admin_presence_after_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.enforce_company_admin_presence(
    '{}',
    (select pg_catalog.array_agg(distinct o.company_id)
     from old_rows o
     where o.role in ('admin', 'super_admin')
       and o.deactivated_at is null
       and not exists (
         select 1
         from new_rows n
         where n.id = o.id
           and n.company_id = o.company_id
           and n.role in ('admin', 'super_admin')
           and n.deactivated_at is null
       )),
    (select pg_catalog.array_agg(distinct n.company_id)
     from new_rows n
     where not (n.role in ('admin', 'super_admin') and n.deactivated_at is null)
       and not exists (select 1 from old_rows o where o.id = n.id and o.company_id = n.company_id))
  );
  return null;
end;
$$;

create or replace function public.company_admin_presence_after_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.enforce_company_admin_presence(
    (select pg_catalog.array_agg(distinct o.company_id)
     from old_rows o
     where o.role in ('admin', 'super_admin') and o.deactivated_at is null),
    '{}',
    '{}'
  );
  return null;
end;
$$;

revoke all on function public.company_admin_presence_after_insert() from public, anon, authenticated, service_role;
revoke all on function public.company_admin_presence_after_update() from public, anon, authenticated, service_role;
revoke all on function public.company_admin_presence_after_delete() from public, anon, authenticated, service_role;

drop trigger if exists protect_company_admin_presence_insert on public.profiles;

create trigger protect_company_admin_presence_insert
after insert on public.profiles
referencing new table as new_rows
for each statement
execute function public.company_admin_presence_after_insert();

drop trigger if exists protect_company_admin_presence_update on public.profiles;

create trigger protect_company_admin_presence_update
after update on public.profiles
referencing old table as old_rows new table as new_rows
for each statement
execute function public.company_admin_presence_after_update();

drop trigger if exists protect_company_admin_presence_delete on public.profiles;

create trigger protect_company_admin_presence_delete
after delete on public.profiles
referencing old table as old_rows
for each statement
execute function public.company_admin_presence_after_delete();

-- Existing companies without an active administrator are not changed here; they are reported
-- so they can be resolved explicitly.
do $$
declare
  v_count integer;
begin
  select count(*)
  into v_count
  from public.companies c
  where exists (select 1 from public.profiles p where p.company_id = c.id)
    and not exists (
      select 1 from public.profiles p
      where p.company_id = c.id and p.role in ('admin', 'super_admin') and p.deactivated_at is null
    );
  if v_count > 0 then
    raise notice 'migration 023: % existing company(ies) have profiles but no active administrator', v_count;
  end if;
end $$;
