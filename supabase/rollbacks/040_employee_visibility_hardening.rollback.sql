-- ROLLBACK for migration 040_employee_visibility_hardening.sql. NOT a migration: run manually only,
-- for example: psql -v ON_ERROR_STOP=1 -U postgres -f 040_employee_visibility_hardening.rollback.sql
--
-- WARNING: this restores the former employee data exposure. After it, every active company member can
-- again read PUBLISHED generated_content of every package type, every campaign and its modules,
-- quiz questions (with correct answers), scenarios (with correct responses) and flashcards, every
-- other employee's campaign participation, and every policy document row (extracted text, hashes,
-- storage paths) and, through Storage policy 027, the original document objects. It is not a routine
-- operational step and must never run automatically.
--
-- Drops only the seven policies and the helper public.is_campaign_participant(uuid) that migration
-- 040 created, and recreates the eight original policies verbatim (migrations 002, 004 and 013).
-- Unchanged: the restrictive "Active users only" policies, every administrator FOR ALL policy, the
-- campaign_participants INSERT policy (024), all grants, data, triggers and other functions.

begin;

-- 0. Refuse unless the database is exactly in the post-040 state.

do $$
declare
  c_expected constant text[] := array[
    'campaign_participants|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'campaign_participants|Admins can assign campaign participants|PERMISSIVE|authenticated|INSERT|<null>|ff99bfd719664974bf20f4267b4f007a',
    'campaign_participants|Admins can read company campaign participants|PERMISSIVE|authenticated|SELECT|92a3b7a1b56015fa275b4d18235ffc02|<null>',
    'campaign_participants|Employees can read their own campaign participation|PERMISSIVE|authenticated|SELECT|45168f2d5e5f2fb6a03b99529923741c|<null>',
    'campaigns|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'campaigns|Admins can manage company campaigns|PERMISSIVE|public|ALL|de8aa876f414e69319b8ef36da928ac0|de8aa876f414e69319b8ef36da928ac0',
    'campaigns|Participants can read their campaigns|PERMISSIVE|authenticated|SELECT|fcec7f86cd31e9dc9e806ad90546f7ae|<null>',
    'flashcards|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'flashcards|Admins can manage flashcards|PERMISSIVE|public|ALL|d3569f09347bf92282e61f633ff556dd|d3569f09347bf92282e61f633ff556dd',
    'flashcards|Participants can read active campaign flashcards|PERMISSIVE|authenticated|SELECT|412868c648d568cd07b175821bbed570|<null>',
    'generated_content|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'generated_content|Admins can read company generated content|PERMISSIVE|authenticated|SELECT|61b79dbb528167d3842bc81e766d9f8a|<null>',
    'learning_modules|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'learning_modules|Admins can manage learning modules|PERMISSIVE|public|ALL|1334ba327d85eaa93eee1587de5c5352|1334ba327d85eaa93eee1587de5c5352',
    'learning_modules|Participants can read published campaign modules|PERMISSIVE|authenticated|SELECT|4b93ee4ebd16b4d1c0f85920e9882eba|<null>',
    'policy_documents|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'policy_documents|Admins can read company policy documents|PERMISSIVE|authenticated|SELECT|61b79dbb528167d3842bc81e766d9f8a|<null>',
    'quiz_questions|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'quiz_questions|Admins can manage quiz questions|PERMISSIVE|public|ALL|b5d1e9a35bc9e9600cbd5c979813bf7e|b5d1e9a35bc9e9600cbd5c979813bf7e',
    'scenarios|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'scenarios|Admins can manage scenarios|PERMISSIVE|public|ALL|d42f3050b08db086b5361f4206dc41d4|d42f3050b08db086b5361f4206dc41d4'
  ];
  v_actual text[];
  v_fn oid := to_regprocedure('public.is_campaign_participant(uuid)');
