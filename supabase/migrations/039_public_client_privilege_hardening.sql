-- Migration 039: Public-schema client privilege hardening (Phase 8, Stage R10.2-6).
--
-- The Supabase image's default privileges ("alter default privileges in schema public grant all on
-- tables / functions to postgres, anon, authenticated, service_role") gave the client roles anon and
-- authenticated TRIGGER and REFERENCES on every table the migrations created, and EXECUTE on every
-- function. Earlier lockdowns (015, 023, 024, 026, 028, 030, 035) removed them table by table; the
-- audit in Stage R10.2-5 found them still present on exactly 21 tables, and EXECUTE still granted
-- (directly and through PUBLIC) on the two migration 018 trigger functions.
--
-- This migration removes exactly:
--   * TRIGGER and REFERENCES on the 21 tables below, from anon and authenticated (84 entries);
--   * EXECUTE on public.set_generated_content_sha256() and
--     public.prevent_generated_content_identity_changes() from PUBLIC, anon and authenticated
--     (6 entries). Trigger functions run when their trigger fires without any EXECUTE check, so
--     generated_content's hash and immutability triggers keep working for every role;
--   * TRIGGER and REFERENCES from the default privileges that postgres-created tables in schema
--     public grant to anon and authenticated (4 entries), so future tables do not receive them.
--
-- Nothing else changes: every other table, column, function and default privilege (TRUNCATE and
-- MAINTAIN included), service_role, postgres and every other role, RLS policies, ownership,
-- function bodies and triggers. The change block snapshots every ACL entry before and after and
-- refuses unless the difference is exactly the entries above. No CASCADE: none of the removed grants
-- is grantable. Rollback: supabase/rollbacks/039_public_client_privilege_hardening.rollback.sql.

-- 0. Refuse unless the database is exactly in the audited (R10.2-5) state.

do $$
declare
  c_tables constant text[] := array[
    'achievements', 'ai_usage_records', 'audit_logs', 'automation_rules', 'campaigns', 'companies',
    'content_reviews', 'cron_job_locks', 'departments', 'employee_achievements', 'employee_import_batches',
    'employee_import_errors', 'employee_invitations', 'flashcards', 'generated_content', 'learning_modules',
    'notification_deliveries', 'notification_preferences', 'notifications', 'quiz_questions', 'scenarios'
  ];
  -- Every table privilege of this server version: what "grant all on tables" grants.
  v_all_table_privileges text[] := array['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE']
    || case when current_setting('server_version_num')::integer >= 170000 then array['MAINTAIN'] else array[]::text[] end;
  v_table text;
  v_oid oid;
  v_role text;
  v_privileges text[];
  v_fn oid;
  v_defacl oid;
