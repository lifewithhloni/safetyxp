-- Migration 047: Published campaign content immutability (Phase 10, Stage R10.3-2D.6D).
--
-- Owner rule (R10.3-2D.6D): once a campaign leaves draft, all of its employee-facing content is immutable,
-- whether it was written by hand or materialised from an AI package. A change to published training
-- content needs a new draft campaign.
--
-- Before this migration only AI-materialised rows were frozen (042 guard_ai_materialized_content); manual
-- rows of a published or archived campaign could still be inserted, edited, archived or deleted through
-- the admin RLS policies of 002 ("Admins can manage ...", FOR ALL), and a manual row could be inserted into
-- any campaign. Migration 046 grades quiz and scenario submissions against these rows (T5 review 1a).
--
-- Protected tables (001; each has campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE):
--   learning_modules, quiz_questions, scenarios, flashcards.
--
-- public.guard_campaign_content_freeze (BEFORE INSERT OR UPDATE OR DELETE, FOR EACH ROW, on the four
-- tables) refuses, with the fixed code campaign_content_locked, any write of a row whose campaign (the old
-- one, the new one, or both) is not draft. That covers inserts, every column update (status archiving
-- included), deletion, and moving a row into or out of a non-draft campaign. It applies to every role,
-- service_role and the owner included; no marker, setting or role bypasses it. AI rows keep 042's guard
-- (which fires first, by trigger name, and keeps its own codes); this guard is checked after it.
--
-- public.guard_campaign_content_freeze_truncate (BEFORE TRUNCATE, statement level) refuses TRUNCATE of a
-- content table while it holds a row of a non-draft campaign (TRUNCATE skips row triggers).
--
-- Serialisation with publication (campaign status draft -> published is the only way out of draft, and
-- 043's guard_campaign_lifecycle makes it irreversible, so "not draft" is terminal):
--   * A campaign the row ENTERS (INSERT; the new campaign of a move) has no content row that
--     publish_campaign could lock, so the guard locks that campaign row FOR SHARE. It conflicts with
--     publish_campaign's and archive_campaign's campaign FOR UPDATE: an insert either commits before the
--     publication starts (and the publication validates it) or waits for it and is refused.
--   * The campaign a row is ALREADY IN (UPDATE, DELETE): PostgreSQL locks the target row before BEFORE
--     ROW triggers fire, and publish_campaign (045) locks every content row of the campaign after the
--     campaign and before validating. Under READ COMMITTED that row lock is the serialisation point, and
--     the guard reads the campaign's latest committed status without locking it. Locking the campaign
--     here would invert 045's order (campaign, then content rows), which 045 chose so that a concurrent
--     module deletion and a publication cannot deadlock.
--   * Under REPEATABLE READ or SERIALIZABLE a plain read could see a status older than a committed
--     publication, so the existing campaign is also locked FOR SHARE; a publication committed after the
--     transaction's snapshot then fails the lock with a serialisation error instead of being missed.
--   * When more than one campaign is locked (a move), they are locked in ascending id order.
--
-- Lifecycle compatibility: publish_campaign updates its modules (draft -> published) before it changes
-- the campaign's status, so its writes meet a draft campaign; materialize_ai_generation_package writes
-- only into a draft campaign it holds FOR UPDATE; archive_campaign writes no content. No exception is
-- needed. Deleting a draft campaign (043 guard_campaign_delete refuses every other) cascades into its
-- content: the parent row is then already gone and the cascaded deletion is allowed.
--
-- Nothing else changes: no table, column, constraint, index, RLS policy, grant, existing trigger,
-- existing function or row. Rollback: supabase/rollbacks/047_published_campaign_content_immutability.rollback.sql
-- (run after the 048 rollback and before the 046 rollback).

-- 0. Preconditions.

do $$
declare
  v_table text;
  v_def text;
begin
  -- 0a. The migration chain: 046 installed exactly as accepted (T5).
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.complete_lesson_mission(uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '577e9cf43559a07e0cbbf0e9d909a86c' and p.prosecdef)
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.submit_quiz_attempt(uuid, uuid, uuid, jsonb)')
        and md5(replace(p.prosrc, chr(13), '')) = '76f33ebc632342fe6117674b8942d19f' and p.prosecdef)
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.submit_scenario_responses(uuid, uuid, uuid, jsonb)')
        and md5(replace(p.prosrc, chr(13), '')) = '169eaa3d10367bba793244daa13f3bf2' and p.prosecdef)
    or to_regclass('public.idx_audit_logs_training_submission_request_id') is null then
    raise exception 'migration_047_refused: migration 046 is missing or is not the accepted implementation';
  end if;

  -- 0b. The guards and lifecycle functions this migration relies on, exactly as accepted (042-045).
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_ai_materialized_content()')
        and md5(replace(p.prosrc, chr(13), '')) = 'bcbaf3b4a574411ae9adf5affba16a05')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_ai_materialized_truncate()')
        and md5(replace(p.prosrc, chr(13), '')) = 'fea37d46651bf0c06eb3d53a870b9af9')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_campaign_content_evidence()')
        and md5(replace(p.prosrc, chr(13), '')) = '06c41faab4e6239c8fecd921bd4728b1')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_campaign_lifecycle()')
        and md5(replace(p.prosrc, chr(13), '')) = '7b49166d6091fba9c218c89731f1f433')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_ai_package_campaign()')
        and md5(replace(p.prosrc, chr(13), '')) = 'e24f3af22af0ba019751afdd4350e45e')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.publish_campaign(uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '505b547a87e66a34626d792db18ea50c')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.archive_campaign(uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = 'c74dbe97aaa490dfe4756ea767af887c')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.materialize_ai_generation_package(uuid, uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '9c1d9e4273a599b34170019e84b2993d') then
    raise exception 'migration_047_refused: a content guard or lifecycle function is missing or is not the accepted implementation';
  end if;

  -- 0c. Their triggers are attached and enabled: 042's row and truncate guards on the four tables,
  -- 043's evidence guard on three of them, and 043's lifecycle guard on campaigns.
  if (select pg_catalog.count(*) from pg_catalog.pg_trigger t
      where not t.tgisinternal and t.tgenabled = 'O'
        and t.tgrelid in ('public.learning_modules'::regclass, 'public.quiz_questions'::regclass,
                          'public.scenarios'::regclass, 'public.flashcards'::regclass)
        and ((t.tgname = 'guard_ai_materialized_content' and t.tgtype = 31
              and t.tgfoid = 'public.guard_ai_materialized_content()'::regprocedure)
          or (t.tgname = 'guard_ai_materialized_truncate' and t.tgtype = 34
              and t.tgfoid = 'public.guard_ai_materialized_truncate()'::regprocedure))) <> 8
    or (select pg_catalog.count(*) from pg_catalog.pg_trigger t
      where not t.tgisinternal and t.tgenabled = 'O' and t.tgname = 'guard_campaign_content_evidence' and t.tgtype = 11
        and t.tgfoid = 'public.guard_campaign_content_evidence()'::regprocedure
        and t.tgrelid in ('public.learning_modules'::regclass, 'public.quiz_questions'::regclass,
                          'public.scenarios'::regclass)) <> 3
    or not exists (select 1 from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.campaigns'::regclass and t.tgname = 'guard_campaign_lifecycle' and t.tgenabled = 'O'
        and t.tgfoid = 'public.guard_campaign_lifecycle()'::regprocedure) then
    raise exception 'migration_047_refused: the 042/043 content and lifecycle triggers are missing, disabled or altered';
  end if;

  -- 0d. Each content table: campaign_id uuid NOT NULL with exactly one foreign key to campaigns(id) ON
  -- DELETE CASCADE (the cascade case of the guard relies on it).
  foreach v_table in array array['learning_modules', 'quiz_questions', 'scenarios', 'flashcards'] loop
    if not exists (select 1 from pg_catalog.pg_attribute a
        where a.attrelid = pg_catalog.to_regclass('public.' || v_table) and a.attname = 'campaign_id'
          and not a.attisdropped and a.attnotnull and a.atttypid = 'uuid'::regtype)
      or (select pg_catalog.count(*) from pg_catalog.pg_constraint c
          where c.conrelid = pg_catalog.to_regclass('public.' || v_table) and c.contype = 'f'
            and c.confrelid = 'public.campaigns'::regclass) <> 1
      or not exists (select 1 from pg_catalog.pg_constraint c
          where c.conrelid = pg_catalog.to_regclass('public.' || v_table) and c.contype = 'f'
            and c.confrelid = 'public.campaigns'::regclass and c.confdeltype = 'c'
            and pg_catalog.pg_get_constraintdef(c.oid) = 'FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE') then
      raise exception 'migration_047_refused: public.%.campaign_id is not a NOT NULL uuid with one ON DELETE CASCADE foreign key to campaigns', v_table;
    end if;
  end loop;

  -- 0e. The status set: draft exists, and a campaign never returns to draft (043).
  select pg_catalog.pg_get_constraintdef(c.oid) into v_def from pg_catalog.pg_constraint c
  where c.conrelid = 'public.campaigns'::regclass and c.conname = 'campaigns_status_check';
  if v_def is null or v_def not like '%''draft''%' then
    raise exception 'migration_047_refused: campaigns_status_check does not include draft';
  end if;

  -- 0f. No content row points at a module of another campaign. Such a row would be frozen with that
  -- module's campaign still draft, and deleting the module (ON DELETE SET NULL) would then fail.
  if exists (select 1 from public.quiz_questions q join public.learning_modules m on m.id = q.module_id
             where m.campaign_id <> q.campaign_id)
    or exists (select 1 from public.scenarios s join public.learning_modules m on m.id = s.module_id
               where m.campaign_id <> s.campaign_id)
    or exists (select 1 from public.flashcards f join public.learning_modules m on m.id = f.module_id
               where m.campaign_id <> f.campaign_id) then
    raise exception 'migration_047_refused: a quiz question, scenario or flashcard references a module of another campaign';
  end if;

  -- 0g. Nothing from this migration exists yet.
  if to_regprocedure('public.guard_campaign_content_freeze()') is not null
    or to_regprocedure('public.guard_campaign_content_freeze_truncate()') is not null
    or exists (select 1 from pg_catalog.pg_trigger t
      where t.tgname in ('guard_campaign_content_freeze', 'guard_campaign_content_freeze_truncate')) then
    raise exception 'migration_047_refused: an object of migration 047 already exists';
  end if;
