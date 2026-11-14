-- Migration 024: Training-evidence write lockdown (security finding S1).
-- Company administrators could write certificates, XP, mission progress, daily missions, quiz and
-- scenario answers and campaign participation directly through the API, so they could fabricate
-- training evidence and certificate eligibility. Employees could insert their own answer rows.
--
-- After this migration:
--   * anon and authenticated have no INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER or
--     MAINTAIN privilege on these seven tables, except the campaign assignment grant below;
--   * every write to these tables goes through the service role (server-side services);
--   * company administrators can still assign employees to campaigns, inserting only
--     campaign_id and employee_id, so status, progress and dates always take their defaults;
--   * SELECT privileges and read policies are unchanged, except that admins keep read access to
--     quiz and scenario answers through new read-only policies (previously via FOR ALL);
--   * the 022 "Active users only" restrictive policies are unchanged.
-- The service role's privileges are unchanged. Rollback: supabase/rollbacks/024_*.rollback.sql.

-- 1. Remove the administrator FOR ALL write policies and the employee answer insert policies.

drop policy if exists "Admins can manage certificates" on public.certificates;
drop policy if exists "Admins can manage employee XP" on public.employee_xp;
drop policy if exists "Admins can manage mission progress" on public.mission_progress;
drop policy if exists "Admins can manage company missions" on public.daily_missions;
drop policy if exists "Admins can manage company quiz answers" on public.quiz_answers;
drop policy if exists "Employees can insert own quiz answers" on public.quiz_answers;
drop policy if exists "Admins can manage company scenario answers" on public.scenario_answers;
drop policy if exists "Employees can insert own scenario answers" on public.scenario_answers;
drop policy if exists "Admins can manage campaign participants" on public.campaign_participants;

-- 2. Administrators keep read access to their company's answers, which only FOR ALL granted.

drop policy if exists "Admins can read company quiz answers" on public.quiz_answers;
create policy "Admins can read company quiz answers"
on public.quiz_answers
for select
to authenticated
using (
  exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.company_id = quiz_answers.company_id
      and p.role in ('admin', 'super_admin')
  )
);

drop policy if exists "Admins can read company scenario answers" on public.scenario_answers;
create policy "Admins can read company scenario answers"
on public.scenario_answers
for select
to authenticated
using (
  exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.company_id = scenario_answers.company_id
      and p.role in ('admin', 'super_admin')
  )
);

-- 3. Campaign assignment: INSERT only, with the 013 company and employee-role checks.

drop policy if exists "Admins can assign campaign participants" on public.campaign_participants;
create policy "Admins can assign campaign participants"
on public.campaign_participants
for insert
to authenticated
with check (
  exists (
    select 1
    from public.profiles admin_profile
    join public.campaigns c
      on c.id = campaign_participants.campaign_id
    join public.profiles participant_profile
      on participant_profile.id = campaign_participants.employee_id
    where admin_profile.id = auth.uid()
      and admin_profile.company_id = c.company_id
      and admin_profile.role in ('admin', 'super_admin')
      and participant_profile.company_id = c.company_id
      and participant_profile.role = 'employee'
  )
);

-- 4. Privileges. Clients keep SELECT. The only client write left is the column-scoped campaign
-- assignment INSERT; ON CONFLICT DO NOTHING upserts need no UPDATE privilege.

revoke insert, update, delete, truncate, references, trigger on table
  public.certificates,
  public.employee_xp,
  public.mission_progress,
  public.daily_missions,
  public.quiz_answers,
  public.scenario_answers,
  public.campaign_participants
from anon, authenticated;

do $$
begin
  -- MAINTAIN exists from PostgreSQL 17.
  if current_setting('server_version_num')::integer >= 170000 then
    execute 'revoke maintain on public.certificates, public.employee_xp, public.mission_progress, '
      || 'public.daily_missions, public.quiz_answers, public.scenario_answers, '
      || 'public.campaign_participants from anon, authenticated';
  end if;
end $$;

grant insert (campaign_id, employee_id) on public.campaign_participants to authenticated;
