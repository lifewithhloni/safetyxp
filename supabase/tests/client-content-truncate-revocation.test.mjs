// Tests for migration 049 (revoke client TRUNCATE on the four content tables) and its rollback. Applies the
// real migration files and the real rollback to an in-process Postgres (PGlite) on top of a minimal stub of
// the Supabase platform. Never connects to a Supabase project or any other database, and writes nothing to
// disk.
//
// Limitations: PGlite is PostgreSQL 16, so MAINTAIN (PostgreSQL 17+) does not exist here; the migration's
// version branch for it is exercised only on a real PostgreSQL 17 server. PGlite is a single connection.
//
// Test-only seams (throwaway databases only): direct superuser inserts of fixture rows, a generated_content
// row and the 042 materialisation marker to create AI-provenance fixture rows (as in the 047 suite).
//
// Run: node --test supabase/tests/client-content-truncate-revocation.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_049 = "049_revoke_client_content_truncate.sql";
const ROLLBACK_049 = "049_revoke_client_content_truncate.rollback.sql";

const TABLES = ["learning_modules", "quiz_questions", "scenarios", "flashcards"];
const CLIENTS = ["anon", "authenticated"];
const ROLES = ["anon", "authenticated", "service_role", "postgres"];
const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
const LOCKED = /campaign_content_locked/;
const AI_LOCKED = /ai_content_locked/;
const DENIED = (table) => new RegExp(`permission denied for table ${table}`);
const REFUSED = /migration_049_refused/;

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN = "a0000000-0000-4000-8000-00000000000a";
const EMPLOYEE = "a0000000-0000-4000-8000-00000000000c";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000e";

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
const migration049 = () => readFileSync(new URL(MIGRATION_049, MIGRATIONS_DIR), "utf8");
const rollback049 = () => readFileSync(new URL(ROLLBACK_049, ROLLBACKS_DIR), "utf8");

/** Applies 001..`through` (inclusive) on a fresh database with two companies, two admins and an employee. */
async function createDatabase(through = "048") {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) {
    await db.exec(migrationSql(name));
    if (name.startsWith("001_")) {
      await db.exec(`
        INSERT INTO auth.users (id, email) SELECT u, u || '@example.test' FROM unnest(ARRAY['${[ADMIN, EMPLOYEE, ADMIN_B].join("','")}']::uuid[]) u;
        INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A'), ('${COMPANY_B}', 'B');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN}', '${COMPANY}', 'admin@a.test', 'A', 'Admin', 'admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${EMPLOYEE}', '${COMPANY}', 'e1@a.test', 'A', 'Employee', 'employee');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN_B}', '${COMPANY_B}', 'admin@b.test', 'B', 'Admin', 'admin');
      `);
    }
  }
  return db;
}

/** Runs one statement as `role` (no JWT; RLS applies to client roles). */
async function as(db, sql, params = [], role = "service_role") {
  await db.exec(`SET ROLE ${role}`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("RESET ROLE");
  }
}

/** Runs one statement as a signed-in user (RLS applies), in its own transaction. */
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

/** Runs `body(db)` in a transaction that is always rolled back. */
async function rolledBack(db, body) {
  await db.exec("BEGIN");
  try {
    return await body(db);
  } finally {
    await db.exec("ROLLBACK");
  }
}

const count = async (db, sql, params = []) => Number(Object.values((await db.query(sql, params)).rows[0])[0]);