begin
  -- 0a. The migration chain: 037's legacy lockdown and 038's package review are installed.
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.review_generated_content(uuid, uuid, text, text, text, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '64d673c490bc2eb916ff1a04fdbefa64')
    or to_regprocedure('public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)') is null then
    raise exception 'migration_039_refused: migrations 037 and 038 are not installed';
  end if;

  -- 0b. The 21 tables: present, owned by postgres, with direct non-grantable TRIGGER and REFERENCES
  -- from postgres for both client roles, no grant option for them, no PUBLIC entry, and no
  -- column-level REFERENCES for them.
  foreach v_table in array c_tables loop
    v_oid := to_regclass('public.' || v_table);
    if v_oid is null or (select c.relkind from pg_catalog.pg_class c where c.oid = v_oid) <> 'r' then
      raise exception 'migration_039_refused: table public.% is missing', v_table;
    end if;
    if (select c.relowner from pg_catalog.pg_class c where c.oid = v_oid) <> 'postgres'::regrole then
      raise exception 'migration_039_refused: table public.% is not owned by postgres', v_table;
    end if;
    foreach v_role in array array['anon', 'authenticated'] loop
      if (select count(*) from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
          where c.oid = v_oid and a.grantee = v_role::regrole and a.grantor = 'postgres'::regrole
            and not a.is_grantable and a.privilege_type in ('REFERENCES', 'TRIGGER')) <> 2 then
        raise exception 'migration_039_refused: public.% does not grant exactly TRIGGER and REFERENCES to % as audited', v_table, v_role;
      end if;
      if exists (select 1 from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
          where c.oid = v_oid and a.grantee = v_role::regrole and (a.is_grantable or a.grantor <> 'postgres'::regrole)) then
        raise exception 'migration_039_refused: public.% has an unexpected grant option or grantor for %', v_table, v_role;
      end if;
      if exists (select 1 from pg_catalog.pg_attribute at, pg_catalog.aclexplode(at.attacl) a
          where at.attrelid = v_oid and at.attacl is not null and a.grantee = v_role::regrole and a.privilege_type = 'REFERENCES') then
        raise exception 'migration_039_refused: public.% has column-level REFERENCES for %', v_table, v_role;
      end if;
    end loop;
    if exists (select 1 from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a where c.oid = v_oid and a.grantee = 0) then
      raise exception 'migration_039_refused: public.% has a PUBLIC grant', v_table;
    end if;
  end loop;

  -- 0c. No other public table grants TRIGGER or REFERENCES to a client role (the audited list is complete).
  if exists (select 1 from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
        and not (c.relname = any (c_tables))
        and a.grantee in ('anon'::regrole, 'authenticated'::regrole) and a.privilege_type in ('REFERENCES', 'TRIGGER')) then
    raise exception 'migration_039_refused: another public table grants TRIGGER or REFERENCES to a client role';
  end if;

  -- 0d. The two migration 018 trigger functions: exact bodies and properties, attached by their
  -- triggers, executable by PUBLIC, anon and authenticated (non-grantable, granted by postgres)
  -- and by no grantee other than postgres and service_role.
  for v_fn, v_privileges in
    select to_regprocedure(f.sig), array[f.md5] from (values
      ('public.set_generated_content_sha256()', 'd645e653449ff6788d616d9c7f1a8164'),
      ('public.prevent_generated_content_identity_changes()', '884fc457feb1e4d66052bbd7f3b8dddd')) as f(sig, md5)
  loop
    if v_fn is null or not exists (select 1 from pg_catalog.pg_proc p
        where p.oid = v_fn
          and md5(replace(p.prosrc, chr(13), '')) = v_privileges[1]
          and p.proowner = 'postgres'::regrole
          and not p.prosecdef
          and p.prorettype = 'trigger'::regtype
          and p.proconfig = array['search_path=""']) then
      raise exception 'migration_039_refused: a migration 018 trigger function is missing or altered';
    end if;
    if (select count(*) from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
        where p.oid = v_fn and a.privilege_type = 'EXECUTE' and a.grantor = 'postgres'::regrole and not a.is_grantable
          and a.grantee in (0, 'anon'::regrole, 'authenticated'::regrole)) <> 3 then
      raise exception 'migration_039_refused: a migration 018 trigger function is not executable by PUBLIC, anon and authenticated as audited';
    end if;
    if exists (select 1 from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
        where p.oid = v_fn and a.grantee not in (0, 'anon'::regrole, 'authenticated'::regrole, 'postgres'::regrole, 'service_role'::regrole)) then
      raise exception 'migration_039_refused: a migration 018 trigger function has an unexpected grantee';
    end if;
  end loop;

  if (select count(*) from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.generated_content'::regclass and not t.tgisinternal and t.tgenabled = 'O'
        and ((t.tgname = 'set_generated_content_sha256' and t.tgfoid = 'public.set_generated_content_sha256()'::regprocedure and t.tgtype = 7)
          or (t.tgname = 'prevent_generated_content_identity_changes'
              and t.tgfoid = 'public.prevent_generated_content_identity_changes()'::regprocedure and t.tgtype = 19))) <> 2
    or (select count(*) from pg_catalog.pg_trigger t
        where t.tgfoid in ('public.set_generated_content_sha256()'::regprocedure, 'public.prevent_generated_content_identity_changes()'::regprocedure)) <> 2 then
    raise exception 'migration_039_refused: the migration 018 triggers are missing, disabled or altered';
  end if;

  -- 0e. The default privileges of postgres-created tables in public: one row, granting the client
  -- roles every table privilege (non-grantable, granted by postgres).
  select d.oid into v_defacl from pg_catalog.pg_default_acl d
  where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace and d.defaclobjtype = 'r';
  if v_defacl is null then
    raise exception 'migration_039_refused: postgres has no default table privileges in schema public';
  end if;
  foreach v_role in array array['anon', 'authenticated'] loop
    select array_agg(a.privilege_type::text order by a.privilege_type) into v_privileges
    from pg_catalog.pg_default_acl d, pg_catalog.aclexplode(d.defaclacl) a
    where d.oid = v_defacl and a.grantee = v_role::regrole and a.grantor = 'postgres'::regrole and not a.is_grantable;
    if v_privileges is distinct from (select array_agg(p order by p) from unnest(v_all_table_privileges) p)
      or exists (select 1 from pg_catalog.pg_default_acl d, pg_catalog.aclexplode(d.defaclacl) a
          where d.oid = v_defacl and a.grantee = v_role::regrole and (a.is_grantable or a.grantor <> 'postgres'::regrole)) then
      raise exception 'migration_039_refused: the default table privileges for % in schema public are not as audited', v_role;
    end if;
  end loop;