end;
$$;

-- 1. The row guard.

create function public.guard_campaign_content_freeze()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_old uuid;
  v_new uuid;
  v_ids uuid[];
  v_lock uuid[] := array[]::uuid[];
  v_id uuid;
  v_status text;
  v_read_committed boolean := pg_catalog.current_setting('transaction_isolation') = 'read committed';
begin
  if tg_op in ('UPDATE', 'DELETE') then
    v_old := old.campaign_id;
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    v_new := new.campaign_id;
  end if;

  -- The campaign the row enters is locked; the campaign it is already in only outside READ COMMITTED.
  if v_new is not null and v_new is distinct from v_old then
    v_lock := v_lock || v_new;
  end if;
  if v_old is not null and not v_read_committed then
    v_lock := v_lock || v_old;
  end if;

  select pg_catalog.array_agg(distinct x.id order by x.id) into v_ids
  from pg_catalog.unnest(array[v_old, v_new]) x(id) where x.id is not null;

  -- Ascending campaign id: the locks are taken in this order.
  foreach v_id in array coalesce(v_ids, array[]::uuid[]) loop
    if v_id = any (v_lock) then
      select c.status into v_status from public.campaigns c where c.id = v_id for share;
    else
      select c.status into v_status from public.campaigns c where c.id = v_id;
    end if;

    if not found then
      -- DELETE: the cascade of a campaign deletion (043 allows only draft campaigns to be deleted).
      -- INSERT/UPDATE: the foreign key refuses an unknown campaign.
      continue;
    end if;
    if v_status is distinct from 'draft' then
      raise exception 'campaign_content_locked';
    end if;
  end loop;

  return case when tg_op = 'DELETE' then old else new end;