/** Every ACL entry of public relations, columns and functions, and every default ACL entry (039's snapshot). */
async function aclSnapshot(db) {
  return (await db.query(`
    SELECT e FROM (
      SELECT 'table|' || n.nspname || '.' || c.relname || '|' || CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
          || '|' || a.privilege_type || '|' || a.grantor::regrole::text || '|' || a.is_grantable AS e
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
             aclexplode(coalesce(c.relacl, acldefault((CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END)::"char", c.relowner))) a
        WHERE n.nspname = 'public'
      UNION ALL
      SELECT 'column|' || n.nspname || '.' || c.relname || '.' || at.attname || '|' || CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
          || '|' || a.privilege_type || '|' || a.grantor::regrole::text || '|' || a.is_grantable
        FROM pg_attribute at JOIN pg_class c ON c.oid = at.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace,
             aclexplode(at.attacl) a
        WHERE n.nspname = 'public' AND at.attacl IS NOT NULL
      UNION ALL
      SELECT 'function|' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')|'
          || CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
          || '|' || a.privilege_type || '|' || a.grantor::regrole::text || '|' || a.is_grantable
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace,
             aclexplode(coalesce(p.proacl, acldefault('f'::"char", p.proowner))) a
        WHERE n.nspname = 'public'
      UNION ALL
      SELECT 'default|' || d.defaclrole::regrole::text || '|' || coalesce(n.nspname, '<all>') || '|' || d.defaclobjtype::text || '|'
          || CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
          || '|' || a.privilege_type || '|' || a.grantor::regrole::text || '|' || a.is_grantable
        FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace,
             aclexplode(d.defaclacl) a
    ) x ORDER BY e`)).rows.map((row) => row.e);
}

/** Non-ACL catalog fingerprint plus the raw ACL text of every relation and the default ACLs. */
async function catalogSnapshot(db) {
  const queries = {
    functions: `SELECT p.oid::regprocedure::text || '|' || md5(replace(p.prosrc, chr(13), '')) || '|' || pg_get_userbyid(p.proowner) || '|' || p.prosecdef || '|' || coalesce(p.proconfig::text, '') || '|' || coalesce(p.proacl::text, '') AS x FROM pg_proc p WHERE p.pronamespace IN ('public'::regnamespace, 'auth'::regnamespace)`,
    triggers: `SELECT tgrelid::regclass::text || '|' || tgname || '|' || tgenabled::text || '|' || tgtype || '|' || tgfoid::regprocedure::text AS x FROM pg_trigger WHERE NOT tgisinternal`,
    policies: `SELECT schemaname || '.' || tablename || '|' || policyname || '|' || cmd || '|' || roles::text || '|' || md5(coalesce(qual, '')) || '|' || md5(coalesce(with_check, '')) AS x FROM pg_policies`,
    relations: `SELECT c.oid::regclass::text || '|' || c.relkind::text || '|' || pg_get_userbyid(c.relowner) || '|' || c.relrowsecurity || '|' || c.relforcerowsecurity || '|' || coalesce(c.relacl::text, '') AS x FROM pg_class c WHERE c.relnamespace IN ('public'::regnamespace, 'storage'::regnamespace, 'auth'::regnamespace)`,
    columns: `SELECT a.attrelid::regclass::text || '.' || a.attname || '|' || format_type(a.atttypid, a.atttypmod) || '|' || a.attnotnull || '|' || coalesce(a.attacl::text, '') AS x FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`,
    constraints: `SELECT conrelid::regclass::text || '|' || conname || '|' || md5(pg_get_constraintdef(oid)) AS x FROM pg_constraint WHERE connamespace = 'public'::regnamespace`,
    defaults: `SELECT defaclrole::regrole::text || '|' || defaclobjtype::text || '|' || defaclacl::text AS x FROM pg_default_acl`,
    schemas: `SELECT nspname || '|' || coalesce(nspacl::text, '') AS x FROM pg_namespace WHERE nspname IN ('public', 'auth', 'storage')`,
  };
  const out = {};
  for (const [key, sql] of Object.entries(queries)) out[key] = (await db.query(sql)).rows.map((row) => row.x).sort();
  return out;
}

/** role:table:privilege for every held privilege (has_table_privilege), for the four tables. */
async function privilegeMatrix(db) {
  return (await db.query(`
    SELECT r || ':' || t || ':' || p AS v FROM unnest($1::text[]) r, unnest($2::text[]) t, unnest($3::text[]) p
    WHERE has_table_privilege(r, ('public.' || t)::regclass, p) ORDER BY 1`, [ROLES, TABLES, PRIVILEGES])).rows.map((x) => x.v);
}

const relacl = async (db, table) => (await db.query(`SELECT relacl::text AS a FROM pg_class WHERE oid = $1::regclass`, [`public.${table}`])).rows[0].a;

const setDifference = (a, b) => a.filter((x) => !b.includes(x));