end $$;

-- 1. The change, inside one block that compares a complete before/after snapshot of every table,
-- column, function and default ACL entry: exactly the approved entries disappear, nothing else
-- changes. The statements are the approved ones only.

do $$
declare
  c_tables constant text[] := array[
    'achievements', 'ai_usage_records', 'audit_logs', 'automation_rules', 'campaigns', 'companies',
    'content_reviews', 'cron_job_locks', 'departments', 'employee_achievements', 'employee_import_batches',
    'employee_import_errors', 'employee_invitations', 'flashcards', 'generated_content', 'learning_modules',
    'notification_deliveries', 'notification_preferences', 'notifications', 'quiz_questions', 'scenarios'
  ];
  -- Every ACL entry (expanded with aclexplode; absent ACLs as their built-in default) of public
  -- relations, public columns, public functions and all default privileges.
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
  v_before text[];
  v_after text[];
  v_expected_removed text[];
  v_removed text[];
  v_added text[];
begin
  execute c_snapshot into v_before;

  revoke references, trigger on table
    public.achievements, public.ai_usage_records, public.audit_logs, public.automation_rules, public.campaigns,
    public.companies, public.content_reviews, public.cron_job_locks, public.departments, public.employee_achievements,
    public.employee_import_batches, public.employee_import_errors, public.employee_invitations, public.flashcards,
    public.generated_content, public.learning_modules, public.notification_deliveries, public.notification_preferences,
    public.notifications, public.quiz_questions, public.scenarios
  from anon, authenticated;

  revoke execute on function public.set_generated_content_sha256(), public.prevent_generated_content_identity_changes()
    from public, anon, authenticated;

  alter default privileges for role postgres in schema public revoke references, trigger on tables from anon, authenticated;

  execute c_snapshot into v_after;

  select array_agg(e order by e) into v_expected_removed from (
    select 'table|public.' || t || '|' || r || '|' || p || '|postgres|false' as e
    from unnest(c_tables) t, unnest(array['anon', 'authenticated']) r, unnest(array['REFERENCES', 'TRIGGER']) p
    union all
    select 'function|public.' || f || '|' || r || '|EXECUTE|postgres|false'
    from unnest(array['set_generated_content_sha256()', 'prevent_generated_content_identity_changes()']) f,
         unnest(array['PUBLIC', 'anon', 'authenticated']) r
    union all
    select 'default|postgres|public|r|' || r || '|' || p || '|postgres|false'
    from unnest(array['anon', 'authenticated']) r, unnest(array['REFERENCES', 'TRIGGER']) p
  ) x;

  select coalesce(array_agg(e order by e), '{}') into v_removed from (select unnest(v_before) except select unnest(v_after)) x(e);
  select coalesce(array_agg(e order by e), '{}') into v_added from (select unnest(v_after) except select unnest(v_before)) x(e);

  if cardinality(v_expected_removed) <> 94 or v_removed is distinct from v_expected_removed then
    raise exception 'migration_039_failed: the removed privileges are not exactly the approved 94 entries';
  end if;
  if cardinality(v_added) <> 0 then
    raise exception 'migration_039_failed: a privilege was added';
  end if;
