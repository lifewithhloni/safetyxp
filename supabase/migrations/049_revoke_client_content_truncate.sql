-- Migration 049: Revoke client TRUNCATE on the employee-facing content tables (Stage T6.1).
--
-- The Supabase image's default privileges ("grant all on tables to anon, authenticated, service_role")
-- gave the client roles anon and authenticated TRUNCATE on every table the migrations created. Migration
-- 039 removed only TRIGGER and REFERENCES and left TRUNCATE in place on purpose; no later migration
-- touched these four tables' grants. The T6.1 read-only audit found that RLS never applies to TRUNCATE,
-- TRUNCATE skips row triggers, and the statement-level guards of 042 (guard_ai_materialized_truncate) and
-- 047 (guard_campaign_content_freeze_truncate) refuse it only while AI or non-draft content exists. A
-- client role able to run SQL could therefore empty every company's draft flashcards in one statement.
-- No application path uses TRUNCATE: PostgREST cannot issue it, and the app writes through
-- insert/update/delete only.
--
-- This migration removes exactly 8 ACL entries: TRUNCATE on
--   public.learning_modules, public.quiz_questions, public.scenarios, public.flashcards
-- from anon and authenticated (each granted by postgres, not grantable).
--
-- Nothing else changes: SELECT, INSERT, UPDATE, DELETE and (PostgreSQL 17+) MAINTAIN stay with the client
-- roles; REFERENCES and TRIGGER stay as 039 left them (absent); service_role and postgres keep every
-- privilege; default privileges (TRUNCATE included, for future tables), every other table, column and
-- function ACL, RLS policies, triggers, functions and ownership are untouched. The 042 and 047 TRUNCATE
-- guards keep applying to the roles that still hold TRUNCATE (service_role and the owner).
--
-- Transactional behaviour: block 0 only reads and refuses on any drift. Block 1 makes the change and, in
-- the same block (so atomically, with or without an enclosing transaction), compares a complete
-- before/after snapshot of every public table, column and function ACL entry and every default ACL entry,
-- and verifies the effective privileges; any unexpected difference raises and undoes the revoke.
--
-- Rollback: supabase/rollbacks/049_revoke_client_content_truncate.rollback.sql (run it before the 048
-- rollback).

-- 0. Refuse unless the database is exactly in the audited (T6.1) state.

do $$
declare
  c_tables constant text[] := array['learning_modules', 'quiz_questions', 'scenarios', 'flashcards'];
  c_clients constant text[] := array['anon', 'authenticated'];
  -- Every table privilege of this server version: what "grant all on tables" grants.
  v_all text[] := array['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE']
    || case when current_setting('server_version_num')::integer >= 170000 then array['MAINTAIN'] else array[]::text[] end;
  -- What the client roles hold after 039: everything except REFERENCES and TRIGGER.
  v_client text[];
  v_expected text[];
  v_actual text[];
  v_table text;
  v_oid oid;
  v_role text;
begin
  select array_agg(p order by p) into v_client from unnest(v_all) p where p not in ('REFERENCES', 'TRIGGER');

  -- 0a. The migration chain: migration 048's three submission functions are installed exactly as accepted.
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.complete_lesson_mission(uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '128a3b4c71ba26fcef24a301fadeafd3')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.submit_quiz_attempt(uuid, uuid, uuid, jsonb)')
        and md5(replace(p.prosrc, chr(13), '')) = '1dbce315979c6eab6775b4f031d72ba6')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.submit_scenario_responses(uuid, uuid, uuid, jsonb)')
        and md5(replace(p.prosrc, chr(13), '')) = 'f4d0f07cab8d316d405bfb1a0aac0c2b') then
    raise exception 'migration_049_refused: migration 048 is not installed';
  end if;

  foreach v_table in array c_tables loop
    -- 0b. Present, an ordinary table, owned by postgres.
    v_oid := to_regclass('public.' || v_table);
    if v_oid is null or (select c.relkind from pg_catalog.pg_class c where c.oid = v_oid) <> 'r' then
      raise exception 'migration_049_refused: table public.% is missing', v_table;
    end if;
    if (select c.relowner from pg_catalog.pg_class c where c.oid = v_oid) <> 'postgres'::regrole then
      raise exception 'migration_049_refused: table public.% is not owned by postgres', v_table;
    end if;

    -- 0c. No PUBLIC entry.
    if exists (select 1 from pg_catalog.pg_class c,
          pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
        where c.oid = v_oid and a.grantee = 0) then
      raise exception 'migration_049_refused: public.% has a PUBLIC grant', v_table;
    end if;

    foreach v_role in array c_clients loop
      -- 0d. No grant option and no grantor other than postgres for a client role.
      if exists (select 1 from pg_catalog.pg_class c,
            pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
          where c.oid = v_oid and a.grantee = v_role::regrole and a.is_grantable) then
        raise exception 'migration_049_refused: public.% has a grant option for %', v_table, v_role;
      end if;
      if exists (select 1 from pg_catalog.pg_class c,
            pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
          where c.oid = v_oid and a.grantee = v_role::regrole and a.grantor <> 'postgres'::regrole) then
        raise exception 'migration_049_refused: public.% has an unexpected grantor for %', v_table, v_role;
      end if;

      -- 0e. The client role holds TRUNCATE, granted directly by postgres (absent: drifted or already applied).
      if not exists (select 1 from pg_catalog.pg_class c,
            pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
          where c.oid = v_oid and a.grantee = v_role::regrole and a.grantor = 'postgres'::regrole
            and a.privilege_type = 'TRUNCATE') then
        raise exception 'migration_049_refused: public.% does not grant TRUNCATE to % as audited (drifted or already applied)', v_table, v_role;
      end if;
    end loop;

    -- 0f. The complete table ACL is exactly the audited baseline: the owner and service_role hold every
    -- privilege; anon and authenticated hold every privilege except REFERENCES and TRIGGER; all granted by
    -- postgres, none grantable, no other grantee.
    select array_agg(e order by e) into v_expected from (
      select r || '|' || p as e from unnest(array['postgres', 'service_role']) r, unnest(v_all) p
      union all
      select r || '|' || p from unnest(c_clients) r, unnest(v_client) p
    ) x;
    select array_agg(e order by e) into v_actual from (
      select case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end || '|' || a.privilege_type
             || case when a.grantor <> 'postgres'::regrole or a.is_grantable then '|unexpected' else '' end as e
      from pg_catalog.pg_class c,
           pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
      where c.oid = v_oid
    ) x;
    if v_actual is distinct from v_expected then
      raise exception 'migration_049_refused: the ACL of public.% is not the audited baseline', v_table;
    end if;
  end loop;
