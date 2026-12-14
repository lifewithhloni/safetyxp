-- Migration 042: Approved AI package materialisation into a draft campaign (Phase 10, Stage R10.3-2D.3).
--
-- An APPROVED AI generation package (migration 038: one job, nine generated_content rows) becomes
-- eligible for campaign use. An administrator copies ("materialises") its four employee-facing
-- content types into one DRAFT campaign of the same company:
--
--   lessons        -> public.learning_modules  (status 'draft', as every module the application creates)
--   quiz_questions -> public.quiz_questions    (status 'active', the table default)
--   scenarios      -> public.scenarios         (status 'active')
--   flashcards     -> public.flashcards        (status 'active')
--
-- The internal types (summary, analysis, learning_objectives, key_rules, grounding) are never copied.
-- Nothing becomes visible to employees: migration 040's is_campaign_participant is false for every
-- draft campaign, and publication is a later stage (R10.3-2D.4). generated_content is not changed at
-- all (migrations 018/020 keep it immutable and undeletable).
--
-- Owner decisions (R10.3-2D.3): one AI package per campaign, manual content allowed beside it;
-- AI-materialised content cannot be edited once its campaign has left draft. Draft-stage editing of
-- the copied CONTENT is not restricted here; the provenance itself never changes.
--
-- 1. Provenance. learning_modules, quiz_questions, scenarios and flashcards gain
--    source_generated_content_id (FK generated_content, ON DELETE RESTRICT) and source_item_id (the
--    item's "id" inside that row's content.data array). Both NULL = manual content (every existing
--    row); both set = AI-materialised. The full source references stay recoverable through the link.
-- 2. One package per campaign. public.campaign_ai_packages, primary key campaign_id: the database,
--    not the application, refuses a second package. A repeated request for the same package and
--    campaign returns the original result (created = false) and writes nothing.
-- 3. public.materialize_ai_generation_package(actor, company, job, campaign): SECURITY DEFINER, empty
--    search_path, service_role only, one transaction. Lock order (deadlock-free with 038 and 041):
--      actor profile FOR SHARE -> job FOR SHARE -> its content rows FOR SHARE (id order) ->
--      policy FOR SHARE -> campaign FOR UPDATE.
--    The job lock conflicts with 038's job FOR UPDATE, so a decision in progress finishes first;
--    APPROVED is terminal (038 refuses decided jobs, 037 disables per-row review), so the package
--    cannot change afterwards. The document row is not locked (041's serialisation boundary is left
--    alone); 038 takes job before policy, as here.
-- 4. Guards (transaction-marker pattern of migrations 018/020). Rows carrying provenance can only be
--    inserted while the materialisation marker is set; provenance and campaign_id of such rows never
--    change; a manual row can never gain provenance; once the campaign is not draft, AI rows cannot
--    be updated (except a status-only change under the reserved safetyxp.campaign_lifecycle marker,
--    which no function sets yet: R10.3-2D.4) or deleted; a campaign holding an AI package cannot be
--    deleted or returned to draft once it left draft; TRUNCATE is refused while AI content exists.
--    Manual rows and draft campaigns behave exactly as before.
--
-- RLS, tenant isolation, the employee policies (040) and the evidence lockdown (024) are unchanged.
-- Rollback: supabase/rollbacks/042_ai_package_campaign_materialization.rollback.sql.

-- 0. Preconditions.

do $$
declare
  v_review oid := to_regprocedure('public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)');
  v_participant oid := to_regprocedure('public.is_campaign_participant(uuid)');
  v_admit oid := to_regprocedure('public.admit_ai_generation_job(uuid, uuid, uuid, uuid, uuid, boolean, text, smallint)');
  v_check text;
