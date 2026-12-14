// Tests for migration 045 (campaign publication and assignment serialisation, defects D1, D2, D3) and its
// rollback. Applies the real migration files 001-045 and the real 045 rollback to an in-process Postgres
// (PGlite) on top of a minimal stub of the Supabase platform. Never connects to a Supabase project or any
// other database, and writes nothing to disk.
//
// Limitation: PGlite is a single connection, so the races themselves (two sessions) cannot run here; they
// are covered by the separate real-PostgreSQL concurrency validation. This suite proves the preconditions,
// the exact function changes and their lock protocol (statement order, lock modes, plans that sort before
// locking, rows actually locked by the publication), unchanged behaviour, privileges and the rollback.
//
// Test-only seams (throwaway databases only): altered function bodies, owners, settings, grants and
// triggers for the precondition checks, each restored before the next.
//
// Run: node --test supabase/tests/campaign-publication-serialisation.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_045 = "045_campaign_publication_and_assignment_serialisation.sql";
const ROLLBACK_045 = "045_campaign_publication_and_assignment_serialisation.rollback.sql";

const PUBLISH = "public.publish_campaign(uuid, uuid, uuid)";
const GUARD = "public.guard_campaign_participant_insert()";
const MD5 = {
  publish043: "d0f8b53d4b3d646331ee71eab3227b03",
  guard043: "b2aa58dc675eeb4d179c455c302d3e1b",
  publish045: "505b547a87e66a34626d792db18ea50c",
  guard045: "ac71d19f02bd9713738bef06b3485615",
};
/** Functions 045 relies on without changing them (signature, md5, source migration). */
const DEPENDENCIES = [
  ["public.campaign_publication_issues(uuid)", "90a01e52aaa055cb6b07828805491d09", "043", "campaign_publication_issues"],
  ["public.create_campaign_participant_missions(uuid, uuid)", "1748db276fefb28891de19286be2a900", "043", "create_campaign_participant_missions"],
  ["public.create_missions_for_new_participant()", "15be49b1bc47f8442d41ef0942d9b1a6", "043", "create_missions_for_new_participant"],
  ["public.guard_ai_materialized_content()", "bcbaf3b4a574411ae9adf5affba16a05", "042", "guard_ai_materialized_content"],
  ["public.guard_campaign_content_evidence()", "06c41faab4e6239c8fecd921bd4728b1", "043", "guard_campaign_content_evidence"],
];
/** Earlier pins that 045 must leave untouched (038-044). */
const EARLIER_PINS = [
  ["public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)", "46d83941f48ec3780c440bc24ee0194b"],
  ["public.is_campaign_participant(uuid)", "cfb462b07dee8c3362609fb99d41e272"],
  ["public.admit_ai_generation_job(uuid, uuid, uuid, uuid, uuid, boolean, text, smallint)", "ee682d7a07ac0431c38b832a5edac2ea"],
  ["public.materialize_ai_generation_package(uuid, uuid, uuid, uuid)", "9c1d9e4273a599b34170019e84b2993d"],
  ["public.guard_campaign_lifecycle()", "7b49166d6091fba9c218c89731f1f433"],
  ["public.archive_campaign(uuid, uuid, uuid)", "c74dbe97aaa490dfe4756ea767af887c"],
];