end $$;

-- 1. The change, inside one block that compares a complete before/after snapshot of every public table,
-- column and function ACL entry and every default ACL entry: exactly the 8 approved entries disappear and
-- nothing else changes. Then the effective privileges are confirmed (has_table_privilege, not ACL text).

do $$
declare
  c_tables constant text[] := array['learning_modules', 'quiz_questions', 'scenarios', 'flashcards'];
  c_clients constant text[] := array['anon', 'authenticated'];
  c_snapshot constant text := $q$
    select coalesce(array_agg(e order by e), '{}') from (
      select 'table|' || n.nspname || '.' || c.relname || '|' || case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end
          || '|' || a.privilege_type || '|' || a.grantor::regrole::text || '|' || a.is_grantable
        from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace,
             pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault((case when c.relkind = 'S' then 's' else 'r' end)::"char", c.relowner))) a
        where n.nspname = 'public'
      union all
      select 'column|' || n.nspname || '.' || c.relname || '.' || at.attname || '|' || case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end
          || '|' || a.privilege_type || '|' || a.grantor::regrole::text || '|' || a.is_grantable
        from pg_catalog.pg_attribute at join pg_catalog.pg_class c on c.oid = at.attrelid join pg_catalog.pg_namespace n on n.oid = c.relnamespace,
             pg_catalog.aclexplode(at.attacl) a
        where n.nspname = 'public' and at.attacl is not null
      union all
      select 'function|' || n.nspname || '.' || p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')|'
          || case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end
          || '|' || a.privilege_type || '|' || a.grantor::regrole::text || '|' || a.is_grantable
        from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace,
             pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))) a
        where n.nspname = 'public'
      union all
      select 'default|' || d.defaclrole::regrole::text || '|' || coalesce(n.nspname, '<all>') || '|' || d.defaclobjtype::text || '|'
          || case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end
          || '|' || a.privilege_type || '|' || a.grantor::regrole::text || '|' || a.is_grantable
        from pg_catalog.pg_default_acl d left join pg_catalog.pg_namespace n on n.oid = d.defaclnamespace,
             pg_catalog.aclexplode(d.defaclacl) a
    ) x(e)
  $q$;
  v_all text[] := array['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE']
    || case when current_setting('server_version_num')::integer >= 170000 then array['MAINTAIN'] else array[]::text[] end;
  v_before text[];
  v_after text[];
  v_expected_removed text[];
  v_removed text[];
  v_added text[];
begin
  execute c_snapshot into v_before;

  revoke truncate on table
    public.learning_modules, public.quiz_questions, public.scenarios, public.flashcards
  from anon, authenticated;

  execute c_snapshot into v_after;

  select array_agg(e order by e) into v_expected_removed from (
    select 'table|public.' || t || '|' || r || '|TRUNCATE|postgres|false' as e
    from unnest(c_tables) t, unnest(c_clients) r
  ) x;

  select coalesce(array_agg(e order by e), '{}') into v_removed from (select unnest(v_before) except select unnest(v_after)) x(e);
  select coalesce(array_agg(e order by e), '{}') into v_added from (select unnest(v_after) except select unnest(v_before)) x(e);

  if cardinality(v_expected_removed) <> 8 or v_removed is distinct from v_expected_removed then
    raise exception 'migration_049_failed: the removed privileges are not exactly the approved 8 entries';
  end if;
  if cardinality(v_added) <> 0 then
    raise exception 'migration_049_failed: a privilege was added';
  end if;

  -- Effective result: no client TRUNCATE on the four tables; every other client privilege kept; service_role
  -- and postgres keep everything.
  if exists (select 1 from unnest(c_tables) t, unnest(c_clients) r
      where has_table_privilege(r, ('public.' || t)::regclass, 'TRUNCATE')) then
    raise exception 'migration_049_failed: a client role still holds TRUNCATE on a target table';
  end if;
  if exists (select 1 from unnest(c_tables) t, unnest(c_clients) r, unnest(v_all) p
      where p not in ('REFERENCES', 'TRIGGER', 'TRUNCATE') and not has_table_privilege(r, ('public.' || t)::regclass, p)) then
    raise exception 'migration_049_failed: a client role lost a privilege other than TRUNCATE';
  end if;
  if exists (select 1 from unnest(c_tables) t, unnest(array['service_role', 'postgres']) r, unnest(v_all) p
      where not has_table_privilege(r, ('public.' || t)::regclass, p)) then
    raise exception 'migration_049_failed: service_role or postgres lost a privilege on a target table';
  end if;
  -- Default privileges: covered by the snapshot comparison above (every default ACL entry is in it).
end $$;