begin
  -- 0a. Migration 038 exactly as accepted (its job FOR UPDATE is what materialisation waits for).
  if v_review is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_review
        and md5(replace(p.prosrc, chr(13), '')) = '46d83941f48ec3780c440bc24ee0194b'
        and p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_042_refused: review_ai_generation_package is missing or is not the migration 038 implementation';
  end if;

  -- 0b. Migration 040 exactly as accepted (draft campaigns stay invisible to employees).
  if v_participant is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_participant
        and md5(replace(p.prosrc, chr(13), '')) = 'cfb462b07dee8c3362609fb99d41e272'
        and p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_042_refused: is_campaign_participant is missing or is not the migration 040 implementation';
  end if;
  if (select count(*) from pg_catalog.pg_policies pol
      where pol.schemaname = 'public'
        and (pol.tablename, pol.policyname) in (
          ('learning_modules', 'Participants can read published campaign modules'),
          ('flashcards', 'Participants can read active campaign flashcards'),
          ('campaigns', 'Participants can read their campaigns'),
          ('generated_content', 'Admins can read company generated content'))) <> 4 then
    raise exception 'migration_042_refused: the migration 040 employee visibility policies are not installed';
  end if;

  -- 0c. Migration 041 exactly as accepted (deployed together with its application code; unchanged here).
  if v_admit is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_admit
        and md5(replace(p.prosrc, chr(13), '')) = 'ee682d7a07ac0431c38b832a5edac2ea'
        and p.prosecdef
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_042_refused: admit_ai_generation_job is missing or is not the migration 041 implementation';
  end if;

  -- 0d. The generated_content immutability and delete guards (018/020) the source relies on.
  if (select count(*) from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.generated_content'::regclass
        and t.tgname in ('prevent_generated_content_identity_changes', 'guard_generated_content_delete')
        and t.tgenabled = 'O') <> 2 then
    raise exception 'migration_042_refused: a generated_content immutability or delete guard is missing or disabled';
  end if;

  -- 0e. The status sets this migration relies on (001).
  select pg_catalog.pg_get_constraintdef(c.oid) into v_check
  from pg_catalog.pg_constraint c
  where c.conrelid = 'public.campaigns'::regclass and c.conname = 'campaigns_status_check';
  if v_check is null or v_check not like '%''draft''%' then
    raise exception 'migration_042_refused: campaigns_status_check does not include draft';
  end if;
  select pg_catalog.pg_get_constraintdef(c.oid) into v_check
  from pg_catalog.pg_constraint c
  where c.conrelid = 'public.learning_modules'::regclass and c.conname = 'learning_modules_status_check';
  if v_check is null or v_check not like '%''draft''%' then
    raise exception 'migration_042_refused: learning_modules_status_check does not include draft';
  end if;

  -- 0f. Nothing from this migration exists yet, and no other function uses its markers.
  if to_regclass('public.campaign_ai_packages') is not null
    or to_regprocedure('public.materialize_ai_generation_package(uuid, uuid, uuid, uuid)') is not null
    or exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid in ('public.learning_modules'::regclass, 'public.quiz_questions'::regclass,
                           'public.scenarios'::regclass, 'public.flashcards'::regclass)
        and a.attname in ('source_generated_content_id', 'source_item_id') and not a.attisdropped) then
    raise exception 'migration_042_refused: an object of migration 042 already exists';
  end if;
  if exists (select 1 from pg_catalog.pg_proc p
      where p.prosrc like '%safetyxp.ai_materialization%' or p.prosrc like '%safetyxp.campaign_lifecycle%') then
    raise exception 'migration_042_refused: another function uses a migration 042 marker';
  end if;
end;
$$;

-- 1. Provenance columns (nullable: every existing row is manual content).

alter table public.learning_modules
  add column source_generated_content_id uuid references public.generated_content(id) on delete restrict,
  add column source_item_id text;
alter table public.quiz_questions
  add column source_generated_content_id uuid references public.generated_content(id) on delete restrict,
  add column source_item_id text;
alter table public.scenarios
  add column source_generated_content_id uuid references public.generated_content(id) on delete restrict,
  add column source_item_id text;
alter table public.flashcards
  add column source_generated_content_id uuid references public.generated_content(id) on delete restrict,
  add column source_item_id text;

alter table public.learning_modules add constraint learning_modules_ai_provenance_check check (
  (source_generated_content_id is null and source_item_id is null)
  or (source_generated_content_id is not null and source_item_id is not null
      and pg_catalog.length(source_item_id) between 1 and 200));
alter table public.quiz_questions add constraint quiz_questions_ai_provenance_check check (
  (source_generated_content_id is null and source_item_id is null)
  or (source_generated_content_id is not null and source_item_id is not null
      and pg_catalog.length(source_item_id) between 1 and 200));
alter table public.scenarios add constraint scenarios_ai_provenance_check check (
  (source_generated_content_id is null and source_item_id is null)
  or (source_generated_content_id is not null and source_item_id is not null
      and pg_catalog.length(source_item_id) between 1 and 200));
alter table public.flashcards add constraint flashcards_ai_provenance_check check (
  (source_generated_content_id is null and source_item_id is null)
  or (source_generated_content_id is not null and source_item_id is not null
      and pg_catalog.length(source_item_id) between 1 and 200));

-- One copy of an item per campaign (backstop for the package record below).
create unique index idx_learning_modules_ai_item
  on public.learning_modules (campaign_id, source_generated_content_id, source_item_id)
  where source_generated_content_id is not null;
create unique index idx_quiz_questions_ai_item
  on public.quiz_questions (campaign_id, source_generated_content_id, source_item_id)
  where source_generated_content_id is not null;
create unique index idx_scenarios_ai_item
  on public.scenarios (campaign_id, source_generated_content_id, source_item_id)
  where source_generated_content_id is not null;
create unique index idx_flashcards_ai_item
  on public.flashcards (campaign_id, source_generated_content_id, source_item_id)
  where source_generated_content_id is not null;

-- 2. The materialisation record: at most one AI package per campaign (primary key campaign_id).

create table public.campaign_ai_packages (
  campaign_id uuid primary key references public.campaigns(id) on delete cascade,
  company_id uuid not null references public.companies(id) on delete cascade,
  ai_generation_job_id uuid not null references public.ai_generation_jobs(id) on delete restrict,
  materialized_by uuid references public.profiles(id) on delete set null,
  materialized_at timestamptz not null default pg_catalog.now(),
  lesson_count integer not null check (lesson_count > 0),
  quiz_question_count integer not null check (quiz_question_count > 0),
  scenario_count integer not null check (scenario_count > 0),
  flashcard_count integer not null check (flashcard_count > 0)
);