/** A draft campaign of company A. */
async function draftCampaign(db, { company = COMPANY } = {}) {
  const id = randomUUID();
  await db.query(`INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline)
    VALUES ($1, $2, 'Campaign', '2027-01-31T00:00:00Z', '2027-01-29T00:00:00Z')`, [id, company]);
  return id;
}

const INSERT_SQL = {
  learning_modules: `INSERT INTO public.learning_modules (campaign_id, title, content, order_index) VALUES ($1, 'Module', 'Lesson text', 1) RETURNING id`,
  quiz_questions: `INSERT INTO public.quiz_questions (campaign_id, question, options, correct_answer, explanation) VALUES ($1, 'Q?', '["Yes","No"]', 'Yes', 'E') RETURNING id`,
  scenarios: `INSERT INTO public.scenarios (campaign_id, title, situation, options, correct_response, explanation) VALUES ($1, 'S', 'x', '["Act","Wait"]', 'Act', 'E') RETURNING id`,
  flashcards: `INSERT INTO public.flashcards (campaign_id, front, back) VALUES ($1, 'F', 'B') RETURNING id`,
};
const EDIT_SQL = {
  learning_modules: `UPDATE public.learning_modules SET content = 'Changed' WHERE id = $1`,
  quiz_questions: `UPDATE public.quiz_questions SET correct_answer = 'No' WHERE id = $1`,
  scenarios: `UPDATE public.scenarios SET correct_response = 'Wait' WHERE id = $1`,
  flashcards: `UPDATE public.flashcards SET back = 'Changed' WHERE id = $1`,
};
const EDITED_SQL = {
  learning_modules: `SELECT count(*) FROM public.learning_modules WHERE id = $1 AND content = 'Changed'`,
  quiz_questions: `SELECT count(*) FROM public.quiz_questions WHERE id = $1 AND correct_answer = 'No'`,
  scenarios: `SELECT count(*) FROM public.scenarios WHERE id = $1 AND correct_response = 'Wait'`,
  flashcards: `SELECT count(*) FROM public.flashcards WHERE id = $1 AND back = 'Changed'`,
};

/** One manual row of every content type, inserted by the company admin through RLS. */
async function addContent(db, campaignId, admin = ADMIN) {
  const ids = {};
  for (const table of TABLES) ids[table] = (await asUser(db, admin, INSERT_SQL[table], [campaignId])).rows[0].id;
  return ids;
}

const publish = (db, id, company = COMPANY, admin = ADMIN) => as(db, `SELECT public.publish_campaign($1, $2, $3) AS r`, [admin, company, id]);

/** A draft campaign with one AI-provenance row of every type, written under 042's materialisation marker. */
async function aiCampaign(db) {
  const id = await draftCampaign(db);
  const gc = (await db.query(`INSERT INTO public.generated_content (company_id, content_type, content, status) VALUES ($1, 'lessons', '{}', 'UNDER_REVIEW') RETURNING id`, [COMPANY])).rows[0].id;
  await db.exec("BEGIN");
  await db.query(`SELECT set_config('safetyxp.ai_materialization', $1, true)`, [id]);
  await db.query(`INSERT INTO public.learning_modules (campaign_id, title, content, order_index, source_generated_content_id, source_item_id) VALUES ($1, 'AI module', 'Text', 1, $2, 'l1')`, [id, gc]);
  await db.query(`INSERT INTO public.quiz_questions (campaign_id, question, options, correct_answer, source_generated_content_id, source_item_id) VALUES ($1, 'Q', '["A","B"]', 'A', $2, 'q1')`, [id, gc]);
  await db.query(`INSERT INTO public.scenarios (campaign_id, title, situation, options, correct_response, source_generated_content_id, source_item_id) VALUES ($1, 'S', 'x', '["A","B"]', 'A', $2, 's1')`, [id, gc]);
  await db.query(`INSERT INTO public.flashcards (campaign_id, front, back, source_generated_content_id, source_item_id) VALUES ($1, 'F', 'B', $2, 'f1')`, [id, gc]);
  await db.exec("COMMIT");
  return id;
}