/** The exact text 045 inserts into publish_campaign and the exact eligibility change in the guard. */
const LOCK_BLOCK = [
  "  -- Migration 045 (D1, D2): hold every content row of the campaign before the publication check, so no",
  "  -- edit, deletion or insertion can change what is published after it was validated. Fixed order:",
  "  -- modules first (deleting a module cascades into the other three tables), then quiz questions,",
  "  -- scenarios and flashcards; ascending id within each table (ORDER BY is applied before locking).",
  "  perform 1 from public.learning_modules m where m.campaign_id = p_campaign_id order by m.id for no key update;",
  "  perform 1 from public.quiz_questions q where q.campaign_id = p_campaign_id order by q.id for share;",
  "  perform 1 from public.scenarios s where s.campaign_id = p_campaign_id order by s.id for share;",
  "  perform 1 from public.flashcards f where f.campaign_id = p_campaign_id order by f.id for share;",
  "",
].join("\n") + "\n";
const LOCK_STATEMENTS = LOCK_BLOCK.split("\n").filter((line) => line.startsWith("  perform 1")).map((line) => line.trim());
const GUARD_DECL_043 = "declare\n  v_status text;\n  v_company uuid;\nbegin\n";
const GUARD_DECL_045 = "declare\n  v_status text;\n  v_company uuid;\n  v_role text;\n  v_employee_company uuid;\n  v_deactivated_at timestamptz;\nbegin\n";
const GUARD_ELIGIBILITY_043 = "  if not exists (select 1 from public.profiles p\n      where p.id = new.employee_id and p.role = 'employee' and p.company_id = v_company and p.deactivated_at is null) then\n    raise exception 'participant_ineligible';\n  end if;\n";
const GUARD_ELIGIBILITY_045 = [
  "  -- Migration 045 (D3): FOR SHARE on the employee's profile conflicts with a deactivation in progress",
  "  -- (FOR UPDATE, then the update of the deactivation fields), so this waits for it and decides on the",
  "  -- latest row; and a deactivation waits until this assignment and its missions are committed.",
  "  select p.role, p.company_id, p.deactivated_at into v_role, v_employee_company, v_deactivated_at",
  "  from public.profiles p where p.id = new.employee_id",
  "  for share;",
  "  if not found or v_role is distinct from 'employee' or v_employee_company is distinct from v_company",
  "    or v_deactivated_at is not null then",
  "    raise exception 'participant_ineligible';",
  "  end if;",
].join("\n") + "\n";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN = "a0000000-0000-4000-8000-00000000000a";
const EMPLOYEE = "a0000000-0000-4000-8000-00000000000c";
const EMPLOYEE2 = "a0000000-0000-4000-8000-00000000000d";
const EMPLOYEE3 = "a0000000-0000-4000-8000-00000000000f";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000e";
const EMPLOYEE_B = "a0000000-0000-4000-8000-000000000012";

