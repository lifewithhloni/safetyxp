-- ROLLBACK for migration 049_revoke_client_content_truncate.sql. NOT a migration: run manually only, as
-- postgres (so the restored grants have postgres as grantor, exactly as before), for example:
--   psql -v ON_ERROR_STOP=1 -U postgres -f 049_revoke_client_content_truncate.rollback.sql
-- Order: run this before the 048 rollback.
--
-- Restores exactly the 8 privilege entries migration 049 removed, none of them grantable (as the originals
-- were not): TRUNCATE on public.learning_modules, public.quiz_questions, public.scenarios and
-- public.flashcards to anon and authenticated. The change block refuses unless exactly these entries are
-- added and nothing else changes. Untouched: every other privilege and role, default privileges, RLS,
-- ownership, functions and triggers. Rolling back re-exposes the client TRUNCATE surface found in T6.1;
-- the 042 and 047 statement-level TRUNCATE guards then again bound it.

begin;

-- 0. Refuse unless the database is exactly in the post-049 state.

do $$
declare
  c_tables constant text[] := array['learning_modules', 'quiz_questions', 'scenarios', 'flashcards'];
  c_clients constant text[] := array['anon', 'authenticated'];
  v_all text[] := array['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE']
    || case when current_setting('server_version_num')::integer >= 170000 then array['MAINTAIN'] else array[]::text[] end;
  -- What the client roles hold after 049: everything except REFERENCES, TRIGGER and TRUNCATE.
  v_client text[];
  v_expected text[];
  v_actual text[];
  v_table text;
  v_oid oid;
  v_role text;
begin
  if current_user <> 'postgres' then
    raise exception 'rollback_049_refused: run this rollback as postgres';
  end if;

  select array_agg(p order by p) into v_client from unnest(v_all) p where p not in ('REFERENCES', 'TRIGGER', 'TRUNCATE');

  foreach v_table in array c_tables loop
    v_oid := to_regclass('public.' || v_table);
    if v_oid is null or (select c.relkind from pg_catalog.pg_class c where c.oid = v_oid) <> 'r'
      or (select c.relowner from pg_catalog.pg_class c where c.oid = v_oid) <> 'postgres'::regrole then
      raise exception 'rollback_049_refused: table public.% is missing or not owned by postgres', v_table;
    end if;

    if exists (select 1 from pg_catalog.pg_class c,
          pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
        where c.oid = v_oid and a.grantee = 0) then
      raise exception 'rollback_049_refused: public.% has a PUBLIC grant', v_table;
    end if;

    foreach v_role in array c_clients loop
      if exists (select 1 from pg_catalog.pg_class c,
            pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
          where c.oid = v_oid and a.grantee = v_role::regrole and (a.is_grantable or a.grantor <> 'postgres'::regrole)) then
        raise exception 'rollback_049_refused: public.% has an unexpected grant option or grantor for %', v_table, v_role;
      end if;
      if exists (select 1 from pg_catalog.pg_class c,
            pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
          where c.oid = v_oid and a.grantee = v_role::regrole and a.privilege_type = 'TRUNCATE') then
        raise exception 'rollback_049_refused: public.% already grants TRUNCATE to % (049 is not applied)', v_table, v_role;
      end if;
    end loop;

    -- The complete table ACL is exactly the post-049 state.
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
      raise exception 'rollback_049_refused: the ACL of public.% is not the post-049 state', v_table;
    end if;
  end loop;
end $$;

-- 1. The change, compared against a complete before/after snapshot (the same one migration 049 uses).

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
  v_before text[];
  v_after text[];
  v_expected_added text[];
  v_removed text[];
  v_added text[];
begin
  execute c_snapshot into v_before;

  grant truncate on table
    public.learning_modules, public.quiz_questions, public.scenarios, public.flashcards
  to anon, authenticated;

  execute c_snapshot into v_after;

  select array_agg(e order by e) into v_expected_added from (
    select 'table|public.' || t || '|' || r || '|TRUNCATE|postgres|false' as e
    from unnest(c_tables) t, unnest(c_clients) r
  ) x;

  select coalesce(array_agg(e order by e), '{}') into v_removed from (select unnest(v_before) except select unnest(v_after)) x(e);
  select coalesce(array_agg(e order by e), '{}') into v_added from (select unnest(v_after) except select unnest(v_before)) x(e);

  if cardinality(v_expected_added) <> 8 or v_added is distinct from v_expected_added then
    raise exception 'rollback_049_failed: the restored privileges are not exactly the 8 entries migration 049 removed';
  end if;
  if cardinality(v_removed) <> 0 then
    raise exception 'rollback_049_failed: a privilege was removed';
  end if;

  if exists (select 1 from unnest(c_tables) t, unnest(c_clients) r
      where not has_table_privilege(r, ('public.' || t)::regclass, 'TRUNCATE')) then
    raise exception 'rollback_049_failed: a client role did not regain TRUNCATE on a target table';
  end if;
end $$;

commit;