/** Applies 049 inside a rolled-back transaction after `drift`, expecting `pattern`; the ACLs must not change. */
async function assertRefused(db, drift, pattern) {
  const before = await aclSnapshot(db);
  await db.exec("BEGIN");
  try {
    await db.exec(drift);
    await assert.rejects(db.exec(migration049()), pattern);
  } finally {
    await db.exec("ROLLBACK");
    await db.exec("RESET ROLE");
  }
  assert.deepEqual(await aclSnapshot(db), before, "the database is unchanged after the refusal");
}

// -------------------------------------------------------------------------------------------------

describe("migration 049: files and preconditions", () => {
  it("follows migration 048, with a rollback", () => {
    const index = MIGRATIONS.indexOf(MIGRATION_049);
    assert.ok(index > 0, "049 exists");
    assert.equal(MIGRATIONS[index - 1], "048_training_submission_content_locking.sql");
    assert.match(rollback049(), /^begin;$/m);
    assert.match(rollback049(), /^commit;$/m);
    const code = migration049().replace(/--.*$/gm, "");
    assert.doesNotMatch(code, /alter\s+default\s+privileges/i, "049 does not touch default privileges");
    assert.doesNotMatch(code, /^\s*grant\s/im, "049 grants nothing");
    assert.equal((code.match(/^\s*revoke\s/gim) ?? []).length, 1, "049 has exactly one REVOKE statement");
    assert.match(code, /revoke truncate on table\s+public\.learning_modules, public\.quiz_questions, public\.scenarios, public\.flashcards\s+from anon, authenticated;/);
  });

  it("refuses when migration 048 is absent", async () => {
    const db = await createDatabase("047");
    const before = await aclSnapshot(db);
    await assert.rejects(db.exec(migration049()), /migration_049_refused: migration 048 is not installed/);
    assert.deepEqual(await aclSnapshot(db), before);
  });

  it("refuses on every kind of drift, changing nothing", async () => {
    const db = await createDatabase("048");
    await db.exec(`CREATE ROLE drift_owner NOLOGIN; CREATE ROLE drift_granter NOLOGIN; CREATE ROLE drift_extra NOLOGIN;
      GRANT USAGE ON SCHEMA public TO drift_granter`);

    await assertRefused(db, `ALTER TABLE public.scenarios RENAME TO scenarios_renamed`, /migration_049_refused: table public\.scenarios is missing/);
    await assertRefused(db, `ALTER TABLE public.quiz_questions OWNER TO drift_owner`, /migration_049_refused: table public\.quiz_questions is not owned by postgres/);
    await assertRefused(db, `REVOKE TRUNCATE ON public.learning_modules FROM authenticated`,
      /migration_049_refused: public\.learning_modules does not grant TRUNCATE to authenticated/);
    await assertRefused(db, `REVOKE TRUNCATE ON public.flashcards FROM anon`, /migration_049_refused: public\.flashcards does not grant TRUNCATE to anon/);
    await assertRefused(db, `GRANT TRUNCATE ON public.flashcards TO anon WITH GRANT OPTION`, /migration_049_refused: public\.flashcards has a grant option for anon/);
    await assertRefused(db, `GRANT TRUNCATE ON public.flashcards TO PUBLIC`, /migration_049_refused: public\.flashcards has a PUBLIC grant/);
    await assertRefused(db, `GRANT SELECT ON public.scenarios TO PUBLIC`, /migration_049_refused: public\.scenarios has a PUBLIC grant/);
    await assertRefused(db, `
      GRANT TRUNCATE ON public.flashcards TO drift_granter WITH GRANT OPTION;
      SET ROLE drift_granter;
      GRANT TRUNCATE ON public.flashcards TO authenticated;
      RESET ROLE;`, /migration_049_refused: public\.flashcards has an unexpected grantor for authenticated/);
    await assertRefused(db, `GRANT SELECT ON public.scenarios TO drift_extra`, /migration_049_refused: the ACL of public\.scenarios is not the audited baseline/);
    await assertRefused(db, `REVOKE TRUNCATE ON public.flashcards FROM service_role`, /migration_049_refused: the ACL of public\.flashcards is not the audited baseline/);
    await assertRefused(db, `GRANT REFERENCES ON public.learning_modules TO anon`, /migration_049_refused: the ACL of public\.learning_modules is not the audited baseline/);
    await assertRefused(db, `REVOKE SELECT ON public.quiz_questions FROM authenticated`, /migration_049_refused: the ACL of public\.quiz_questions is not the audited baseline/);

    // After all the refusals the database still accepts 049 exactly once.
    await db.exec(migration049());
    await assert.rejects(db.exec(migration049()), /migration_049_refused: public\.\w+ does not grant TRUNCATE to anon as audited \(drifted or already applied\)/);
  });
});

