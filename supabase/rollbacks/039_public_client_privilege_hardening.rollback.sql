-- ROLLBACK for migration 039_public_client_privilege_hardening.sql. NOT a migration: run manually
-- only, as postgres (so the restored grants have postgres as grantor, exactly as before), for example:
--   psql -v ON_ERROR_STOP=1 -U postgres -f 039_public_client_privilege_hardening.rollback.sql
--
-- Restores exactly the 94 privilege entries migration 039 removed, none of them grantable (as the
-- originals were not): TRIGGER and REFERENCES on the same 21 tables to anon and authenticated;
-- EXECUTE on public.set_generated_content_sha256() and
-- public.prevent_generated_content_identity_changes() to PUBLIC, anon and authenticated; TRIGGER and
-- REFERENCES in the default privileges of postgres-created tables in schema public for anon and
-- authenticated. The change block refuses unless exactly these entries are added and nothing else
-- changes. Untouched: migrations 020, 037 and 038 (the legacy per-row workflow stays locked), every
-- other privilege, RLS, ownership, functions and triggers. Rolling back re-exposes the privilege
-- surface found in Stage R10.2-5.

begin;

-- 0. Refuse unless the database is exactly in the post-039 state.

do $$
declare
  c_tables constant text[] := array[
    'achievements', 'ai_usage_records', 'audit_logs', 'automation_rules', 'campaigns', 'companies',
    'content_reviews', 'cron_job_locks', 'departments', 'employee_achievements', 'employee_import_batches',
    'employee_import_errors', 'employee_invitations', 'flashcards', 'generated_content', 'learning_modules',
    'notification_deliveries', 'notification_preferences', 'notifications', 'quiz_questions', 'scenarios'
  ];
  v_all_table_privileges text[] := array['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE']
    || case when current_setting('server_version_num')::integer >= 170000 then array['MAINTAIN'] else array[]::text[] end;
  v_table text;
  v_oid oid;
  v_role text;
  v_privileges text[];
  v_defacl oid;
begin
  if current_user <> 'postgres' then
    raise exception 'rollback_039_refused: run this rollback as postgres';
  end if;

  foreach v_table in array c_tables loop
    v_oid := to_regclass('public.' || v_table);
    if v_oid is null or (select c.relowner from pg_catalog.pg_class c where c.oid = v_oid) <> 'postgres'::regrole then
      raise exception 'rollback_039_refused: table public.% is missing or not owned by postgres', v_table;
    end if;
    if exists (select 1 from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
        where c.oid = v_oid and a.grantee in ('anon'::regrole, 'authenticated'::regrole) and a.privilege_type in ('REFERENCES', 'TRIGGER')) then
      raise exception 'rollback_039_refused: public.% already grants TRIGGER or REFERENCES to a client role', v_table;
    end if;
  end loop;

  if to_regprocedure('public.set_generated_content_sha256()') is null
    or to_regprocedure('public.prevent_generated_content_identity_changes()') is null
    or not exists (select 1 from pg_catalog.pg_proc p where p.oid = 'public.set_generated_content_sha256()'::regprocedure
        and md5(replace(p.prosrc, chr(13), '')) = 'd645e653449ff6788d616d9c7f1a8164')
    or not exists (select 1 from pg_catalog.pg_proc p where p.oid = 'public.prevent_generated_content_identity_changes()'::regprocedure
        and md5(replace(p.prosrc, chr(13), '')) = '884fc457feb1e4d66052bbd7f3b8dddd') then
    raise exception 'rollback_039_refused: a migration 018 trigger function is missing or altered';
  end if;
  if exists (select 1 from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
      where p.oid in ('public.set_generated_content_sha256()'::regprocedure, 'public.prevent_generated_content_identity_changes()'::regprocedure)
        and a.grantee in (0, 'anon'::regrole, 'authenticated'::regrole)) then
    raise exception 'rollback_039_refused: PUBLIC or a client role can already execute a migration 018 trigger function';
  end if;

  select d.oid into v_defacl from pg_catalog.pg_default_acl d
  where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace and d.defaclobjtype = 'r';
  if v_defacl is null then
    raise exception 'rollback_039_refused: postgres has no default table privileges in schema public';
  end if;
  foreach v_role in array array['anon', 'authenticated'] loop
    select array_agg(a.privilege_type::text order by a.privilege_type) into v_privileges
    from pg_catalog.pg_default_acl d, pg_catalog.aclexplode(d.defaclacl) a
    where d.oid = v_defacl and a.grantee = v_role::regrole and a.grantor = 'postgres'::regrole and not a.is_grantable;
    if v_privileges is distinct from (select array_agg(p order by p) from unnest(v_all_table_privileges) p where p not in ('REFERENCES', 'TRIGGER')) then
      raise exception 'rollback_039_refused: the default table privileges for % in schema public are not the post-039 state', v_role;
    end if;
  end loop;