begin
  select array_agg(x order by x) into v_actual from (
    select tablename || '|' || policyname || '|' || permissive || '|' || array_to_string(roles, ',') || '|' || cmd
        || '|' || coalesce(md5(qual), '<null>') || '|' || coalesce(md5(with_check), '<null>') as x
    from pg_catalog.pg_policies
    where schemaname = 'public'
      and tablename in ('campaign_participants', 'campaigns', 'flashcards', 'generated_content', 'learning_modules',
                        'policy_documents', 'quiz_questions', 'scenarios')
  ) s;
  if v_actual is distinct from (select array_agg(x order by x) from unnest(c_expected) x) then
    raise exception 'rollback_040_refused: the policies of the affected tables are not exactly the post-040 set';
  end if;
  if v_fn is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_fn and p.prosecdef and md5(replace(p.prosrc, chr(13), '')) = 'cfb462b07dee8c3362609fb99d41e272') then
    raise exception 'rollback_040_refused: public.is_campaign_participant is missing or not the migration 040 definition';
  end if;
  -- Only migration 040's policies may depend on the helper.
  if exists (select 1 from pg_catalog.pg_depend d
      where d.refobjid = v_fn and d.classid <> 'pg_catalog.pg_policy'::regclass and d.deptype <> 'i') then
    raise exception 'rollback_040_refused: an object other than a migration 040 policy depends on public.is_campaign_participant';
  end if;
end $$;

-- 1. Drop migration 040's policies, then its helper (no CASCADE).

drop policy "Admins can read company generated content" on public.generated_content;
drop policy "Participants can read their campaigns" on public.campaigns;
drop policy "Employees can read their own campaign participation" on public.campaign_participants;
drop policy "Admins can read company campaign participants" on public.campaign_participants;
drop policy "Participants can read published campaign modules" on public.learning_modules;
drop policy "Participants can read active campaign flashcards" on public.flashcards;
drop policy "Admins can read company policy documents" on public.policy_documents;

drop function public.is_campaign_participant(uuid);

-- 2. Recreate the original policies verbatim.

-- verbatim from 004_phase7h_ai_generation.sql
create policy "Users can read generated content in their company"
on public.generated_content
for select
using (
  (
    status = 'PUBLISHED'
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid()
        and p.company_id = generated_content.company_id
    )
  )
  or exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and p.company_id = generated_content.company_id
      and p.role in ('admin','super_admin')
  )
);

-- verbatim from 002_rls_policies.sql
create policy "Users can read company campaigns"
on public.campaigns
for select
using (
  exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and p.company_id = campaigns.company_id
  )
);

-- verbatim from 013_campaign_participant_company_scope.sql
create policy "Users can read their campaign participation"
on public.campaign_participants
for select
using (
  exists (
    select 1
    from public.profiles user_profile
    join public.campaigns c
      on c.id = campaign_participants.campaign_id
    join public.profiles participant_profile
      on participant_profile.id = campaign_participants.employee_id
    where user_profile.id = auth.uid()
      and user_profile.company_id = c.company_id
      and participant_profile.company_id = c.company_id
      and participant_profile.role = 'employee'
  )
);

-- verbatim from 002_rls_policies.sql
create policy "Users can view module details in their company"
on public.learning_modules
for select
using (
  exists (
    select 1 from public.profiles p
    join public.campaigns c on c.id = learning_modules.campaign_id
    where p.id = auth.uid() and p.company_id = c.company_id
  )
);

-- verbatim from 002_rls_policies.sql
create policy "Users can read company flashcards"
on public.flashcards
for select
using (
  exists (
    select 1 from public.profiles p
    join public.campaigns c on c.id = flashcards.campaign_id
    where p.id = auth.uid() and p.company_id = c.company_id
  )
);

-- verbatim from 002_rls_policies.sql
create policy "Users can read company quiz questions"
on public.quiz_questions
for select
using (
  exists (
    select 1 from public.profiles p
    join public.campaigns c on c.id = quiz_questions.campaign_id
    where p.id = auth.uid() and p.company_id = c.company_id
  )
);

-- verbatim from 002_rls_policies.sql
create policy "Users can read company scenarios"
on public.scenarios
for select
using (
  exists (
    select 1 from public.profiles p
    join public.campaigns c on c.id = scenarios.campaign_id
    where p.id = auth.uid() and p.company_id = c.company_id
  )
);