describe("migration 049: exact ACL change", () => {
  it("removes exactly the 8 client TRUNCATE entries and changes nothing else", async () => {
    const db = await createDatabase("048");
    const aclBefore = await aclSnapshot(db);
    const catalogBefore = await catalogSnapshot(db);
    const matrixBefore = await privilegeMatrix(db);
    const raw = {};
    for (const table of TABLES) raw[table] = await relacl(db, table);

    await db.exec(migration049());

    // Every ACL entry: exactly these 8 removed, none added.
    const aclAfter = await aclSnapshot(db);
    assert.deepEqual(setDifference(aclBefore, aclAfter).sort(),
      TABLES.flatMap((t) => CLIENTS.map((r) => `table|public.${t}|${r}|TRUNCATE|postgres|false`)).sort());
    assert.deepEqual(setDifference(aclAfter, aclBefore), []);

    // Effective privileges: only the 8 client TRUNCATE privileges disappear.
    const matrixAfter = await privilegeMatrix(db);
    assert.deepEqual(setDifference(matrixBefore, matrixAfter).sort(),
      TABLES.flatMap((t) => CLIENTS.map((r) => `${r}:${t}:TRUNCATE`)).sort());
    assert.deepEqual(setDifference(matrixAfter, matrixBefore), []);
    for (const table of TABLES) {
      for (const role of CLIENTS) {
        for (const p of ["SELECT", "INSERT", "UPDATE", "DELETE"]) assert.ok(matrixAfter.includes(`${role}:${table}:${p}`), `${role} keeps ${p} on ${table}`);
        for (const p of ["TRUNCATE", "REFERENCES", "TRIGGER"]) assert.ok(!matrixAfter.includes(`${role}:${table}:${p}`), `${role} has no ${p} on ${table}`);
      }
      for (const role of ["service_role", "postgres"]) {
        for (const p of PRIVILEGES) assert.ok(matrixAfter.includes(`${role}:${table}:${p}`), `${role} keeps ${p} on ${table}`);
      }
    }

    // Raw ACL text: the client entries lose exactly the TRUNCATE letter (D); everything else is byte-identical.
    for (const table of TABLES) {
      assert.equal(raw[table], "{postgres=arwdDxt/postgres,anon=arwdD/postgres,authenticated=arwdD/postgres,service_role=arwdDxt/postgres}", `${table} before`);
      assert.equal(await relacl(db, table), "{postgres=arwdDxt/postgres,anon=arwd/postgres,authenticated=arwd/postgres,service_role=arwdDxt/postgres}", `${table} after`);
    }

    // The rest of the catalog: only the relacl of the four tables differs; default privileges, schemas,
    // functions (and their ACLs), triggers, policies, columns, constraints and ownership are unchanged.
    const catalogAfter = await catalogSnapshot(db);
    for (const key of Object.keys(catalogBefore)) {
      if (key === "relations") continue;
      assert.deepEqual(catalogAfter[key], catalogBefore[key], key);
    }
    assert.deepEqual(setDifference(catalogBefore.relations, catalogAfter.relations).map((x) => x.split("|")[0]).sort(),
      TABLES.map((t) => t).sort());
    assert.equal(setDifference(catalogAfter.relations, catalogBefore.relations).length, 4);
    assert.deepEqual(catalogAfter.defaults, catalogBefore.defaults, "default privileges unchanged");
    assert.ok(catalogAfter.defaults.some((x) => x.startsWith("postgres|r|") && x.includes("anon=arwdD/postgres")),
      "future tables still receive the platform default (049 does not change default privileges)");
  });

  it("is not affected by the content in the tables (applies with draft, published and AI content present)", async () => {
    const db = await createDatabase("048");
    const draft = await draftCampaign(db);
    await addContent(db, draft);
    const published = await draftCampaign(db);
    await addContent(db, published);
    await publish(db, published);
    await aiCampaign(db);
    const counts = {};
    for (const table of TABLES) counts[table] = await count(db, `SELECT count(*) FROM public.${table}`);
    await db.exec(migration049());
    for (const table of TABLES) assert.equal(await count(db, `SELECT count(*) FROM public.${table}`), counts[table], table);
  });
});