end $$;

-- 1. Restore exactly the removed entries (no grant option), verified by a complete snapshot diff.

do $$
declare
  c_tables constant text[] := array[
    'achievements', 'ai_usage_records', 'audit_logs', 'automation_rules', 'campaigns', 'companies',
    'content_reviews', 'cron_job_locks', 'departments', 'employee_achievements', 'employee_import_batches',
    'employee_import_errors', 'employee_invitations', 'flashcards', 'generated_content', 'learning_modules',
    'notification_deliveries', 'notification_preferences', 'notifications', 'quiz_questions', 'scenarios'
  ];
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
  v_expected_added text[];
  v_removed text[];
  v_added text[];
begin
  execute c_snapshot into v_before;

  grant references, trigger on table
    public.achievements, public.ai_usage_records, public.audit_logs, public.automation_rules, public.campaigns,
    public.companies, public.content_reviews, public.cron_job_locks, public.departments, public.employee_achievements,
    public.employee_import_batches, public.employee_import_errors, public.employee_invitations, public.flashcards,
    public.generated_content, public.learning_modules, public.notification_deliveries, public.notification_preferences,
    public.notifications, public.quiz_questions, public.scenarios
  to anon, authenticated;

  grant execute on function public.set_generated_content_sha256(), public.prevent_generated_content_identity_changes()
    to public, anon, authenticated;

  alter default privileges for role postgres in schema public grant references, trigger on tables to anon, authenticated;

  execute c_snapshot into v_after;

  select array_agg(e order by e) into v_expected_added from (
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

  select coalesce(array_agg(e order by e), '{}') into v_added from (select unnest(v_after) except select unnest(v_before)) x(e);
  select coalesce(array_agg(e order by e), '{}') into v_removed from (select unnest(v_before) except select unnest(v_after)) x(e);

  if cardinality(v_expected_added) <> 94 or v_added is distinct from v_expected_added then
    raise exception 'rollback_039_failed: the restored privileges are not exactly the 94 entries migration 039 removed';
  end if;
  if cardinality(v_removed) <> 0 then
    raise exception 'rollback_039_failed: a privilege was removed';
  end if;
end $$;

-- 2. Confirm the result and that the review protections are untouched.

do $$
begin
  if not (has_table_privilege('anon', 'public.audit_logs', 'TRIGGER') and has_table_privilege('authenticated', 'public.generated_content', 'REFERENCES')
      and has_function_privilege('anon', 'public.set_generated_content_sha256()', 'EXECUTE')
      and has_function_privilege('authenticated', 'public.prevent_generated_content_identity_changes()', 'EXECUTE')) then
    raise exception 'rollback_039_failed: the restored privileges are not effective';
  end if;

  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.review_generated_content(uuid, uuid, text, text, text, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '64d673c490bc2eb916ff1a04fdbefa64') then
    raise exception 'rollback_039_failed: the migration 037 lockdown is not installed';
  end if;

  if (select count(*) from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.generated_content'::regclass and t.tgenabled = 'O'
        and t.tgname in ('guard_generated_content_status_transition', 'set_generated_content_sha256', 'prevent_generated_content_identity_changes')) <> 3 then
    raise exception 'rollback_039_failed: a generated_content guard, hash or immutability trigger is missing or disabled';
  end if;
end $$;

commit;