end $$;

-- 2. Confirm the effective result (has_*_privilege, not ACL text).

do $$
declare
  c_tables constant text[] := array[
    'achievements', 'ai_usage_records', 'audit_logs', 'automation_rules', 'campaigns', 'companies',
    'content_reviews', 'cron_job_locks', 'departments', 'employee_achievements', 'employee_import_batches',
    'employee_import_errors', 'employee_invitations', 'flashcards', 'generated_content', 'learning_modules',
    'notification_deliveries', 'notification_preferences', 'notifications', 'quiz_questions', 'scenarios'
  ];
begin
  if exists (select 1 from unnest(c_tables) t, unnest(array['anon', 'authenticated']) r, unnest(array['REFERENCES', 'TRIGGER']) p
      where has_table_privilege(r, ('public.' || t)::regclass, p) or has_any_column_privilege(r, ('public.' || t)::regclass, 'REFERENCES')) then
    raise exception 'migration_039_failed: a client role still holds TRIGGER or REFERENCES on a target table';
  end if;

  if exists (select 1 from pg_catalog.pg_class c, unnest(array['anon', 'authenticated']) r
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
        and (has_table_privilege(r, c.oid, 'TRIGGER') or has_table_privilege(r, c.oid, 'REFERENCES'))) then
    raise exception 'migration_039_failed: a client role still holds TRIGGER or REFERENCES on a public table';
  end if;

  if exists (select 1 from unnest(array['public.set_generated_content_sha256()', 'public.prevent_generated_content_identity_changes()']) f,
        unnest(array['anon', 'authenticated']) r
      where has_function_privilege(r, f::regprocedure, 'EXECUTE'))
    or exists (select 1 from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
      where p.oid in ('public.set_generated_content_sha256()'::regprocedure, 'public.prevent_generated_content_identity_changes()'::regprocedure)
        and a.grantee = 0) then
    raise exception 'migration_039_failed: PUBLIC or a client role can still execute a migration 018 trigger function';
  end if;

  if not (has_function_privilege('service_role', 'public.set_generated_content_sha256()', 'EXECUTE')
      and has_function_privilege('service_role', 'public.prevent_generated_content_identity_changes()', 'EXECUTE')
      and has_function_privilege('postgres', 'public.set_generated_content_sha256()', 'EXECUTE')
      and has_function_privilege('postgres', 'public.prevent_generated_content_identity_changes()', 'EXECUTE')) then
    raise exception 'migration_039_failed: service_role or postgres lost EXECUTE on a migration 018 trigger function';
  end if;

  if exists (select 1 from pg_catalog.pg_default_acl d, pg_catalog.aclexplode(d.defaclacl) a
      where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace and d.defaclobjtype = 'r'
        and a.grantee in ('anon'::regrole, 'authenticated'::regrole) and a.privilege_type in ('REFERENCES', 'TRIGGER')) then
    raise exception 'migration_039_failed: the default table privileges still grant TRIGGER or REFERENCES to a client role';
  end if;

  if (select count(*) from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.generated_content'::regclass and t.tgenabled = 'O'
        and t.tgname in ('set_generated_content_sha256', 'prevent_generated_content_identity_changes')) <> 2 then
    raise exception 'migration_039_failed: a migration 018 trigger is missing or disabled';
  end if;
end $$;