create index idx_campaign_ai_packages_job on public.campaign_ai_packages (ai_generation_job_id);
create index idx_campaign_ai_packages_company on public.campaign_ai_packages (company_id);

comment on table public.campaign_ai_packages is
  'Migration 042: the one AI generation package materialised into a campaign. Written only by '
  'materialize_ai_generation_package; readable by the company''s active administrators.';

alter table public.campaign_ai_packages enable row level security;

create policy "Active users only" on public.campaign_ai_packages as restrictive for all to authenticated
  using ((select public.is_active_user())) with check ((select public.is_active_user()));

create policy "Admins can read company campaign AI packages" on public.campaign_ai_packages
  for select to authenticated
  using (public.is_company_admin(company_id));

-- Writes happen only inside the SECURITY DEFINER function (owner); no client or service_role writes.
revoke all on table public.campaign_ai_packages from public, anon, authenticated, service_role;
grant select on table public.campaign_ai_packages to authenticated, service_role;

-- 3. A non-empty JSON string (internal helper of the materialisation function).

create function public.ai_package_item_text_ok(p_value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $fn$
  select coalesce(pg_catalog.jsonb_typeof(p_value) = 'string' and pg_catalog.btrim(p_value #>> '{}') <> '', false);
$fn$;

-- An integral JSON number in [p_min, p_max] (internal helper).
create function public.ai_package_item_int_ok(p_value jsonb, p_min integer, p_max integer)
returns boolean
language plpgsql
immutable
set search_path = ''
as $fn$
declare
  v_number numeric;
begin
  if pg_catalog.jsonb_typeof(p_value) is distinct from 'number' then
    return false;
  end if;
  v_number := (p_value #>> '{}')::numeric;
  return v_number = pg_catalog.trunc(v_number) and v_number >= p_min and v_number <= p_max;
end;
$fn$;

-- A source reference object (sourceReferenceSchema) with a non-empty sourceReference (internal helper).
create function public.ai_package_item_reference_ok(p_value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $fn$
  select coalesce(
    pg_catalog.jsonb_typeof(p_value) = 'object'
    and public.ai_package_item_text_ok(p_value -> 'sourceDocumentId')
    and public.ai_package_item_text_ok(p_value -> 'sourceSection')
    and public.ai_package_item_text_ok(p_value -> 'sourceExcerpt')
    and public.ai_package_item_text_ok(p_value -> 'sourceReference'),
    false);
$fn$;

-- A JSON array of at least two non-empty strings that contains p_answer (internal helper).
create function public.ai_package_item_options_ok(p_options jsonb, p_answer jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $fn$
  select coalesce(
    pg_catalog.jsonb_typeof(p_options) = 'array'
    and pg_catalog.jsonb_array_length(p_options) >= 2
    and (select bool_and(public.ai_package_item_text_ok(o)) from pg_catalog.jsonb_array_elements(p_options) o)
    and public.ai_package_item_text_ok(p_answer)
    and p_options @> pg_catalog.jsonb_build_array(p_answer),
    false);
$fn$;

revoke all on function public.ai_package_item_text_ok(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.ai_package_item_int_ok(jsonb, integer, integer) from public, anon, authenticated, service_role;
revoke all on function public.ai_package_item_reference_ok(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.ai_package_item_options_ok(jsonb, jsonb) from public, anon, authenticated, service_role;

-- 4. The materialisation.

create function public.materialize_ai_generation_package(
  p_actor_id uuid,
  p_company_id uuid,
  p_job_id uuid,
  p_campaign_id uuid
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  c_types constant text[] := array[
    'summary', 'analysis', 'learning_objectives', 'lessons', 'quiz_questions',
    'scenarios', 'flashcards', 'key_rules', 'grounding'
  ];
  v_actor_role text;
  v_actor_company_id uuid;
  v_actor_deactivated_at timestamptz;
  v_job public.ai_generation_jobs%rowtype;
  v_count integer;
  v_distinct integer;
  v_types_ok boolean;
  v_links_ok boolean;
  v_status_ok boolean;
  v_hashes_ok boolean;
  v_provenance_ok boolean;
  v_policy_found boolean;
  v_policy_company_id uuid;
  v_policy_status text;
  v_campaign_status text;
  v_campaign_policy_id uuid;
  v_existing public.campaign_ai_packages%rowtype;
  v_lessons_id uuid;
  v_quiz_id uuid;
  v_scenarios_id uuid;
  v_flashcards_id uuid;
  v_lessons jsonb;
  v_quiz jsonb;
  v_scenarios jsonb;
  v_flashcards jsonb;
  v_item jsonb;
  v_lesson_count integer;
  v_quiz_count integer;
  v_scenario_count integer;
  v_flashcard_count integer;
begin
  -- 1. Input validation. Nothing is read or locked before these pass.
  if p_actor_id is null or p_company_id is null or p_job_id is null or p_campaign_id is null then
    raise exception 'invalid_request';
  end if;

  -- 2. Actor: an active admin or super_admin of exactly this company (FOR SHARE, as in 038 and 041).
  select p.role, p.company_id, p.deactivated_at
  into v_actor_role, v_actor_company_id, v_actor_deactivated_at
  from public.profiles p
  where p.id = p_actor_id
  for share;

  if not found
    or v_actor_company_id is distinct from p_company_id
    or v_actor_deactivated_at is not null
    or coalesce(v_actor_role, '') not in ('admin', 'super_admin') then
    raise exception 'forbidden';
  end if;

  -- 3. Job, scoped to the actor's company: missing and cross-company jobs are indistinguishable.
  -- FOR SHARE waits for a 038 decision in progress (job FOR UPDATE) and blocks a new one until commit.
  select j.* into v_job
  from public.ai_generation_jobs j
  where j.id = p_job_id
    and j.company_id = p_company_id
  for share;

  if not found then
    raise exception 'not_found';
  end if;

  -- 4. The job's content rows, locked in id order (job_id NULL rows are never members).
  perform 1
  from public.generated_content gc
  where gc.job_id = v_job.id
  order by gc.id
  for share;

  -- 5. Policy (FOR SHARE: its status cannot change before commit).
  select true, po.company_id, po.status
  into v_policy_found, v_policy_company_id, v_policy_status
  from public.policies po
  where po.id = v_job.policy_id
  for share;
  v_policy_found := coalesce(v_policy_found, false);

  -- 6. Campaign, scoped to the actor's company (FOR UPDATE: serialises materialisations into it).
  select c.status, c.policy_id
  into v_campaign_status, v_campaign_policy_id
  from public.campaigns c
  where c.id = p_campaign_id
    and c.company_id = p_company_id
  for update;

  if not found then
    raise exception 'campaign_not_found';
  end if;

  -- 7. Idempotency: the campaign's package record decides before any state check, so a retry after
  -- a committed materialisation (timeout, double submit) returns the original result.
  select * into v_existing
  from public.campaign_ai_packages cap
  where cap.campaign_id = p_campaign_id;

  if found then
    if v_existing.ai_generation_job_id = v_job.id then
      return pg_catalog.jsonb_build_object(
        'campaignId', p_campaign_id,
        'jobId', v_job.id,
        'created', false,
        'lessons', v_existing.lesson_count,
        'quizQuestions', v_existing.quiz_question_count,
        'scenarios', v_existing.scenario_count,
        'flashcards', v_existing.flashcard_count
      );
    end if;
    raise exception 'campaign_has_ai_package';
  end if;

  -- 8. Only an APPROVED package (never pending, failed, cancelled, rejected or legacy PUBLISHED).
  if v_job.status is distinct from 'APPROVED' then
    raise exception 'package_not_approved';
  end if;

  -- 9. The package: exactly the nine types, linked to the job's company, policy and document, every
  -- row APPROVED, every stored hash recomputed from the locked content.
  select
    pg_catalog.count(*)::integer,
    pg_catalog.count(distinct gc.content_type)::integer,
    coalesce(bool_and(coalesce(gc.content_type = any (c_types), false)), false),
    coalesce(bool_and(coalesce(
      gc.company_id = v_job.company_id
      and gc.policy_id = v_job.policy_id
      and gc.source_document_id = v_job.policy_document_id, false)), false),
    coalesce(bool_and(coalesce(gc.status = 'APPROVED', false)), false),
    coalesce(bool_and(coalesce(
      gc.content_sha256 ~ '^[0-9a-f]{64}$'
      and gc.content_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(gc.content::text, 'UTF8')), 'hex'),
      false)), false)
  into v_count, v_distinct, v_types_ok, v_links_ok, v_status_ok, v_hashes_ok
  from public.generated_content gc
  where gc.job_id = v_job.id;

  if v_count <> 9 or v_distinct <> 9 or not v_types_ok or not v_links_ok then
    raise exception 'package_invalid';
  end if;
  if not v_status_ok then
    raise exception 'package_not_approved';
  end if;
  if not v_hashes_ok then
    raise exception 'content_changed';
  end if;

  -- 10. Source pin (034) and provenance (2E.4): every row's envelope carries exactly the job's pin.
  if v_job.source_text_sha256 is null or v_job.source_extraction_version is null
    or v_job.source_text_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'source_pin_missing';
  end if;

  select coalesce(bool_and(coalesce(
    pg_catalog.jsonb_typeof(gc.content) = 'object'
    and pg_catalog.jsonb_typeof(gc.content -> 'source_text_sha256') = 'string'
    and (gc.content ->> 'source_text_sha256') = v_job.source_text_sha256
    and pg_catalog.jsonb_typeof(gc.content -> 'source_extraction_version') = 'number'
    and (gc.content -> 'source_extraction_version') = pg_catalog.to_jsonb(v_job.source_extraction_version::integer),
    false)), false)
  into v_provenance_ok
  from public.generated_content gc
  where gc.job_id = v_job.id;

  if not v_provenance_ok then
    raise exception 'provenance_mismatch';
  end if;

  -- 11. Policy lifecycle: draft and active (as 038's approval); archived and anything else refused.
  if not v_policy_found or v_policy_company_id is distinct from v_job.company_id then
    raise exception 'policy_unavailable';
  end if;
  if v_policy_status is null or v_policy_status not in ('draft', 'active') then
    raise exception 'policy_archived';
  end if;

  -- 12. Campaign: draft only, and this policy's or no policy's.
  if v_campaign_status is distinct from 'draft' then
    raise exception 'campaign_not_draft';
  end if;
  if v_campaign_policy_id is not null and v_campaign_policy_id is distinct from v_job.policy_id then
    raise exception 'campaign_policy_mismatch';
  end if;

  -- 13. The four employee-facing payloads, validated against the generation schemas (ai-schemas.ts).
  -- Malformed content is refused as a whole: nothing is skipped and no default is substituted.
  select gc.id, gc.content -> 'data' into v_lessons_id, v_lessons
  from public.generated_content gc where gc.job_id = v_job.id and gc.content_type = 'lessons';
  select gc.id, gc.content -> 'data' into v_quiz_id, v_quiz
  from public.generated_content gc where gc.job_id = v_job.id and gc.content_type = 'quiz_questions';
  select gc.id, gc.content -> 'data' into v_scenarios_id, v_scenarios
  from public.generated_content gc where gc.job_id = v_job.id and gc.content_type = 'scenarios';
  select gc.id, gc.content -> 'data' into v_flashcards_id, v_flashcards
  from public.generated_content gc where gc.job_id = v_job.id and gc.content_type = 'flashcards';

  if pg_catalog.jsonb_typeof(v_lessons) is distinct from 'array' or pg_catalog.jsonb_array_length(v_lessons) = 0
    or pg_catalog.jsonb_typeof(v_quiz) is distinct from 'array' or pg_catalog.jsonb_array_length(v_quiz) = 0
    or pg_catalog.jsonb_typeof(v_scenarios) is distinct from 'array' or pg_catalog.jsonb_array_length(v_scenarios) = 0
    or pg_catalog.jsonb_typeof(v_flashcards) is distinct from 'array' or pg_catalog.jsonb_array_length(v_flashcards) = 0 then
    raise exception 'package_content_invalid';
  end if;

  -- lessonSchema
  for v_item in select e.value from pg_catalog.jsonb_array_elements(v_lessons) e loop
    if not (pg_catalog.jsonb_typeof(v_item) = 'object'
      and public.ai_package_item_text_ok(v_item -> 'id')
      and pg_catalog.length(v_item ->> 'id') <= 200
      and public.ai_package_item_text_ok(v_item -> 'title')
      and public.ai_package_item_text_ok(v_item -> 'description')
      and public.ai_package_item_text_ok(v_item -> 'content')
      and public.ai_package_item_int_ok(v_item -> 'estimatedMinutes', 5, 15)
      and public.ai_package_item_int_ok(v_item -> 'order', 1, 2147483647)
      and pg_catalog.jsonb_typeof(v_item -> 'sourceReferences') = 'array'
      and pg_catalog.jsonb_array_length(v_item -> 'sourceReferences') >= 1
      and (select bool_and(public.ai_package_item_reference_ok(r)) from pg_catalog.jsonb_array_elements(v_item -> 'sourceReferences') r)) then
      raise exception 'package_content_invalid';
    end if;
  end loop;

  -- quizQuestionSchema: correctAnswer must be one of the options.
  for v_item in select e.value from pg_catalog.jsonb_array_elements(v_quiz) e loop
    if not (pg_catalog.jsonb_typeof(v_item) = 'object'
      and public.ai_package_item_text_ok(v_item -> 'id')
      and pg_catalog.length(v_item ->> 'id') <= 200
      and public.ai_package_item_text_ok(v_item -> 'question')
      and public.ai_package_item_text_ok(v_item -> 'explanation')
      and coalesce(v_item ->> 'difficulty', '') in ('Easy', 'Medium', 'Hard')
      and public.ai_package_item_int_ok(v_item -> 'xpReward', 1, 100)
      and public.ai_package_item_reference_ok(v_item -> 'sourceReference')) then
      raise exception 'package_content_invalid';
    end if;
    if not public.ai_package_item_options_ok(v_item -> 'options', v_item -> 'correctAnswer') then
      raise exception 'quiz_answer_invalid';
    end if;
  end loop;

  -- scenarioSchema: correctResponse must be one of the options.
  for v_item in select e.value from pg_catalog.jsonb_array_elements(v_scenarios) e loop
    if not (pg_catalog.jsonb_typeof(v_item) = 'object'
      and public.ai_package_item_text_ok(v_item -> 'id')
      and pg_catalog.length(v_item ->> 'id') <= 200
      and public.ai_package_item_text_ok(v_item -> 'title')
      and public.ai_package_item_text_ok(v_item -> 'situation')
      and public.ai_package_item_text_ok(v_item -> 'explanation')
      and public.ai_package_item_text_ok(v_item -> 'learningObjective')
      and public.ai_package_item_int_ok(v_item -> 'xpReward', 1, 200)
      and public.ai_package_item_reference_ok(v_item -> 'sourceReference')) then
      raise exception 'package_content_invalid';
    end if;
    if not public.ai_package_item_options_ok(v_item -> 'options', v_item -> 'correctResponse') then
      raise exception 'scenario_response_invalid';
    end if;
  end loop;

  -- flashcardSchema
  for v_item in select e.value from pg_catalog.jsonb_array_elements(v_flashcards) e loop
    if not (pg_catalog.jsonb_typeof(v_item) = 'object'
      and public.ai_package_item_text_ok(v_item -> 'id')
      and pg_catalog.length(v_item ->> 'id') <= 200
      and public.ai_package_item_text_ok(v_item -> 'front')
      and public.ai_package_item_text_ok(v_item -> 'back')
      and public.ai_package_item_text_ok(v_item -> 'category')
      and coalesce(v_item ->> 'difficulty', '') in ('Easy', 'Medium', 'Hard')
      and public.ai_package_item_reference_ok(v_item -> 'sourceReference')) then
      raise exception 'package_content_invalid';
    end if;
  end loop;

  -- Item ids are the provenance key: unique within each type.
  if (select pg_catalog.count(*) <> pg_catalog.count(distinct e.value ->> 'id') from pg_catalog.jsonb_array_elements(v_lessons) e)
    or (select pg_catalog.count(*) <> pg_catalog.count(distinct e.value ->> 'id') from pg_catalog.jsonb_array_elements(v_quiz) e)
    or (select pg_catalog.count(*) <> pg_catalog.count(distinct e.value ->> 'id') from pg_catalog.jsonb_array_elements(v_scenarios) e)
    or (select pg_catalog.count(*) <> pg_catalog.count(distinct e.value ->> 'id') from pg_catalog.jsonb_array_elements(v_flashcards) e) then
    raise exception 'package_content_invalid';
  end if;

  v_lesson_count := pg_catalog.jsonb_array_length(v_lessons);
  v_quiz_count := pg_catalog.jsonb_array_length(v_quiz);
  v_scenario_count := pg_catalog.jsonb_array_length(v_scenarios);
  v_flashcard_count := pg_catalog.jsonb_array_length(v_flashcards);

  -- 14. The record first: its primary key is the one-package-per-campaign backstop.
  insert into public.campaign_ai_packages (
    campaign_id, company_id, ai_generation_job_id, materialized_by,
    lesson_count, quiz_question_count, scenario_count, flashcard_count
  )
  values (
    p_campaign_id, p_company_id, v_job.id, p_actor_id,
    v_lesson_count, v_quiz_count, v_scenario_count, v_flashcard_count
  );

  if v_campaign_policy_id is null then
    update public.campaigns c set policy_id = v_job.policy_id, updated_at = pg_catalog.now()
    where c.id = p_campaign_id;
  end if;

  -- 15. The copies, under the transaction-local marker the guards require (cleared afterwards).
  perform pg_catalog.set_config('safetyxp.ai_materialization', p_campaign_id::text, true);

  insert into public.learning_modules (
    campaign_id, title, description, content, estimated_minutes, order_index, status,
    source_document_id, source_reference, source_generated_content_id, source_item_id
  )
  select p_campaign_id, e.value ->> 'title', e.value ->> 'description', e.value ->> 'content',
         (e.value ->> 'estimatedMinutes')::integer, (e.value ->> 'order')::integer, 'draft',
         v_job.policy_document_id, e.value -> 'sourceReferences' -> 0 ->> 'sourceReference',
         v_lessons_id, e.value ->> 'id'
  from pg_catalog.jsonb_array_elements(v_lessons) with ordinality e(value, ord)
  order by e.ord;

  insert into public.quiz_questions (
    campaign_id, question, options, correct_answer, explanation, difficulty, xp_reward,
    source_document_id, source_reference, source_generated_content_id, source_item_id
  )
  select p_campaign_id, e.value ->> 'question', e.value -> 'options', e.value ->> 'correctAnswer',
         e.value ->> 'explanation', e.value ->> 'difficulty', (e.value ->> 'xpReward')::integer,
         v_job.policy_document_id, e.value -> 'sourceReference' ->> 'sourceReference',
         v_quiz_id, e.value ->> 'id'
  from pg_catalog.jsonb_array_elements(v_quiz) with ordinality e(value, ord)
  order by e.ord;

  insert into public.scenarios (
    campaign_id, title, situation, options, correct_response, explanation, learning_objective, xp_reward,
    source_document_id, source_reference, source_generated_content_id, source_item_id
  )
  select p_campaign_id, e.value ->> 'title', e.value ->> 'situation', e.value -> 'options',
         e.value ->> 'correctResponse', e.value ->> 'explanation', e.value ->> 'learningObjective',
         (e.value ->> 'xpReward')::integer,
         v_job.policy_document_id, e.value -> 'sourceReference' ->> 'sourceReference',
         v_scenarios_id, e.value ->> 'id'
  from pg_catalog.jsonb_array_elements(v_scenarios) with ordinality e(value, ord)
  order by e.ord;

  insert into public.flashcards (
    campaign_id, front, back, category, difficulty,
    source_document_id, source_reference, source_generated_content_id, source_item_id
  )
  select p_campaign_id, e.value ->> 'front', e.value ->> 'back', e.value ->> 'category', e.value ->> 'difficulty',
         v_job.policy_document_id, e.value -> 'sourceReference' ->> 'sourceReference',
         v_flashcards_id, e.value ->> 'id'
  from pg_catalog.jsonb_array_elements(v_flashcards) with ordinality e(value, ord)
  order by e.ord;

  perform pg_catalog.set_config('safetyxp.ai_materialization', '', true);

  -- 16. One append-only audit event (identifiers and counts only, never content).
  insert into public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
  values (
    p_company_id,
    p_actor_id,
    'AI Package Materialised',
    'campaign',
    p_campaign_id,
    pg_catalog.jsonb_build_object(
      'jobId', v_job.id,
      'policyId', v_job.policy_id,
      'sourceDocumentId', v_job.policy_document_id,
      'lessons', v_lesson_count,
      'quizQuestions', v_quiz_count,
      'scenarios', v_scenario_count,
      'flashcards', v_flashcard_count
    )
  );

  return pg_catalog.jsonb_build_object(
    'campaignId', p_campaign_id,
    'jobId', v_job.id,
    'created', true,
    'lessons', v_lesson_count,
    'quizQuestions', v_quiz_count,
    'scenarios', v_scenario_count,
    'flashcards', v_flashcard_count
  );
end;
$fn$;

comment on function public.materialize_ai_generation_package(uuid, uuid, uuid, uuid) is
  'Migration 042 (Stage R10.3-2D.3): copies the four employee-facing content types of one APPROVED AI package '
  'into one draft campaign of the same company, atomically and idempotently. Service-role only.';

revoke all on function public.materialize_ai_generation_package(uuid, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.materialize_ai_generation_package(uuid, uuid, uuid, uuid) to service_role;

-- 5. Guards on the four content tables (one function; the four tables share these columns).

create function public.guard_ai_materialized_content()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_campaign_status text;
begin
  if tg_op = 'INSERT' then
    if (new.source_generated_content_id is not null or new.source_item_id is not null)
      and coalesce(pg_catalog.current_setting('safetyxp.ai_materialization', true), '') is distinct from new.campaign_id::text then
      raise exception 'ai_content_provenance_forbidden';
    end if;
    return new;
  end if;

  if old.source_generated_content_id is null and old.source_item_id is null then
    -- Manual content stays manual: it can never be made to look AI-materialised.
    if tg_op = 'UPDATE' and (new.source_generated_content_id is not null or new.source_item_id is not null) then
      raise exception 'ai_content_provenance_forbidden';
    end if;
    return case when tg_op = 'DELETE' then old else new end;
  end if;

  -- AI-materialised content: provenance and campaign never change.
  if tg_op = 'UPDATE' and (
      new.source_generated_content_id is distinct from old.source_generated_content_id
      or new.source_item_id is distinct from old.source_item_id
      or new.campaign_id is distinct from old.campaign_id) then
    raise exception 'ai_content_provenance_immutable';
  end if;

  select c.status into v_campaign_status from public.campaigns c where c.id = old.campaign_id;

  -- The campaign is draft, or is being deleted (a cascade; guard_ai_package_campaign decides that).
  if v_campaign_status is null or v_campaign_status = 'draft' then
    return case when tg_op = 'DELETE' then old else new end;
  end if;

  -- The campaign left draft: no edit and no deletion. Reserved for the R10.3-2D.4 lifecycle
  -- functions: a status-only change under the campaign lifecycle marker.
  if tg_op = 'UPDATE'
    and coalesce(pg_catalog.current_setting('safetyxp.campaign_lifecycle', true), '') = old.campaign_id::text
    and (pg_catalog.to_jsonb(new) - 'status') = (pg_catalog.to_jsonb(old) - 'status') then
    return new;
  end if;

  raise exception 'ai_content_locked';
end;
$fn$;

create trigger guard_ai_materialized_content
before insert or update or delete on public.learning_modules
for each row execute function public.guard_ai_materialized_content();
create trigger guard_ai_materialized_content
before insert or update or delete on public.quiz_questions
for each row execute function public.guard_ai_materialized_content();
create trigger guard_ai_materialized_content
before insert or update or delete on public.scenarios
for each row execute function public.guard_ai_materialized_content();
create trigger guard_ai_materialized_content
before insert or update or delete on public.flashcards
for each row execute function public.guard_ai_materialized_content();

-- 6. Guard on campaigns that hold an AI package: once out of draft, never back to draft (that would
-- reopen editing), never deleted, never moved to another company. Other campaigns are unaffected.

create function public.guard_ai_package_campaign()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
begin
  if not exists (select 1 from public.campaign_ai_packages cap where cap.campaign_id = old.id) then
    return case when tg_op = 'DELETE' then old else new end;
  end if;

  if tg_op = 'DELETE' then
    if old.status is distinct from 'draft' then
      raise exception 'ai_campaign_locked';
    end if;
    return old;
  end if;

  if new.company_id is distinct from old.company_id then
    raise exception 'ai_campaign_locked';
  end if;
  if old.status is distinct from 'draft' and new.status = 'draft'
    and coalesce(pg_catalog.current_setting('safetyxp.campaign_lifecycle', true), '') is distinct from old.id::text then
    raise exception 'ai_campaign_locked';
  end if;
  return new;
end;
$fn$;

create trigger guard_ai_package_campaign
before update or delete on public.campaigns
for each row execute function public.guard_ai_package_campaign();

-- 7. TRUNCATE bypasses row triggers: refused while any AI-materialised content or package exists.

create function public.guard_ai_materialized_truncate()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
begin
  if exists (select 1 from public.campaign_ai_packages)
    or exists (select 1 from public.learning_modules m where m.source_generated_content_id is not null)
    or exists (select 1 from public.quiz_questions q where q.source_generated_content_id is not null)
    or exists (select 1 from public.scenarios s where s.source_generated_content_id is not null)
    or exists (select 1 from public.flashcards f where f.source_generated_content_id is not null) then
    raise exception 'ai_content_locked';
  end if;
  return null;
end;
$fn$;

create trigger guard_ai_materialized_truncate before truncate on public.learning_modules
for each statement execute function public.guard_ai_materialized_truncate();
create trigger guard_ai_materialized_truncate before truncate on public.quiz_questions
for each statement execute function public.guard_ai_materialized_truncate();
create trigger guard_ai_materialized_truncate before truncate on public.scenarios
for each statement execute function public.guard_ai_materialized_truncate();
create trigger guard_ai_materialized_truncate before truncate on public.flashcards
for each statement execute function public.guard_ai_materialized_truncate();
create trigger guard_ai_materialized_truncate before truncate on public.campaigns
for each statement execute function public.guard_ai_materialized_truncate();
create trigger guard_ai_materialized_truncate before truncate on public.campaign_ai_packages
for each statement execute function public.guard_ai_materialized_truncate();

-- Trigger functions run when their trigger fires without any EXECUTE check (as in 039).
revoke all on function public.guard_ai_materialized_content() from public, anon, authenticated, service_role;
revoke all on function public.guard_ai_package_campaign() from public, anon, authenticated, service_role;
revoke all on function public.guard_ai_materialized_truncate() from public, anon, authenticated, service_role;

-- 8. Confirm the result.

do $$
declare
  v_fn oid := to_regprocedure('public.materialize_ai_generation_package(uuid, uuid, uuid, uuid)');
  v_grants text;
begin
  if v_fn is null or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = v_fn
        and p.prosecdef
        and p.prorettype = 'jsonb'::regtype
        and p.provolatile = 'v'
        and p.proconfig = array['search_path=""']) then
    raise exception 'migration_042_failed: materialize_ai_generation_package is not SECURITY DEFINER with an empty search_path';
  end if;

  select coalesce(string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || ':' || a.privilege_type, ',' order by 1), '')
  into v_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
  where p.oid = v_fn and a.grantee <> p.proowner;
  if v_grants <> 'service_role:EXECUTE' then
    raise exception 'migration_042_failed: materialize_ai_generation_package is executable by a role other than service_role';
  end if;

  if exists (select 1 from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
      where p.oid in (
          to_regprocedure('public.guard_ai_materialized_content()'),
          to_regprocedure('public.guard_ai_package_campaign()'),
          to_regprocedure('public.guard_ai_materialized_truncate()'),
          to_regprocedure('public.ai_package_item_text_ok(jsonb)'),
          to_regprocedure('public.ai_package_item_int_ok(jsonb, integer, integer)'),
          to_regprocedure('public.ai_package_item_reference_ok(jsonb)'),
          to_regprocedure('public.ai_package_item_options_ok(jsonb, jsonb)'))
        and a.grantee <> p.proowner) then
    raise exception 'migration_042_failed: an internal migration 042 function is executable by a client role';
  end if;

  if (select count(*) from pg_catalog.pg_trigger t
      where t.tgname = 'guard_ai_materialized_content' and t.tgenabled = 'O'
        and t.tgrelid in ('public.learning_modules'::regclass, 'public.quiz_questions'::regclass,
                          'public.scenarios'::regclass, 'public.flashcards'::regclass)) <> 4
    or (select count(*) from pg_catalog.pg_trigger t
      where t.tgname = 'guard_ai_package_campaign' and t.tgenabled = 'O' and t.tgrelid = 'public.campaigns'::regclass) <> 1
    or (select count(*) from pg_catalog.pg_trigger t
      where t.tgname = 'guard_ai_materialized_truncate' and t.tgenabled = 'O') <> 6 then
    raise exception 'migration_042_failed: a migration 042 guard trigger is missing or disabled';
  end if;

  if has_table_privilege('authenticated', 'public.campaign_ai_packages', 'INSERT')
    or has_table_privilege('authenticated', 'public.campaign_ai_packages', 'UPDATE')
    or has_table_privilege('authenticated', 'public.campaign_ai_packages', 'DELETE')
    or has_table_privilege('service_role', 'public.campaign_ai_packages', 'INSERT')
    or has_table_privilege('service_role', 'public.campaign_ai_packages', 'UPDATE')
    or has_table_privilege('service_role', 'public.campaign_ai_packages', 'DELETE')
    or has_table_privilege('anon', 'public.campaign_ai_packages', 'SELECT') then
    raise exception 'migration_042_failed: campaign_ai_packages is writable by a client role';
  end if;
end;
$$;