describe("migration 049: client TRUNCATE is actually denied", () => {
  it("before 049 a client role could empty draft-only flashcards (the T6.1 finding)", async () => {
    const db = await createDatabase("048");
    await addContent(db, await draftCampaign(db));
    await addContent(db, await draftCampaign(db, { company: COMPANY_B }), ADMIN_B);
    for (const role of CLIENTS) {
      await rolledBack(db, async () => {
        await db.exec(`SET LOCAL ROLE ${role}`);
        await db.query(`TRUNCATE public.flashcards`);
        await db.exec("RESET ROLE");
        assert.equal(await count(db, `SELECT count(*) FROM public.flashcards`), 0, `${role} emptied both companies' flashcards`);
      });
    }
    assert.equal(await count(db, `SELECT count(*) FROM public.flashcards`), 2);
  });

  it("after 049 anon and authenticated get permission denied, with and without CASCADE, and nothing is removed", async () => {
    const db = await createDatabase("048");
    await addContent(db, await draftCampaign(db));
    await addContent(db, await draftCampaign(db, { company: COMPANY_B }), ADMIN_B);
    await db.exec(migration049());

    const callers = [
      ["anon", (sql) => as(db, sql, [], "anon")],
      ["authenticated (no JWT)", (sql) => as(db, sql, [], "authenticated")],
      ["authenticated company admin", (sql) => asUser(db, ADMIN, sql)],
      ["authenticated employee", (sql) => asUser(db, EMPLOYEE, sql)],
    ];
    for (const [name, run] of callers) {
      await assert.rejects(run(`TRUNCATE public.flashcards`), DENIED("flashcards"), `${name}: draft-only flashcards`);
      for (const table of TABLES) {
        await assert.rejects(run(`TRUNCATE public.${table} CASCADE`), DENIED(table), `${name}: ${table} CASCADE`);
        await assert.rejects(run(`TRUNCATE public.${table}`), DENIED(table), `${name}: ${table}`);
      }
      await assert.rejects(run(`TRUNCATE public.learning_modules, public.quiz_questions, public.scenarios, public.flashcards`),
        DENIED("learning_modules"), `${name}: all four in one statement`);
    }
    for (const table of TABLES) assert.equal(await count(db, `SELECT count(*) FROM public.${table}`), 2, `${table} untouched`);
  });
});