end;
$fn$;

create trigger guard_campaign_content_freeze
before insert or update or delete on public.learning_modules
for each row execute function public.guard_campaign_content_freeze();
create trigger guard_campaign_content_freeze
before insert or update or delete on public.quiz_questions
for each row execute function public.guard_campaign_content_freeze();
create trigger guard_campaign_content_freeze
before insert or update or delete on public.scenarios
for each row execute function public.guard_campaign_content_freeze();
create trigger guard_campaign_content_freeze
before insert or update or delete on public.flashcards
for each row execute function public.guard_campaign_content_freeze();

-- 2. The truncate guard (TRUNCATE skips row triggers).

create function public.guard_campaign_content_freeze_truncate()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_locked boolean;
begin
  case tg_table_name
    when 'learning_modules' then
      select exists (select 1 from public.learning_modules t join public.campaigns c on c.id = t.campaign_id
                     where c.status is distinct from 'draft') into v_locked;
    when 'quiz_questions' then
      select exists (select 1 from public.quiz_questions t join public.campaigns c on c.id = t.campaign_id
                     where c.status is distinct from 'draft') into v_locked;
    when 'scenarios' then
      select exists (select 1 from public.scenarios t join public.campaigns c on c.id = t.campaign_id
                     where c.status is distinct from 'draft') into v_locked;
    when 'flashcards' then
      select exists (select 1 from public.flashcards t join public.campaigns c on c.id = t.campaign_id
                     where c.status is distinct from 'draft') into v_locked;
    else
      raise exception 'campaign_content_locked';
  end case;
  if v_locked then
    raise exception 'campaign_content_locked';
  end if;
  return null;