const SUPABASE_STUB = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN BYPASSRLS;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

  CREATE SCHEMA auth;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
    AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE
    AS $$ SELECT nullif(current_setting('request.jwt.claim.role', true), '') $$;

  CREATE SCHEMA storage;
  GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
  CREATE TABLE storage.buckets (
    id text PRIMARY KEY, name text NOT NULL UNIQUE, owner uuid, created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(), public boolean DEFAULT false, avif_autodetection boolean DEFAULT false,
    file_size_limit bigint, allowed_mime_types text[], type text NOT NULL DEFAULT 'STANDARD'
  );
  ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;
  CREATE TABLE storage.objects (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text REFERENCES storage.buckets (id), name text,
    owner uuid, version text, metadata jsonb, UNIQUE (bucket_id, name)
  );
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  GRANT ALL ON storage.objects TO anon, authenticated, service_role;
`;

function migrationSql(name) {
  const sql = readFileSync(new URL(name, MIGRATIONS_DIR), "utf8");
  return name.startsWith("001_")
    ? sql.replace(/create extension if not exists pgcrypto;/i, "-- pgcrypto is not available in PGlite; 001 only uses core gen_random_uuid()")
    : sql;
}
const migration045 = () => readFileSync(new URL(MIGRATION_045, MIGRATIONS_DIR), "utf8");
const rollback045 = () => readFileSync(new URL(ROLLBACK_045, ROLLBACKS_DIR), "utf8");
const sourceOf = (prefix) => readFileSync(new URL(MIGRATIONS.find((name) => name.startsWith(`${prefix}_`)), MIGRATIONS_DIR), "utf8").replace(/\r/g, "");
const md5 = (text) => createHash("md5").update(text.replace(/\r/g, "")).digest("hex");

/** The exact CREATE FUNCTION statement of `name` in migration `prefix`, as CREATE OR REPLACE (restores a body). */
function originalStatement(prefix, name) {
  const source = sourceOf(prefix);
  const start = source.indexOf(`create function public.${name}(`);
  const end = source.indexOf("$fn$;", source.indexOf("$fn$", start) + 4) + 5;
  return source.slice(start, end).replace(/^create function /, "create or replace function ");
}
/** The same statement with a harmless extra comment in the body: a different md5, identical behaviour. */
const alteredStatement = (prefix, name) => originalStatement(prefix, name).replace("\nbegin\n", "\nbegin\n  -- altered\n");

async function createDatabase(through = "045") {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) {
    await db.exec(migrationSql(name));
    if (name.startsWith("001_")) {
      await db.exec(`
        INSERT INTO auth.users (id, email) SELECT u, u || '@example.test' FROM unnest(ARRAY['${[ADMIN, EMPLOYEE, EMPLOYEE2, EMPLOYEE3, ADMIN_B, EMPLOYEE_B].join("','")}']::uuid[]) u;
        INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A'), ('${COMPANY_B}', 'B');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN}', '${COMPANY}', 'admin@a.test', 'A', 'Admin', 'admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES
          ('${EMPLOYEE}', '${COMPANY}', 'e1@a.test', 'A', 'Employee', 'employee'),
          ('${EMPLOYEE2}', '${COMPANY}', 'e2@a.test', 'A', 'Employee2', 'employee'),
          ('${EMPLOYEE3}', '${COMPANY}', 'e3@a.test', 'A', 'Employee3', 'employee');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN_B}', '${COMPANY_B}', 'admin@b.test', 'B', 'Admin', 'admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${EMPLOYEE_B}', '${COMPANY_B}', 'e@b.test', 'B', 'Employee', 'employee');
      `);
    }
  }
  return db;
}

async function as(db, sql, params = [], role = "service_role") {
  await db.exec(`SET ROLE ${role}`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("RESET ROLE");
  }
}

async function asUser(db, userId, sql, params = [], role = "authenticated") {
  await db.exec("BEGIN");
  try {
    await db.exec(`SET LOCAL ROLE ${role}`);
    if (userId) await db.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId]);
    const result = await db.query(sql, params);
    await db.exec("COMMIT");
    return result;
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
}

async function deactivate(db, profileId) {
  await db.exec(`BEGIN;
    SELECT set_config('safetyxp.profile_state', '${profileId}:deactivate', true);
    UPDATE public.profiles SET deactivated_at = now(), deactivated_by = '${ADMIN}', deactivation_reason = 'other' WHERE id = '${profileId}';
    COMMIT;`);
}

const count = async (db, sql, params = []) => Number(Object.values((await db.query(sql, params)).rows[0])[0]);
const prosrc = async (db, signature) => (await db.query(`SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure($1)`, [signature])).rows[0]?.prosrc;
const md5Of = async (db, signature) => (await db.query(`SELECT md5(replace(prosrc, chr(13), '')) AS m FROM pg_proc WHERE oid = to_regprocedure($1)`, [signature])).rows[0]?.m;
const properties = async (db, signature) => (await db.query(`
  SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS secdef, p.proconfig::text AS config,
         (SELECT string_agg(CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type, ',' ORDER BY 1)
            FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee <> p.proowner) AS grants
  FROM pg_proc p WHERE p.oid = to_regprocedure($1)`, [signature])).rows[0];

/** A draft campaign with publishable manual content (`modules` lesson modules) and optional participants. */
async function campaign(db, { modules = 2, participants = [] } = {}) {
  const id = randomUUID();
  await db.query(`INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline) VALUES ($1, $2, 'Campaign', '2027-01-31T00:00:00Z', '2027-01-29T00:00:00Z')`, [id, COMPANY]);
  for (let i = 1; i <= modules; i += 1) await db.query(`INSERT INTO public.learning_modules (campaign_id, title, content, order_index) VALUES ($1, $2, 'Lesson text', $3)`, [id, `Module ${i}`, i]);
  await db.query(`INSERT INTO public.quiz_questions (campaign_id, question, options, correct_answer) VALUES ($1, 'Q?', '["Yes","No"]', 'Yes')`, [id]);
  await db.query(`INSERT INTO public.scenarios (campaign_id, title, situation, options, correct_response) VALUES ($1, 'S', 'x', '["Act","Wait"]', 'Act')`, [id]);
  await db.query(`INSERT INTO public.flashcards (campaign_id, front, back) VALUES ($1, 'F', 'B')`, [id]);
  for (const employee of participants) await asUser(db, ADMIN, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [id, employee]);
  return id;
}
const publish = async (db, id, actor = ADMIN, company = COMPANY) => (await as(db, `SELECT public.publish_campaign($1, $2, $3) AS r`, [actor, company, id])).rows[0].r;
const archive = async (db, id) => (await as(db, `SELECT public.archive_campaign($1, $2, $3) AS r`, [ADMIN, COMPANY, id])).rows[0].r;
const assign = (db, id, employees) => asUser(db, ADMIN, `INSERT INTO public.campaign_participants (campaign_id, employee_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT (campaign_id, employee_id) DO NOTHING`, [id, employees]);

/** Catalog (and, optionally, data) fingerprint of everything 045 must not touch, plus the two functions. */
async function snapshot(db, { data = false } = {}) {
  const queries = {
    functions: `SELECT p.oid::regprocedure::text || '|' || md5(replace(p.prosrc, chr(13), '')) || '|' || pg_get_userbyid(p.proowner) || '|' || p.prosecdef || '|' || coalesce(p.proconfig::text, '') || '|' || coalesce(p.proacl::text, '') AS x FROM pg_proc p WHERE p.pronamespace IN ('public'::regnamespace, 'auth'::regnamespace)`,
    comments: `SELECT objoid::regprocedure::text || '|' || md5(description) AS x FROM pg_description WHERE classoid = 'pg_proc'::regclass AND objoid IN (SELECT oid FROM pg_proc WHERE pronamespace = 'public'::regnamespace)`,
    triggers: `SELECT tgrelid::regclass::text || '|' || tgname || '|' || tgenabled::text || '|' || tgtype || '|' || tgfoid::regprocedure::text AS x FROM pg_trigger WHERE NOT tgisinternal`,
    policies: `SELECT schemaname || '.' || tablename || '|' || policyname || '|' || cmd || '|' || roles::text || '|' || md5(coalesce(qual, '')) || '|' || md5(coalesce(with_check, '')) AS x FROM pg_policies`,
    relations: `SELECT c.oid::regclass::text || '|' || c.relkind::text || '|' || pg_get_userbyid(c.relowner) || '|' || c.relrowsecurity || '|' || c.relforcerowsecurity || '|' || coalesce(c.relacl::text, '') AS x FROM pg_class c WHERE c.relnamespace IN ('public'::regnamespace, 'storage'::regnamespace, 'auth'::regnamespace)`,
    columns: `SELECT a.attrelid::regclass::text || '.' || a.attname || '|' || format_type(a.atttypid, a.atttypmod) || '|' || a.attnotnull || '|' || coalesce(a.attacl::text, '') AS x FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = 'public'::regnamespace AND a.attnum > 0 AND NOT a.attisdropped`,
    constraints: `SELECT conrelid::regclass::text || '|' || conname || '|' || md5(pg_get_constraintdef(oid)) AS x FROM pg_constraint WHERE connamespace = 'public'::regnamespace`,
    defaults: `SELECT defaclrole::regrole::text || '|' || defaclobjtype::text || '|' || defaclacl::text AS x FROM pg_default_acl`,
  };
  if (data) {
    for (const table of ["campaigns", "learning_modules", "quiz_questions", "scenarios", "flashcards", "campaign_participants", "daily_missions", "audit_logs", "profiles"]) {
      queries[`data_${table}`] = `SELECT to_jsonb(t)::text AS x FROM public.${table} t`;
    }
  }
  const out = {};
  for (const [key, sql] of Object.entries(queries)) out[key] = (await db.query(sql)).rows.map((row) => row.x).sort();
  return out;
}

// -------------------------------------------------------------------------------------------------

describe("migration 045: files and preconditions", () => {
  it("follows migration 044, with a rollback", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.equal(prefixes.indexOf("045"), prefixes.indexOf("044") + 1);
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_045));
  });

  it("the 043 source still holds the accepted bodies the precondition pins", () => {
    for (const [name, prefix, expected] of [["publish_campaign", "043", MD5.publish043], ["guard_campaign_participant_insert", "043", MD5.guard043],
      ...DEPENDENCIES.map(([, hash, src, fn]) => [fn, src, hash])]) {
      const statement = originalStatement(prefix, name);
      const body = statement.slice(statement.indexOf("$fn$") + 4, statement.lastIndexOf("$fn$"));
      assert.equal(md5(body), expected, name);
    }
  });

  it("refuses without migration 044", async () => {
    const db = await createDatabase("043");
    await assert.rejects(db.exec(migration045()), /migration_045_refused: migration 044 is not installed/);
    assert.equal(await md5Of(db, PUBLISH), MD5.publish043);
  });

  it("refuses every altered body, owner, setting, grant and trigger, changing nothing; then accepts the accepted state", async () => {
    const db = await createDatabase("044");
    await db.exec("CREATE ROLE b7_other NOLOGIN");
    const refuses = async (label, alter, restore, message) => {
      await db.exec(alter);
      const before = [await md5Of(db, PUBLISH), await md5Of(db, GUARD)];
      await assert.rejects(db.exec(migration045()), message, label);
      assert.deepEqual([await md5Of(db, PUBLISH), await md5Of(db, GUARD)], before, `${label}: the refused migration changed nothing`);
      assert.notEqual(before[0], MD5.publish045, `${label}: 045 not installed`);
      await db.exec(restore);
      assert.deepEqual([await md5Of(db, PUBLISH), await md5Of(db, GUARD)], [MD5.publish043, MD5.guard043], `${label}: restored`);
    };
    const bodyRefusal = (sig) => new RegExp(`migration_045_refused: ${sig.replace(/[()]/g, "\\$&")} is missing or is not the accepted implementation`);
    await refuses("publish body", alteredStatement("043", "publish_campaign"), originalStatement("043", "publish_campaign"), bodyRefusal(PUBLISH));
    await refuses("guard body", alteredStatement("043", "guard_campaign_participant_insert"), originalStatement("043", "guard_campaign_participant_insert"), bodyRefusal(GUARD));
    for (const [sig, , prefix, name] of DEPENDENCIES) await refuses(`${name} body`, alteredStatement(prefix, name), originalStatement(prefix, name), bodyRefusal(sig));
    await refuses("publish owner", `ALTER FUNCTION ${PUBLISH} OWNER TO b7_other`, `ALTER FUNCTION ${PUBLISH} OWNER TO postgres`, /migration_045_refused: public\.publish_campaign\(uuid, uuid, uuid\) is not owned by postgres/);
    await refuses("guard owner", `ALTER FUNCTION ${GUARD} OWNER TO b7_other`, `ALTER FUNCTION ${GUARD} OWNER TO postgres`, /migration_045_refused: public\.guard_campaign_participant_insert\(\) is not owned by postgres/);
    await refuses("publish SECURITY INVOKER", `ALTER FUNCTION ${PUBLISH} SECURITY INVOKER`, `ALTER FUNCTION ${PUBLISH} SECURITY DEFINER`, /is not SECURITY DEFINER with an empty search_path/);
    await refuses("guard search_path", `ALTER FUNCTION ${GUARD} SET search_path = public`, `ALTER FUNCTION ${GUARD} SET search_path = ''`, /is not SECURITY DEFINER with an empty search_path/);
    await refuses("publish search_path reset", `ALTER FUNCTION ${PUBLISH} RESET search_path`, `ALTER FUNCTION ${PUBLISH} SET search_path = ''`, /is not SECURITY DEFINER with an empty search_path/);
    await refuses("publish granted to authenticated", `GRANT EXECUTE ON FUNCTION ${PUBLISH} TO authenticated`, `REVOKE EXECUTE ON FUNCTION ${PUBLISH} FROM authenticated`, /publish_campaign is executable by a role other than service_role/);
    await refuses("publish granted to PUBLIC", `GRANT EXECUTE ON FUNCTION ${PUBLISH} TO PUBLIC`, `REVOKE EXECUTE ON FUNCTION ${PUBLISH} FROM PUBLIC`, /publish_campaign is executable by a role other than service_role/);
    await refuses("publish not granted to service_role", `REVOKE EXECUTE ON FUNCTION ${PUBLISH} FROM service_role`, `GRANT EXECUTE ON FUNCTION ${PUBLISH} TO service_role`, /publish_campaign is executable by a role other than service_role/);
    await refuses("guard granted to service_role", `GRANT EXECUTE ON FUNCTION ${GUARD} TO service_role`, `REVOKE EXECUTE ON FUNCTION ${GUARD} FROM service_role`, /guard_campaign_participant_insert is executable by a role other than its owner/);
    const triggerRefusal = /migration_045_refused: a required trigger is missing, disabled or altered/;
    for (const [table, trigger] of [["campaign_participants", "guard_campaign_participant_insert"], ["campaign_participants", "create_missions_for_new_participant"],
      ["campaigns", "guard_campaign_lifecycle"], ["flashcards", "guard_ai_materialized_content"], ["scenarios", "guard_campaign_content_evidence"]]) {
      await refuses(`${table}.${trigger} disabled`, `ALTER TABLE public.${table} DISABLE TRIGGER ${trigger}`, `ALTER TABLE public.${table} ENABLE TRIGGER ${trigger}`, triggerRefusal);
    }
    await refuses("mission trigger missing", "DROP TRIGGER create_missions_for_new_participant ON public.campaign_participants",
      "CREATE TRIGGER create_missions_for_new_participant AFTER INSERT ON public.campaign_participants FOR EACH ROW EXECUTE FUNCTION public.create_missions_for_new_participant()", triggerRefusal);
    await refuses("mission trigger made statement-level", "DROP TRIGGER create_missions_for_new_participant ON public.campaign_participants; CREATE TRIGGER create_missions_for_new_participant AFTER INSERT ON public.campaign_participants FOR EACH STATEMENT EXECUTE FUNCTION public.create_missions_for_new_participant()",
      "DROP TRIGGER create_missions_for_new_participant ON public.campaign_participants; CREATE TRIGGER create_missions_for_new_participant AFTER INSERT ON public.campaign_participants FOR EACH ROW EXECUTE FUNCTION public.create_missions_for_new_participant()", triggerRefusal);
    // Every alteration restored: the accepted state is accepted.
    await db.exec(migration045());
    assert.equal(await md5Of(db, PUBLISH), MD5.publish045);
    assert.equal(await md5Of(db, GUARD), MD5.guard045);
  });

  it("refuses a missing dependency", async () => {
    const db = await createDatabase("044");
    await db.exec("DROP FUNCTION public.campaign_publication_issues(uuid)");
    await assert.rejects(db.exec(migration045()), /migration_045_refused: public\.campaign_publication_issues\(uuid\) is missing or is not the accepted implementation/);
  });

  it("cannot be applied twice", async () => {
    const db = await createDatabase();
    await assert.rejects(db.exec(migration045()), /migration_045_refused: migration 045 is already applied/);
  });
});

describe("migration 045: the replaced functions", () => {
  it("installs the exact new bodies and changes nothing else in the catalog", async () => {
    const db = await createDatabase("044");
    const before = await snapshot(db);
    await db.exec(migration045());
    const after = await snapshot(db);
    assert.equal(await md5Of(db, PUBLISH), MD5.publish045);
    assert.equal(await md5Of(db, GUARD), MD5.guard045);
    for (const key of Object.keys(before)) {
      const removed = before[key].filter((row) => !after[key].includes(row));
      const added = after[key].filter((row) => !before[key].includes(row));
      if (key === "functions") {
        assert.deepEqual(removed.map((row) => row.split("|")[0]).sort(), ["guard_campaign_participant_insert()", "publish_campaign(uuid,uuid,uuid)"], "only the two functions change");
        assert.deepEqual(added.map((row) => row.split("|")[0]).sort(), ["guard_campaign_participant_insert()", "publish_campaign(uuid,uuid,uuid)"]);
        for (const row of added) assert.deepEqual(row.split("|").slice(2), removed.find((r) => r.split("|")[0] === row.split("|")[0]).split("|").slice(2), "owner, SECURITY DEFINER, settings and ACL unchanged");
      } else {
        assert.deepEqual({ removed, added }, { removed: [], added: [] }, key);
      }
    }
  });

  it("D1/D2: publish_campaign = the 043 body plus only the lock block, placed after the status checks and before the check", async () => {
    const db = await createDatabase();
    const source = await prosrc(db, PUBLISH);
    assert.equal(source.split(LOCK_BLOCK).length, 2, "the lock block appears exactly once");
    assert.equal(md5(source.replace(LOCK_BLOCK, "")), MD5.publish043, "everything else is the migration 043 body");
    const at = (text) => { const i = source.indexOf(text); assert.ok(i >= 0, text); return i; };
    const order = [
      at("where c.id = p_campaign_id and c.company_id = p_company_id\n  for update;"),
      at("raise exception 'campaign_not_draft';"),
      ...LOCK_STATEMENTS.map(at),
      at("perform 1 from public.profiles p\n  join public.campaign_participants cp"),
      at("v_issues := public.campaign_publication_issues(p_campaign_id);"),
      at("update public.learning_modules m set status = 'published'"),
      at("public.create_campaign_participant_missions(p_campaign_id, v_participant.employee_id)"),
    ];
    assert.deepEqual(order, [...order].sort((a, b) => a - b), "campaign lock, status checks, modules, quiz, scenarios, flashcards, participants, check, publication, missions");
    assert.match(LOCK_STATEMENTS[0], /^perform 1 from public\.learning_modules m where m\.campaign_id = p_campaign_id order by m\.id for no key update;$/);
    for (const [i, [table, alias]] of [["quiz_questions", "q"], ["scenarios", "s"], ["flashcards", "f"]].entries()) {
      assert.match(LOCK_STATEMENTS[i + 1], new RegExp(`^perform 1 from public\\.${table} ${alias} where ${alias}\\.campaign_id = p_campaign_id order by ${alias}\\.id for share;$`));
    }
  });

  it("D1/D2: each lock query sorts by id before locking (LockRows above the ordered input)", async () => {
    const db = await createDatabase();
    const id = await campaign(db);
    for (const statement of LOCK_STATEMENTS) {
      const query = statement.replace(/^perform 1/, "SELECT 1").replace("p_campaign_id", `'${id}'::uuid`).replace(/;$/, "");
      const plan = (await db.query(`EXPLAIN (COSTS OFF) ${query}`)).rows.map((row) => row["QUERY PLAN"]);
      assert.match(plan[0], /^LockRows/, `${query}\n${plan.join("\n")}`);
      assert.ok(plan.some((line) => /Sort Key: (\w+\.)?id\b/.test(line) || /Index Scan using \w+_pkey/.test(line)), `ordered by id below the lock:\n${plan.join("\n")}`);
    }
  });

  it("D1/D2: the publication holds every content row of the campaign (and 043 did not)", async () => {
    const locked = async (db, id) => {
      await db.exec("BEGIN");
      try {
        await db.exec("SET LOCAL ROLE service_role");
        const result = (await db.query(`SELECT public.publish_campaign($1, $2, $3) AS r`, [ADMIN, COMPANY, id])).rows[0].r;
        assert.equal(result.status, "published");
        const row = (await db.query(`SELECT
            (SELECT count(*) FROM public.learning_modules WHERE campaign_id = $1 AND xmin::text = txid_current()::text) AS modules_written,
            (SELECT count(*) FROM public.quiz_questions WHERE campaign_id = $1 AND xmax::text = txid_current()::text) AS quiz,
            (SELECT count(*) FROM public.scenarios WHERE campaign_id = $1 AND xmax::text = txid_current()::text) AS scenarios,
            (SELECT count(*) FROM public.flashcards WHERE campaign_id = $1 AND xmax::text = txid_current()::text) AS flashcards`, [id])).rows[0];
        return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)]));
      } finally {
        await db.exec("ROLLBACK");
      }
    };
    const after = await createDatabase();
    assert.deepEqual(await locked(after, await campaign(after)), { modules_written: 2, quiz: 1, scenarios: 1, flashcards: 1 });
    const before = await createDatabase("044");
    assert.deepEqual(await locked(before, await campaign(before)), { modules_written: 2, quiz: 0, scenarios: 0, flashcards: 0 });
  });

  it("D2: publication rules unchanged (lessons_missing after the only module is deleted, content checks, idempotency, refusals)", async () => {
    const db = await createDatabase();
    const noLessons = await campaign(db, { modules: 1 });
    await db.query(`DELETE FROM public.learning_modules WHERE campaign_id = $1`, [noLessons]);
    await assert.rejects(publish(db, noLessons), /^error: lessons_missing$|lessons_missing/);
    assert.equal((await db.query(`SELECT status FROM public.campaigns WHERE id = $1`, [noLessons])).rows[0].status, "draft");
    const badQuiz = await campaign(db);
    await db.query(`UPDATE public.quiz_questions SET correct_answer = 'Maybe' WHERE campaign_id = $1`, [badQuiz]);
    await assert.rejects(publish(db, badQuiz), /quiz_question_invalid/);
    const ok = await campaign(db, { participants: [EMPLOYEE, EMPLOYEE2] });
    const first = await publish(db, ok);
    assert.equal(first.status, "published"); assert.equal(first.alreadyPublished, false); assert.equal(first.missionsCreated, 8); assert.equal(first.participantsWithMissions, 2);
    assert.equal(await count(db, `SELECT count(*) FROM public.learning_modules WHERE campaign_id = $1 AND status = 'published'`, [ok]), 2);
    const again = await publish(db, ok);
    assert.equal(again.alreadyPublished, true); assert.equal(again.missionsCreated, 0);
    assert.equal(await count(db, `SELECT count(*) FROM public.daily_missions WHERE campaign_id = $1`, [ok]), 8);
    assert.equal(await count(db, `SELECT count(*) FROM public.audit_logs WHERE entity_id = $1 AND action = 'Campaign Published'`, [ok]), 1);
    await archive(db, ok);
    await assert.rejects(publish(db, ok), /campaign_archived/);
    await assert.rejects(publish(db, await campaign(db), ADMIN_B, COMPANY), /forbidden/);
    await assert.rejects(publish(db, randomUUID()), /campaign_not_found/);
    await assert.rejects(publish(db, null), /invalid_request/);
  });

  it("D3: the guard keeps the campaign FOR SHARE first, then reads the profile FOR SHARE; nothing else changed", async () => {
    const db = await createDatabase();
    const source = await prosrc(db, GUARD);
    assert.equal(md5(source.replace(GUARD_ELIGIBILITY_045, GUARD_ELIGIBILITY_043).replace(GUARD_DECL_045, GUARD_DECL_043)), MD5.guard043, "only the eligibility read changed");
    const campaignLock = source.indexOf("from public.campaigns c where c.id = new.campaign_id\n  for share;");
    const profileLock = source.indexOf("from public.profiles p where p.id = new.employee_id\n  for share;");
    assert.ok(campaignLock > 0 && profileLock > campaignLock, "campaign lock first, then the profile lock");
    assert.equal((source.match(/raise exception '([a-z_]+)'/g) || []).join(","), "raise exception 'campaign_not_found',raise exception 'campaign_not_assignable',raise exception 'participant_ineligible'");
    for (const [sig, hash] of DEPENDENCIES) assert.equal(await md5Of(db, sig), hash, sig);
  });

  it("D3: eligibility, error codes, atomicity and missions unchanged for single and multi-row assignment", async () => {
    const db = await createDatabase();
    const draft = await campaign(db);
    await assign(db, draft, [EMPLOYEE]);
    assert.equal(await count(db, `SELECT count(*) FROM public.daily_missions WHERE campaign_id = $1`, [draft]), 0, "draft: no missions yet");
    const published = await campaign(db);
    await publish(db, published);
    await assign(db, published, [EMPLOYEE, EMPLOYEE2]);
    assert.equal(await count(db, `SELECT count(*) FROM public.daily_missions WHERE campaign_id = $1`, [published]), 8, "4 missions each");
    await deactivate(db, EMPLOYEE3);
    const insert = (employee) => as(db, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [published, employee]);
    await assert.rejects(insert(EMPLOYEE3), /participant_ineligible/, "deactivated");
    await assert.rejects(insert(EMPLOYEE_B), /participant_ineligible/, "other company");
    await assert.rejects(insert(ADMIN), /participant_ineligible/, "not an employee");
    await assert.rejects(insert(randomUUID()), /participant_ineligible/, "unknown profile");
    await assert.rejects(as(db, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [randomUUID(), EMPLOYEE]), /campaign_not_found/);
    // multi-row (bulk) statement: one ineligible employee rejects the whole statement, atomically.
    const bulk = await campaign(db);
    await publish(db, bulk);
    await assert.rejects(assign(db, bulk, [EMPLOYEE, EMPLOYEE3]), /participant_ineligible/);
    assert.equal(await count(db, `SELECT count(*) FROM public.campaign_participants WHERE campaign_id = $1`, [bulk]), 0);
    assert.equal(await count(db, `SELECT count(*) FROM public.daily_missions WHERE campaign_id = $1`, [bulk]), 0);
    await archive(db, published);
    await assert.rejects(insert(EMPLOYEE2), /campaign_not_assignable|duplicate key/);
    await assert.rejects(as(db, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [published, EMPLOYEE3]), /campaign_not_assignable/);
  });
});

describe("migration 045: privileges", () => {
  it("owners, SECURITY DEFINER, empty search_path and exact ACLs; no client execution", async () => {
    const db = await createDatabase();
    assert.deepEqual(await properties(db, PUBLISH), { owner: "postgres", secdef: true, config: '{"search_path=\\"\\""}', grants: "service_role:EXECUTE" });
    assert.deepEqual(await properties(db, GUARD), { owner: "postgres", secdef: true, config: '{"search_path=\\"\\""}', grants: null });
    for (const role of ["anon", "authenticated"]) {
      await assert.rejects(as(db, `SELECT public.publish_campaign($1, $2, $3)`, [ADMIN, COMPANY, randomUUID()], role), /permission denied for function publish_campaign/);
    }
    for (const [sig, hash] of [...DEPENDENCIES, ...EARLIER_PINS]) assert.equal(await md5Of(db, sig), hash, sig);
  });
});

describe("migration 045: rollback", () => {
  it("restores the exact migration 043 functions and leaves the catalog and data as before 045", async () => {
    const db = await createDatabase("044");
    await campaign(db, { participants: [EMPLOYEE] });
    const before = await snapshot(db, { data: true });
    await db.exec(migration045());
    await db.exec(rollback045());
    assert.equal(await md5Of(db, PUBLISH), MD5.publish043);
    assert.equal(await md5Of(db, GUARD), MD5.guard043);
    const restored = (name) => { const s = originalStatement("043", name); return s.slice(s.indexOf("$fn$") + 4, s.lastIndexOf("$fn$")); };
    assert.equal(await prosrc(db, PUBLISH), restored("publish_campaign"), "byte-identical to the 043 source");
    assert.equal(await prosrc(db, GUARD), restored("guard_campaign_participant_insert"));
    assert.deepEqual(await snapshot(db, { data: true }), before);
    // Round trip: 045 applies again afterwards.
    await db.exec(migration045());
    assert.equal(await md5Of(db, PUBLISH), MD5.publish045);
  });

  it("refuses when 045 is not installed, or when a 045 function was altered", async () => {
    const without = await createDatabase("044");
    await assert.rejects(without.exec(rollback045()), /rollback_045_refused: migration 045 is not installed/);
    const altered = await createDatabase();
    await altered.exec((await altered.query(`SELECT pg_get_functiondef(to_regprocedure($1)) AS d`, [GUARD])).rows[0].d.replace("\nbegin\n", "\nbegin\n  -- altered\n").replace(/\nBEGIN\n/, "\nBEGIN\n  -- altered\n"));
    await assert.rejects(altered.exec(rollback045()), /rollback_045_refused: migration 045 is not installed/);
    assert.equal(await md5Of(altered, PUBLISH), MD5.publish045, "nothing restored");
  });
});
