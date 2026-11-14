-- ROLLBACK for migration 024_training_evidence_write_lockdown.sql. NOT a migration: run manually only,
-- for example: psql -v ON_ERROR_STOP=1 -f 024_training_evidence_write_lockdown.rollback.sql
--
-- WARNING: this rollback REOPENS security finding S1, the training-evidence write vulnerability:
--   * company admins can again insert, change and delete certificates, XP, mission progress,
--     daily missions, quiz and scenario answers and campaign participation for their company,
--     fabricating training evidence and certificate eligibility;
--   * employees can again insert their own quiz and scenario answer rows;
--   * anon and authenticated regain every table privilege on these seven tables (RLS gates them).
-- Use only to recover from a defect in 024, and reapply a corrected version promptly.
--
-- Restores exactly: the migration 002 admin policies on certificates, employee_xp, mission_progress
-- and daily_missions, the migration 007 admin and employee-insert policies on quiz_answers and
-- scenario_answers, the migration 013 admin policy on campaign_participants, and the INSERT,
-- UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER (and, on PostgreSQL 17+, MAINTAIN) privileges of
-- anon and authenticated on the seven tables. SELECT privileges, the service role, read policies,
-- the 022 restrictive policies and data are not touched.

begin;

-- 0. Refuse unless 024 is applied, so a mistaken run cannot duplicate or widen anything.

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'campaign_participants'
      and policyname = 'Admins can assign campaign participants'
  ) or exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'campaign_participants'
      and policyname = 'Admins can manage campaign participants'
  ) then
    raise exception 'rollback_024_refused: migration 024 is not applied';
  end if;
end $$;

-- 1. Remove the 024 policies.

drop policy if exists "Admins can read company quiz answers" on public.quiz_answers;
drop policy if exists "Admins can read company scenario answers" on public.scenario_answers;
drop policy if exists "Admins can assign campaign participants" on public.campaign_participants;

-- 2. Restore the original policies exactly.

create policy "Admins can manage certificates"
on public.certificates
for all
using (
  exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and p.company_id = certificates.company_id
      and p.role in ('admin','super_admin')
  )
)
with check (
  exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and p.company_id = certificates.company_id
      and p.role in ('admin','super_admin')
  )
);

create policy "Admins can manage employee XP"
on public.employee_xp
for all
using (
  exists (
    select 1 from public.profiles p
    join public.profiles emp on emp.id = employee_xp.employee_id
    where p.id = auth.uid()
      and p.company_id = emp.company_id
      and p.role in ('admin','super_admin')
  )
)
with check (
  exists (
    select 1 from public.profiles p
    join public.profiles emp on emp.id = employee_xp.employee_id
    where p.id = auth.uid()
      and p.company_id = emp.company_id
      and p.role in ('admin','super_admin')
  )
);

create policy "Admins can manage mission progress"
on public.mission_progress
for all
using (
  exists (
    select 1 from public.profiles p
    join public.daily_missions d on d.id = mission_progress.mission_id
    join public.campaigns c on c.id = d.campaign_id
    where p.id = auth.uid()
      and p.company_id = c.company_id
      and p.role in ('admin','super_admin')
  )
)
with check (
  exists (
    select 1 from public.profiles p
    join public.daily_missions d on d.id = mission_progress.mission_id
    join public.campaigns c on c.id = d.campaign_id
    where p.id = auth.uid()
      and p.company_id = c.company_id
      and p.role in ('admin','super_admin')
  )
);

create policy "Admins can manage company missions"
on public.daily_missions
for all
using (
  exists (
    select 1 from public.profiles p
    join public.campaigns c on c.id = daily_missions.campaign_id
    where p.id = auth.uid()
      and p.company_id = c.company_id
      and p.role in ('admin','super_admin')
  )
)
with check (
  exists (
    select 1 from public.profiles p
    join public.campaigns c on c.id = daily_missions.campaign_id
    where p.id = auth.uid()
      and p.company_id = c.company_id
      and p.role in ('admin','super_admin')
  )
);

create policy "Employees can insert own quiz answers"
on public.quiz_answers
for insert
with check (
  auth.uid() = employee_id
  and exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.company_id = quiz_answers.company_id
  )
  and is_correct = false
  and score = 0
);

create policy "Admins can manage company quiz answers"
on public.quiz_answers
for all
using (
  exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.company_id = quiz_answers.company_id
      and p.role in ('admin', 'super_admin')
  )
)
with check (
  exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.company_id = quiz_answers.company_id
      and p.role in ('admin', 'super_admin')
  )
);

create policy "Employees can insert own scenario answers"
on public.scenario_answers
for insert
with check (
  auth.uid() = employee_id
  and exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.company_id = scenario_answers.company_id
  )
  and is_correct = false
  and score = 0
);

create policy "Admins can manage company scenario answers"
on public.scenario_answers
for all
using (
  exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.company_id = scenario_answers.company_id
      and p.role in ('admin', 'super_admin')
  )
)
with check (
  exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.company_id = scenario_answers.company_id
      and p.role in ('admin', 'super_admin')
  )
);

create policy "Admins can manage campaign participants"
on public.campaign_participants
for all
using (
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
)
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

-- 3. Restore the original table privileges. Revoking INSERT at table level first also removes the
-- 024 column-level INSERT grant on campaign_participants.

revoke insert on public.campaign_participants from authenticated;

grant insert, update, delete, truncate, references, trigger on table
  public.certificates,
  public.employee_xp,
  public.mission_progress,
  public.daily_missions,
  public.quiz_answers,
  public.scenario_answers,
  public.campaign_participants
to anon, authenticated;

do $$
begin
  -- MAINTAIN exists from PostgreSQL 17.
  if current_setting('server_version_num')::integer >= 170000 then
    execute 'grant maintain on public.certificates, public.employee_xp, public.mission_progress, '
      || 'public.daily_missions, public.quiz_answers, public.scenario_answers, '
      || 'public.campaign_participants to anon, authenticated';
  end if;
end $$;

commit;
