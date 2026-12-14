-- Migration 040: Employee visibility hardening (Phase 10, Stage R10.3-1B).
--
-- Before this migration any active member of a company could read, directly through the API:
--   S1  every PUBLISHED generated_content row of every package type (migration 004);
--   S2  every campaign of the company, every campaign's learning modules, quiz questions, scenarios
--       and flashcards (drafts included), and every other employee's campaign participation row
--       (status and completion percentage) (migrations 002 and 013);
--   S3  quiz_questions.correct_answer and scenarios.correct_response (S2's quiz and scenario reads);
--   S4  every policy_documents row with extracted_text, text_sha256, storage_path and parser_versions
--       (migration 002), and therefore, through Storage policy 027, the original document object.
--
-- After this migration (policies only; no grant, table, trigger, function body or data changes):
--   S1  generated_content: company administrators only (public.is_company_admin, migration 022).
--   S2  a new helper public.is_campaign_participant(campaign) is true only for the caller's own
--       participation row in a campaign that is published, active, completed or archived (never
--       draft), with the caller's profile active and in the campaign's company. Participants read
--       their campaigns, only their own campaign_participants row, the campaigns' published learning
--       modules and active flashcards. Administrators keep their company-scoped access: their
--       existing FOR ALL policies are unchanged, and campaign_participants gets an explicit
--       administrator read policy (it had no other administrator read path).
--   S3  quiz_questions and scenarios have no employee read policy at all: questions and scenarios
--       will reach employees only through a server-side projection without answers (a later stage).
--       Administrators keep their FOR ALL policies; migration 024's answer-table write lockdown is
--       untouched.
--   S4  policy_documents: company administrators only. Storage policy 027 authorises a
--       policy-documents object only through a policy_documents row visible to the caller, so
--       employees can no longer read those objects either (the bucket and objects are unchanged).
-- The restrictive "Active users only" policies (022) stay on every table. service_role, which
-- bypasses RLS, and SECURITY DEFINER functions (for example migration 038's package review) are
-- unaffected. Rollback: supabase/rollbacks/040_employee_visibility_hardening.rollback.sql.

-- 0. Refuse unless the database is exactly in the audited (R10.3-1A) state.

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
  -- 0a. The migration chain: 037 lockdown, 038 package review and 039 privilege hardening.
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.review_generated_content(uuid, uuid, text, text, text, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '64d673c490bc2eb916ff1a04fdbefa64')
    or to_regprocedure('public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)') is null
    or to_regprocedure('public.set_generated_content_sha256()') is null
    or has_function_privilege('anon', 'public.set_generated_content_sha256()', 'EXECUTE')
    or has_table_privilege('authenticated', 'public.audit_logs', 'TRIGGER') then
    raise exception 'migration_040_refused: migrations 037, 038 and 039 are not installed';
  end if;

  -- 0b. The helpers this migration relies on are the migration 022 definitions.
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.is_company_admin(uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '77801bd4e5abdba2831cea0ec7d11052'
        and p.prosecdef and p.provolatile = 's' and p.proconfig = array['search_path=public']) then
    raise exception 'migration_040_refused: public.is_company_admin(uuid) is not the migration 022 definition';
  end if;
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.is_active_user()')
        and md5(replace(p.prosrc, chr(13), '')) = '2c225da6d3001b3e20582483794f60ab' and p.prosecdef) then
    raise exception 'migration_040_refused: public.is_active_user() is not the migration 022 definition';
  end if;
  if not has_function_privilege('authenticated', 'public.is_company_admin(uuid)', 'EXECUTE') then
    raise exception 'migration_040_refused: authenticated cannot execute public.is_company_admin(uuid)';
  end if;

  -- 0c. The helper this migration creates does not exist yet.
  if to_regproc('public.is_campaign_participant') is not null then
    raise exception 'migration_040_refused: public.is_campaign_participant already exists';
  end if;

  -- 0d. The complete policy set of the eight tables is exactly the audited one (names, roles,
  -- commands, permissive/restrictive and the md5 of each expression): nothing unexpected exists.
  select array_agg(x order by x) into v_actual from (
    select tablename || '|' || policyname || '|' || permissive || '|' || array_to_string(roles, ',') || '|' || cmd
        || '|' || coalesce(md5(qual), '<null>') || '|' || coalesce(md5(with_check), '<null>') as x
    from pg_catalog.pg_policies
    where schemaname = 'public'
      and tablename in ('campaign_participants', 'campaigns', 'flashcards', 'generated_content', 'learning_modules',
                        'policy_documents', 'quiz_questions', 'scenarios')
  ) s;
  if v_actual is distinct from (select array_agg(x order by x) from unnest(c_expected) x) then
    raise exception 'migration_040_refused: the policies of the affected tables are not exactly the audited set';
  end if;

  -- 0e. RLS is enabled on all eight tables (and not forced: table owners keep their access).
  if (select count(*) from pg_catalog.pg_class c
      where c.oid in ('public.campaign_participants'::regclass, 'public.campaigns'::regclass, 'public.flashcards'::regclass,
                      'public.generated_content'::regclass, 'public.learning_modules'::regclass, 'public.policy_documents'::regclass,
                      'public.quiz_questions'::regclass, 'public.scenarios'::regclass)
        and c.relrowsecurity and not c.relforcerowsecurity) <> 8 then
    raise exception 'migration_040_refused: row level security is not enabled as expected on the affected tables';
  end if;
end $$;

-- 1. The participant helper. SECURITY DEFINER (owner postgres) so it reads campaign_participants,
-- campaigns and profiles without re-entering their policies (no policy recursion). It returns only a
-- boolean about the caller's own participation.

create function public.is_campaign_participant(p_campaign_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
    from public.campaign_participants cp
    join public.campaigns c on c.id = cp.campaign_id
    join public.profiles p on p.id = cp.employee_id
    where cp.campaign_id = p_campaign_id
      and cp.employee_id = auth.uid()
      and p.deactivated_at is null
      and p.company_id = c.company_id
      and c.status in ('published', 'active', 'completed', 'archived')
  );
$fn$;

revoke all on function public.is_campaign_participant(uuid) from public, anon, authenticated, service_role;
grant execute on function public.is_campaign_participant(uuid) to authenticated;

comment on function public.is_campaign_participant(uuid) is
  'Migration 040: true when the caller (auth.uid()) is an active participant, in the campaign''s company, of a '
  'published, active, completed or archived campaign. Used by employee read policies only.';

-- 2. S1: generated_content is readable by company administrators only.

drop policy "Users can read generated content in their company" on public.generated_content;

create policy "Admins can read company generated content"
on public.generated_content
for select
to authenticated
using (public.is_company_admin(company_id));

-- 3. S2: campaigns and participation, participant-scoped.

drop policy "Users can read company campaigns" on public.campaigns;

create policy "Participants can read their campaigns"
on public.campaigns
for select
to authenticated
using (public.is_campaign_participant(id));

drop policy "Users can read their campaign participation" on public.campaign_participants;

create policy "Employees can read their own campaign participation"
on public.campaign_participants
for select
to authenticated
using (employee_id = auth.uid() and public.is_campaign_participant(campaign_id));

create policy "Admins can read company campaign participants"
on public.campaign_participants
for select
to authenticated
using (
  exists (
    select 1
    from public.campaigns c
    where c.id = campaign_participants.campaign_id
      and public.is_company_admin(c.company_id)
  )
);

drop policy "Users can view module details in their company" on public.learning_modules;

create policy "Participants can read published campaign modules"
on public.learning_modules
for select
to authenticated
using (status = 'published' and public.is_campaign_participant(campaign_id));

drop policy "Users can read company flashcards" on public.flashcards;

create policy "Participants can read active campaign flashcards"
on public.flashcards
for select
to authenticated
using (status = 'active' and public.is_campaign_participant(campaign_id));

-- 4. S3: no direct employee read of quiz questions or scenarios (administrators keep FOR ALL).

drop policy "Users can read company quiz questions" on public.quiz_questions;

drop policy "Users can read company scenarios" on public.scenarios;

-- 5. S4: policy documents are readable by company administrators only.

drop policy "Users can read policy documents in their company" on public.policy_documents;

create policy "Admins can read company policy documents"
on public.policy_documents
for select
to authenticated
using (public.is_company_admin(company_id));

-- 6. Confirm the result.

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
    raise exception 'migration_040_failed: the resulting policies are not exactly the approved set';
  end if;

  if v_fn is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_fn and p.prosecdef and p.provolatile = 's' and p.prorettype = 'boolean'::regtype
        and md5(replace(p.prosrc, chr(13), '')) = 'cfb462b07dee8c3362609fb99d41e272'
        and p.proconfig = array['search_path=""'] and p.proowner = 'postgres'::regrole) then
    raise exception 'migration_040_failed: public.is_campaign_participant is not a stable SECURITY DEFINER function with an empty search_path owned by postgres';
  end if;
  if (select coalesce(string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1), '')
      from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a where p.oid = v_fn and a.grantee <> p.proowner) <> 'authenticated:EXECUTE' then
    raise exception 'migration_040_failed: public.is_campaign_participant is executable by a role other than authenticated';
  end if;
end $$;