end;
$fn$;

create trigger guard_campaign_content_freeze_truncate before truncate on public.learning_modules
for each statement execute function public.guard_campaign_content_freeze_truncate();
create trigger guard_campaign_content_freeze_truncate before truncate on public.quiz_questions
for each statement execute function public.guard_campaign_content_freeze_truncate();
create trigger guard_campaign_content_freeze_truncate before truncate on public.scenarios
for each statement execute function public.guard_campaign_content_freeze_truncate();
create trigger guard_campaign_content_freeze_truncate before truncate on public.flashcards
for each statement execute function public.guard_campaign_content_freeze_truncate();

-- 3. Privileges: trigger functions run when their trigger fires without any EXECUTE check (as in 039 and
-- 044), so nobody but the owner may call them.

revoke all on function public.guard_campaign_content_freeze() from public, anon, authenticated, service_role;
revoke all on function public.guard_campaign_content_freeze_truncate() from public, anon, authenticated, service_role;

comment on function public.guard_campaign_content_freeze() is
  'Migration 047 (Stage R10.3-2D.6D): the learning modules, quiz questions, scenarios and flashcards of a campaign '
  'that is not draft cannot be inserted, updated, moved or deleted, by any role; no marker bypasses it.';
comment on function public.guard_campaign_content_freeze_truncate() is
  'Migration 047 (Stage R10.3-2D.6D): refuses TRUNCATE of a content table that holds content of a campaign that is not draft.';

-- 4. Confirm the result.

do $$
declare
  v_fn text;
begin
  foreach v_fn in array array['public.guard_campaign_content_freeze()', 'public.guard_campaign_content_freeze_truncate()'] loop
    if not exists (select 1 from pg_catalog.pg_proc p
        where p.oid = to_regprocedure(v_fn) and p.prosecdef and p.proconfig = array['search_path=""']
          and p.proowner = 'postgres'::regrole) then
      raise exception 'migration_047_failed: % is not owned by postgres, SECURITY DEFINER with an empty search_path', v_fn;
    end if;
    if exists (select 1 from pg_catalog.pg_proc p,
        pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))) a
        where p.oid = to_regprocedure(v_fn) and a.grantee <> p.proowner) then
      raise exception 'migration_047_failed: % is executable by a role other than its owner', v_fn;
    end if;
  end loop;

  if (select pg_catalog.count(*) from pg_catalog.pg_trigger t
      where not t.tgisinternal and t.tgenabled = 'O'
        and t.tgrelid in ('public.learning_modules'::regclass, 'public.quiz_questions'::regclass,
                          'public.scenarios'::regclass, 'public.flashcards'::regclass)
        and ((t.tgname = 'guard_campaign_content_freeze' and t.tgtype = 31
              and t.tgfoid = 'public.guard_campaign_content_freeze()'::regprocedure)
          or (t.tgname = 'guard_campaign_content_freeze_truncate' and t.tgtype = 34
              and t.tgfoid = 'public.guard_campaign_content_freeze_truncate()'::regprocedure))) <> 8 then
    raise exception 'migration_047_failed: the content freeze triggers are missing or altered';
  end if;

  -- The earlier guards are unchanged and still attached.
  if (select pg_catalog.count(*) from pg_catalog.pg_trigger t
      where not t.tgisinternal and t.tgenabled = 'O'
        and t.tgname in ('guard_ai_materialized_content', 'guard_ai_materialized_truncate', 'guard_campaign_content_evidence')
        and t.tgrelid in ('public.learning_modules'::regclass, 'public.quiz_questions'::regclass,
                          'public.scenarios'::regclass, 'public.flashcards'::regclass)) <> 11
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_ai_materialized_content()')
        and md5(replace(p.prosrc, chr(13), '')) = 'bcbaf3b4a574411ae9adf5affba16a05') then
    raise exception 'migration_047_failed: the 042/043 content guards changed';
  end if;
end;
$$;