-- verbatim from 002_rls_policies.sql
create policy "Users can read policy documents in their company"
on public.policy_documents
for select
using (
  exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and p.company_id = policy_documents.company_id
  )
);

-- 3. Confirm the restored state is exactly the pre-040 set.

do $$
declare
  c_expected constant text[] := array[
    'campaign_participants|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'campaign_participants|Admins can assign campaign participants|PERMISSIVE|authenticated|INSERT|<null>|ff99bfd719664974bf20f4267b4f007a',
    'campaign_participants|Users can read their campaign participation|PERMISSIVE|public|SELECT|1a39c985bbb8ba73791c4766ef72092c|<null>',
    'campaigns|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'campaigns|Admins can manage company campaigns|PERMISSIVE|public|ALL|de8aa876f414e69319b8ef36da928ac0|de8aa876f414e69319b8ef36da928ac0',
    'campaigns|Users can read company campaigns|PERMISSIVE|public|SELECT|08c0a2738d4615b0062f924b6a4d3314|<null>',
    'flashcards|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'flashcards|Admins can manage flashcards|PERMISSIVE|public|ALL|d3569f09347bf92282e61f633ff556dd|d3569f09347bf92282e61f633ff556dd',
    'flashcards|Users can read company flashcards|PERMISSIVE|public|SELECT|183cd1be673631b74c01ee50f39a392f|<null>',
    'generated_content|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'generated_content|Users can read generated content in their company|PERMISSIVE|public|SELECT|d0fcfabc437605f04bb1c45a5a4183fa|<null>',
    'learning_modules|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'learning_modules|Admins can manage learning modules|PERMISSIVE|public|ALL|1334ba327d85eaa93eee1587de5c5352|1334ba327d85eaa93eee1587de5c5352',
    'learning_modules|Users can view module details in their company|PERMISSIVE|public|SELECT|1ade8031f7b81079b2b6205dec347026|<null>',
    'policy_documents|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'policy_documents|Users can read policy documents in their company|PERMISSIVE|public|SELECT|5d6060580e30a47b24f7829b1ef4de01|<null>',
    'quiz_questions|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'quiz_questions|Admins can manage quiz questions|PERMISSIVE|public|ALL|b5d1e9a35bc9e9600cbd5c979813bf7e|b5d1e9a35bc9e9600cbd5c979813bf7e',
    'quiz_questions|Users can read company quiz questions|PERMISSIVE|public|SELECT|682a9bea2d58615c602474b88fdd95ae|<null>',
    'scenarios|Active users only|RESTRICTIVE|authenticated|ALL|04127d7d41c83a65755245e46bca9182|04127d7d41c83a65755245e46bca9182',
    'scenarios|Admins can manage scenarios|PERMISSIVE|public|ALL|d42f3050b08db086b5361f4206dc41d4|d42f3050b08db086b5361f4206dc41d4',
    'scenarios|Users can read company scenarios|PERMISSIVE|public|SELECT|ee23b137ad9ea595a7894683a8ca17e3|<null>'
  ];
  v_actual text[];
begin
  select array_agg(x order by x) into v_actual from (
    select tablename || '|' || policyname || '|' || permissive || '|' || array_to_string(roles, ',') || '|' || cmd
        || '|' || coalesce(md5(qual), '<null>') || '|' || coalesce(md5(with_check), '<null>') as x
    from pg_catalog.pg_policies
    where schemaname = 'public'
      and tablename in ('campaign_participants', 'campaigns', 'flashcards', 'generated_content', 'learning_modules',
                        'policy_documents', 'quiz_questions', 'scenarios')
  ) s;
  if v_actual is distinct from (select array_agg(x order by x) from unnest(c_expected) x) then
    raise exception 'rollback_040_failed: the restored policies are not exactly the pre-040 set';
  end if;
  if to_regproc('public.is_campaign_participant') is not null then
    raise exception 'rollback_040_failed: public.is_campaign_participant still exists';
  end if;
end $$;

commit;