describe("migration 049: existing protection behaviour is unchanged", () => {
  it("service_role and the owner keep TRUNCATE on draft-only content, and 047 still refuses it with published content", async () => {
    const db = await createDatabase("048");
    await db.exec(migration049());
    const id = await draftCampaign(db);
    await addContent(db, id);

    for (const [name, run] of [["service_role", (sql) => as(db, sql, [], "service_role")], ["owner", (sql) => db.query(sql)]]) {
      await rolledBack(db, async () => {
        await run(`TRUNCATE public.flashcards`);
        assert.equal(await count(db, `SELECT count(*) FROM public.flashcards`), 0, `${name} can truncate draft-only flashcards`);
      });
    }
    assert.equal(await count(db, `SELECT count(*) FROM public.flashcards`), 1);

    await publish(db, id);
    await assert.rejects(as(db, `TRUNCATE public.flashcards`, [], "service_role"), LOCKED, "service_role");
    await assert.rejects(db.query(`TRUNCATE public.flashcards`), LOCKED, "owner");
    await assert.rejects(db.query(`TRUNCATE public.learning_modules CASCADE`), LOCKED, "owner, cascade");
    for (const role of CLIENTS) await assert.rejects(as(db, `TRUNCATE public.flashcards`, [], role), DENIED("flashcards"), role);
    for (const table of TABLES) assert.equal(await count(db, `SELECT count(*) FROM public.${table} WHERE campaign_id = $1`, [id]), 1, table);
  });

  it("042's AI-content TRUNCATE guard still refuses service_role and the owner with ai_content_locked", async () => {
    const db = await createDatabase("048");
    await db.exec(migration049());
    await aiCampaign(db);
    for (const table of TABLES) {
      await assert.rejects(as(db, `TRUNCATE public.${table} CASCADE`, [], "service_role"), AI_LOCKED, `service_role ${table}`);
      await assert.rejects(db.query(`TRUNCATE public.${table} CASCADE`), AI_LOCKED, `owner ${table}`);
      for (const role of CLIENTS) await assert.rejects(as(db, `TRUNCATE public.${table} CASCADE`, [], role), DENIED(table), `${role} ${table}`);
    }
    await assert.rejects(db.query(`TRUNCATE public.campaigns CASCADE`), AI_LOCKED, "owner, campaigns cascade");
    for (const table of TABLES) assert.equal(await count(db, `SELECT count(*) FROM public.${table}`), 1, table);
  });

  it("the company admin still inserts, updates and deletes draft content through RLS; published content stays locked", async () => {
    const db = await createDatabase("048");
    await db.exec(migration049());
    const id = await draftCampaign(db);
    const ids = await addContent(db, id);
    for (const table of TABLES) {
      const result = await asUser(db, ADMIN, EDIT_SQL[table], [ids[table]]);
      assert.equal(result.affectedRows, 1, `${table} update`);
      assert.equal(await count(db, EDITED_SQL[table], [ids[table]]), 1, `${table} edited`);
    }
    // Delete in reverse dependency order (quiz questions, scenarios and flashcards reference the module).
    for (const table of [...TABLES].reverse()) {
      const result = await asUser(db, ADMIN, `DELETE FROM public.${table} WHERE id = $1`, [ids[table]]);
      assert.equal(result.affectedRows, 1, `${table} delete`);
    }
    for (const table of TABLES) assert.equal(await count(db, `SELECT count(*) FROM public.${table} WHERE campaign_id = $1`, [id]), 0, table);

    // Another company's admin still cannot touch it; published content is still frozen for the admin.
    const other = await addContent(db, id);
    const b = await asUser(db, ADMIN_B, EDIT_SQL.flashcards, [other.flashcards]);
    assert.equal(b.affectedRows, 0, "company B admin sees nothing to update");
    await publish(db, id);
    await assert.rejects(asUser(db, ADMIN, EDIT_SQL.flashcards, [other.flashcards]), LOCKED);
  });

  it("employee and anonymous read access is identical before and after 049", async () => {
    const db = await createDatabase("048");
    const id = await draftCampaign(db);
    await addContent(db, id);
    await asUser(db, ADMIN, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [id, EMPLOYEE]);
    await publish(db, id);
    await addContent(db, await draftCampaign(db));
    await addContent(db, await draftCampaign(db, { company: COMPANY_B }), ADMIN_B);

    const visible = async () => {
      const out = {};
      for (const table of TABLES) {
        out[`employee:${table}`] = Number((await asUser(db, EMPLOYEE, `SELECT count(*) AS n FROM public.${table}`)).rows[0].n);
        out[`admin:${table}`] = Number((await asUser(db, ADMIN, `SELECT count(*) AS n FROM public.${table}`)).rows[0].n);
        out[`anon:${table}`] = Number((await as(db, `SELECT count(*) AS n FROM public.${table}`, [], "anon")).rows[0].n);
      }
      return out;
    };
    const before = await visible();
    await db.exec(migration049());
    const after = await visible();
    assert.deepEqual(after, before);
    assert.ok(TABLES.some((t) => after[`employee:${t}`] > 0), "the employee sees content of the published campaign");
    for (const table of TABLES) {
      assert.equal(after[`anon:${table}`], 0, `anon sees no ${table}`);
      assert.equal(after[`admin:${table}`], 2, `admin sees company A's ${table} only`);
    }
  });
});

describe("migration 049: rollback", () => {
  it("round trip: 049 then the rollback restores the exact original ACL state", async () => {
    const db = await createDatabase("048");
    const aclOriginal = await aclSnapshot(db);
    const catalogOriginal = await catalogSnapshot(db);
    const matrixOriginal = await privilegeMatrix(db);

    await db.exec(migration049());
    const aclMigrated = await aclSnapshot(db);
    assert.equal(setDifference(aclOriginal, aclMigrated).length, 8);

    await db.exec(rollback049());
    assert.deepEqual(await aclSnapshot(db), aclOriginal, "every ACL entry restored");
    assert.deepEqual(await catalogSnapshot(db), catalogOriginal, "catalog, including the raw relacl text, byte-identical");
    assert.deepEqual(await privilegeMatrix(db), matrixOriginal);

    const truncateHolders = (await db.query(`
      SELECT DISTINCT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS g
      FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = ANY ($1::regclass[]) AND a.privilege_type = 'TRUNCATE' ORDER BY 1`, [TABLES.map((t) => `public.${t}`)])).rows.map((r) => r.g);
    assert.deepEqual(truncateHolders, ["anon", "authenticated", "postgres", "service_role"], "no additional role gains TRUNCATE");

    // 049 applies again cleanly after its rollback.
    await db.exec(migration049());
    assert.deepEqual(await aclSnapshot(db), aclMigrated);
  });

  it("refuses unless the database is exactly in the post-049 state, and when not run as postgres", async () => {
    const db = await createDatabase("048");
    const refuse = async (setup, pattern) => {
      const before = await aclSnapshot(db);
      await db.exec("BEGIN");
      try {
        await db.exec(setup);
        await assert.rejects(db.exec(rollback049()), pattern);
      } finally {
        await db.exec("ROLLBACK");
        await db.exec("RESET ROLE");
      }
      assert.deepEqual(await aclSnapshot(db), before);
    };
    // 049 not applied.
    await assert.rejects(db.exec(rollback049()), /rollback_049_refused: public\.\w+ already grants TRUNCATE to anon \(049 is not applied\)/);
    await db.exec("ROLLBACK");

    await db.exec(migration049());
    await db.exec(`CREATE ROLE rb_extra NOLOGIN; CREATE ROLE rb_granter NOLOGIN; GRANT USAGE ON SCHEMA public TO rb_granter`);
    await refuse(`GRANT SELECT ON public.flashcards TO rb_extra`, /rollback_049_refused: the ACL of public\.flashcards is not the post-049 state/);
    await refuse(`GRANT SELECT ON public.flashcards TO PUBLIC`, /rollback_049_refused: public\.flashcards has a PUBLIC grant/);
    await refuse(`GRANT SELECT ON public.scenarios TO anon WITH GRANT OPTION`, /rollback_049_refused: public\.scenarios has an unexpected grant option or grantor for anon/);
    await refuse(`GRANT TRUNCATE ON public.quiz_questions TO authenticated`, /rollback_049_refused: public\.quiz_questions already grants TRUNCATE to authenticated/);
    await refuse(`REVOKE DELETE ON public.learning_modules FROM anon`, /rollback_049_refused: the ACL of public\.learning_modules is not the post-049 state/);
    await refuse(`ALTER TABLE public.flashcards RENAME TO flashcards_renamed`, /rollback_049_refused: table public\.flashcards is missing or not owned by postgres/);
    await refuse(`GRANT ALL ON public.flashcards TO rb_granter WITH GRANT OPTION; SET ROLE rb_granter; GRANT SELECT ON public.flashcards TO anon; RESET ROLE`,
      /rollback_049_refused: public\.flashcards has an unexpected grant option or grantor for anon/);
    await refuse(`SET ROLE service_role`, /rollback_049_refused: run this rollback as postgres/);

    // Still in the post-049 state; the rollback then succeeds.
    for (const table of TABLES) for (const role of CLIENTS) {
      assert.equal((await db.query(`SELECT has_table_privilege($1, $2::regclass, 'TRUNCATE') AS h`, [role, `public.${table}`])).rows[0].h, false);
    }
    await db.exec(rollback049());
    for (const table of TABLES) for (const role of CLIENTS) {
      assert.equal((await db.query(`SELECT has_table_privilege($1, $2::regclass, 'TRUNCATE') AS h`, [role, `public.${table}`])).rows[0].h, true);
    }
  });
});
