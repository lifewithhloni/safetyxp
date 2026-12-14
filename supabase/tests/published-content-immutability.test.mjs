// Tests for migration 047 (published campaign content immutability) and its rollback. Applies the real
// migration files and the real rollbacks to an in-process Postgres (PGlite) on top of a minimal stub of the
// Supabase platform. Never connects to a Supabase project or any other database, and writes nothing to disk.
//
// Limitation: PGlite is a single connection, so concurrent sessions cannot run here. This suite proves the
// guard's behaviour for every role and operation, which parent rows it locks (the lock is visible as the
// row's xmax inside the locking transaction), lifecycle compatibility and the rollback. It does NOT
// establish real-PostgreSQL concurrency correctness (a separate, owner-approved stage, T6).
//
// Test-only seams (throwaway databases only): direct superuser inserts of fixture rows, a generated_content
// row and the 042 materialisation marker to create AI-provenance fixture rows.
//
// Run: node --test supabase/tests/published-content-immutability.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_047 = "047_published_campaign_content_immutability.sql";
const ROLLBACK_047 = "047_published_campaign_content_immutability.rollback.sql";
const MIGRATION_048 = "048_training_submission_content_locking.sql";
const ROLLBACK_048 = "048_training_submission_content_locking.rollback.sql";

const FREEZE = "public.guard_campaign_content_freeze()";
const FREEZE_TRUNCATE = "public.guard_campaign_content_freeze_truncate()";
const TABLES = ["learning_modules", "quiz_questions", "scenarios", "flashcards"];
const LOCKED = /campaign_content_locked/;
/** Pins of the functions 047 must leave untouched. */
const EARLIER_PINS = [
  ["public.guard_ai_materialized_content()", "bcbaf3b4a574411ae9adf5affba16a05"],
  ["public.guard_ai_materialized_truncate()", "fea37d46651bf0c06eb3d53a870b9af9"],
  ["public.guard_campaign_content_evidence()", "06c41faab4e6239c8fecd921bd4728b1"],
  ["public.guard_campaign_lifecycle()", "7b49166d6091fba9c218c89731f1f433"],
  ["public.publish_campaign(uuid, uuid, uuid)", "505b547a87e66a34626d792db18ea50c"],
  ["public.archive_campaign(uuid, uuid, uuid)", "c74dbe97aaa490dfe4756ea767af887c"],
  ["public.materialize_ai_generation_package(uuid, uuid, uuid, uuid)", "9c1d9e4273a599b34170019e84b2993d"],
  ["public.submit_quiz_attempt(uuid, uuid, uuid, jsonb)", "76f33ebc632342fe6117674b8942d19f"],
];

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
const migration = (name) => readFileSync(new URL(name, MIGRATIONS_DIR), "utf8");
const rollback = (name) => readFileSync(new URL(name, ROLLBACKS_DIR), "utf8");

/** Applies 001..`through` (inclusive) on a fresh database with two companies, two admins and an employee. */
async function createDatabase(through = "047") {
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

async function as(db, sql, params = [], role = "service_role") {
  await db.exec(`SET ROLE ${role}`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("RESET ROLE");
  }
}

/** Runs one statement as an authenticated user (RLS applies), in its own transaction. */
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

/** Runs `body(db)` inside a transaction (superuser unless a role is set inside) and rolls it back. */
async function inTransaction(db, body, isolation = "READ COMMITTED") {
  await db.exec(`BEGIN ISOLATION LEVEL ${isolation}`);
  try {
    return await body(db);
  } finally {
    await db.exec("ROLLBACK");
  }
}

const count = async (db, sql, params = []) => Number(Object.values((await db.query(sql, params)).rows[0])[0]);
const md5Of = async (db, signature) => (await db.query(`SELECT md5(replace(prosrc, chr(13), '')) AS m FROM pg_proc WHERE oid = to_regprocedure($1)`, [signature])).rows[0]?.m;
const prosrc = async (db, signature) => (await db.query(`SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure($1)`, [signature])).rows[0]?.prosrc;
const properties = async (db, signature) => (await db.query(`
  SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS secdef, p.proconfig::text AS config,
         (SELECT string_agg(CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type, ',' ORDER BY 1)
            FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee <> p.proowner) AS grants
  FROM pg_proc p WHERE p.oid = to_regprocedure($1)`, [signature])).rows[0];
/** True when the current transaction holds a row lock (or wrote) the campaign row. */
const campaignLockedByMe = async (db, id) => (await db.query(
  `SELECT (c.xmax::text = pg_current_xact_id()::text) AS mine FROM public.campaigns c WHERE c.id = $1`, [id])).rows[0].mine;

/** Catalog (and optional data) fingerprint. */
async function snapshot(db, { data = false } = {}) {
  const queries = {
    functions: `SELECT p.oid::regprocedure::text || '|' || md5(replace(p.prosrc, chr(13), '')) || '|' || pg_get_userbyid(p.proowner) || '|' || p.prosecdef || '|' || coalesce(p.proconfig::text, '') || '|' || coalesce(p.proacl::text, '') AS x FROM pg_proc p WHERE p.pronamespace IN ('public'::regnamespace, 'auth'::regnamespace)`,
    comments: `SELECT objoid::regprocedure::text || '|' || md5(description) AS x FROM pg_description WHERE classoid = 'pg_proc'::regclass AND objoid IN (SELECT oid FROM pg_proc WHERE pronamespace = 'public'::regnamespace)`,
    triggers: `SELECT tgrelid::regclass::text || '|' || tgname || '|' || tgenabled::text || '|' || tgtype || '|' || tgfoid::regprocedure::text AS x FROM pg_trigger WHERE NOT tgisinternal`,
    policies: `SELECT schemaname || '.' || tablename || '|' || policyname || '|' || cmd || '|' || roles::text || '|' || md5(coalesce(qual, '')) || '|' || md5(coalesce(with_check, '')) AS x FROM pg_policies`,
    relations: `SELECT c.oid::regclass::text || '|' || c.relkind::text || '|' || pg_get_userbyid(c.relowner) || '|' || c.relrowsecurity || '|' || c.relforcerowsecurity || '|' || coalesce(c.relacl::text, '') AS x FROM pg_class c WHERE c.relnamespace IN ('public'::regnamespace, 'storage'::regnamespace, 'auth'::regnamespace)`,
    columns: `SELECT a.attrelid::regclass::text || '.' || a.attname || '|' || format_type(a.atttypid, a.atttypmod) || '|' || a.attnotnull || '|' || coalesce(a.attacl::text, '') AS x FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`,
    constraints: `SELECT conrelid::regclass::text || '|' || conname || '|' || md5(pg_get_constraintdef(oid)) AS x FROM pg_constraint WHERE connamespace = 'public'::regnamespace`,
    defaults: `SELECT defaclrole::regrole::text || '|' || defaclobjtype::text || '|' || defaclacl::text AS x FROM pg_default_acl`,
  };
  if (data) {
    for (const table of ["campaigns", ...TABLES, "campaign_participants", "daily_missions", "mission_progress", "quiz_answers",
      "scenario_answers", "employee_xp", "audit_logs", "generated_content"]) {
      queries[`data_${table}`] = `SELECT to_jsonb(t)::text AS x FROM public.${table} t`;
    }
  }
  const out = {};
  for (const [key, sql] of Object.entries(queries)) out[key] = (await db.query(sql)).rows.map((row) => row.x).sort();
  return out;
}

/** A draft campaign of company A (inserted directly; campaigns are created in draft). */
async function draftCampaign(db, { company = COMPANY } = {}) {
  const id = randomUUID();
  await db.query(`INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline)
    VALUES ($1, $2, 'Campaign', '2027-01-31T00:00:00Z', '2027-01-29T00:00:00Z')`, [id, company]);
  return id;
}

/** SQL to insert one manual row of `table` into campaign $1 (returns id). */
const INSERT_SQL = {
  learning_modules: `INSERT INTO public.learning_modules (campaign_id, title, content, order_index) VALUES ($1, 'Module', 'Lesson text', 1) RETURNING id`,
  quiz_questions: `INSERT INTO public.quiz_questions (campaign_id, question, options, correct_answer, explanation) VALUES ($1, 'Q?', '["Yes","No"]', 'Yes', 'E') RETURNING id`,
  scenarios: `INSERT INTO public.scenarios (campaign_id, title, situation, options, correct_response, explanation) VALUES ($1, 'S', 'x', '["Act","Wait"]', 'Act', 'E') RETURNING id`,
  flashcards: `INSERT INTO public.flashcards (campaign_id, front, back) VALUES ($1, 'F', 'B') RETURNING id`,
};
/** A content-column edit of each table (no status, no campaign change). */
const EDIT_SQL = {
  learning_modules: `UPDATE public.learning_modules SET content = 'Changed' WHERE id = $1`,
  quiz_questions: `UPDATE public.quiz_questions SET correct_answer = 'No' WHERE id = $1`,
  scenarios: `UPDATE public.scenarios SET correct_response = 'Wait' WHERE id = $1`,
  flashcards: `UPDATE public.flashcards SET back = 'Changed' WHERE id = $1`,
};
const ARCHIVE_SQL = {
  learning_modules: `UPDATE public.learning_modules SET status = 'archived' WHERE id = $1`,
  quiz_questions: `UPDATE public.quiz_questions SET status = 'archived' WHERE id = $1`,
  scenarios: `UPDATE public.scenarios SET status = 'archived' WHERE id = $1`,
  flashcards: `UPDATE public.flashcards SET status = 'archived' WHERE id = $1`,
};

/** Inserts one manual row of every content type (as the company admin, through RLS); returns their ids. */
async function addContent(db, campaignId, admin = ADMIN) {
  const ids = {};
  for (const table of TABLES) ids[table] = (await asUser(db, admin, INSERT_SQL[table], [campaignId])).rows[0].id;
  return ids;
}

const publish = (db, id, company = COMPANY, admin = ADMIN) => as(db, `SELECT public.publish_campaign($1, $2, $3) AS r`, [admin, company, id]);
const archive = (db, id, company = COMPANY, admin = ADMIN) => as(db, `SELECT public.archive_campaign($1, $2, $3) AS r`, [admin, company, id]);

/** A published campaign with one manual row of each content type. */
async function publishedCampaign(db, opts = {}) {
  const id = await draftCampaign(db, opts);
  const ids = await addContent(db, id, opts.company === COMPANY_B ? ADMIN_B : ADMIN);
  await publish(db, id, opts.company ?? COMPANY, opts.company === COMPANY_B ? ADMIN_B : ADMIN);
  return { id, ids };
}

/** The three ways to write: the company admin through RLS, service_role, and the owner (superuser). */
const WRITERS = [
  ["company admin", (db, sql, params) => asUser(db, ADMIN, sql, params)],
  ["service_role", (db, sql, params) => as(db, sql, params, "service_role")],
  ["owner (postgres)", (db, sql, params) => db.query(sql, params)],
];

// -------------------------------------------------------------------------------------------------

describe("migration 047: files, preconditions and catalog", () => {
  it("follows migration 046, with a rollback", () => {
    const index = MIGRATIONS.indexOf(MIGRATION_047);
    assert.ok(index > 0, "047 exists");
    assert.equal(MIGRATIONS[index - 1], "046_training_completion_and_activity_xp.sql");
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_047));
  });

  it("refuses without migration 046, when a guard is altered or disabled, on a cross-campaign module reference, and when applied twice", async () => {
    const without046 = await createDatabase("045");
    await assert.rejects(without046.exec(migration(MIGRATION_047)), /migration_047_refused: migration 046 is missing/);

    const disabled = await createDatabase("046");
    await disabled.exec(`ALTER TABLE public.quiz_questions DISABLE TRIGGER guard_ai_materialized_content`);
    await assert.rejects(disabled.exec(migration(MIGRATION_047)), /migration_047_refused: the 042\/043 content and lifecycle triggers/);

    const altered = await createDatabase("046");
    await altered.exec(`CREATE OR REPLACE FUNCTION public.guard_campaign_content_evidence() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$ BEGIN RETURN old; END; $fn$`);
    await assert.rejects(altered.exec(migration(MIGRATION_047)), /migration_047_refused: a content guard or lifecycle function/);

    const crossModule = await createDatabase("046");
    const a = await draftCampaign(crossModule);
    const b = await draftCampaign(crossModule);
    const moduleA = (await crossModule.query(INSERT_SQL.learning_modules, [a])).rows[0].id;
    await crossModule.query(`INSERT INTO public.flashcards (campaign_id, module_id, front, back) VALUES ($1, $2, 'F', 'B')`, [b, moduleA]);
    await assert.rejects(crossModule.exec(migration(MIGRATION_047)), /migration_047_refused: a quiz question, scenario or flashcard references a module of another campaign/);

    const twice = await createDatabase("047");
    await assert.rejects(twice.exec(migration(MIGRATION_047)), /migration_047_refused: an object of migration 047 already exists/);
  });

  it("adds exactly two functions, eight triggers and two comments, changes no row, and leaves earlier guards and functions intact", async () => {
    const db = await createDatabase("046");
    const published = await publishedCampaign(db);
    const before = await snapshot(db, { data: true });
    await db.exec(migration(MIGRATION_047));
    const after = await snapshot(db, { data: true });
    const added = (key) => after[key].filter((x) => !before[key].includes(x));
    const removed = (key) => before[key].filter((x) => !after[key].includes(x));
    for (const key of Object.keys(before)) assert.deepEqual(removed(key), [], `${key}: nothing removed or changed`);
    assert.deepEqual(added("functions").map((x) => x.split("|")[0]).sort(), ["guard_campaign_content_freeze()", "guard_campaign_content_freeze_truncate()"]);
    assert.deepEqual(added("triggers").sort(), TABLES.flatMap((t) => [
      `${t}|guard_campaign_content_freeze|O|31|guard_campaign_content_freeze()`,
      `${t}|guard_campaign_content_freeze_truncate|O|34|guard_campaign_content_freeze_truncate()`]).sort());
    assert.equal(added("comments").length, 2);
    for (const key of Object.keys(before).filter((k) => !["functions", "triggers", "comments"].includes(k))) {
      assert.deepEqual(added(key), [], `${key}: nothing added`);
    }
    for (const [signature, pin] of EARLIER_PINS) assert.equal(await md5Of(db, signature), pin, `${signature} unchanged`);
    assert.ok(published.id);
  });

  it("owns both functions by postgres, SECURITY DEFINER, empty search_path, executable by nobody else", async () => {
    const db = await createDatabase("047");
    for (const signature of [FREEZE, FREEZE_TRUNCATE]) {
      assert.deepEqual(await properties(db, signature), { owner: "postgres", secdef: true, config: '{"search_path=\\"\\""}', grants: null }, signature);
      for (const role of ["anon", "authenticated", "service_role"]) {
        await assert.rejects(as(db, `SELECT ${signature.replace("()", "")}()`, [], role), /permission denied|trigger functions can only be called as triggers/, `${role} ${signature}`);
      }
    }
  });
});

describe("migration 047: draft content stays editable", () => {
  it("lets the company admin insert a manual lesson, quiz question, scenario and flashcard into a draft campaign (1-4)", async () => {
    const db = await createDatabase("047");
    const id = await draftCampaign(db);
    const ids = await addContent(db, id);
    for (const table of TABLES) assert.equal(await count(db, `SELECT count(*) FROM public.${table} WHERE id = $1 AND campaign_id = $2`, [ids[table], id]), 1, table);
  });

  it("lets the company admin edit, archive, delete and move content between draft campaigns", async () => {
    const db = await createDatabase("047");
    const a = await draftCampaign(db);
    const b = await draftCampaign(db);
    const ids = await addContent(db, a);
    for (const table of TABLES) {
      assert.equal((await asUser(db, ADMIN, EDIT_SQL[table], [ids[table]])).affectedRows, 1, `${table} edit`);
      assert.equal((await asUser(db, ADMIN, ARCHIVE_SQL[table], [ids[table]])).affectedRows, 1, `${table} archive`);
      assert.equal((await asUser(db, ADMIN, `UPDATE public.${table} SET campaign_id = $2 WHERE id = $1`, [ids[table], b])).affectedRows, 1, `${table} move`);
    }
    for (const table of TABLES.slice().reverse()) {
      assert.equal((await asUser(db, ADMIN, `DELETE FROM public.${table} WHERE id = $1`, [ids[table]])).affectedRows, 1, `${table} delete`);
    }
  });

  it("deletes a draft campaign with its content (the cascade) and a draft module with its references (ON DELETE SET NULL)", async () => {
    const db = await createDatabase("047");
    const id = await draftCampaign(db);
    const ids = await addContent(db, id);
    await db.query(`UPDATE public.quiz_questions SET module_id = $2 WHERE id = $1`, [ids.quiz_questions, ids.learning_modules]);
    await asUser(db, ADMIN, `DELETE FROM public.learning_modules WHERE id = $1`, [ids.learning_modules]);
    assert.equal(await count(db, `SELECT count(*) FROM public.quiz_questions WHERE id = $1 AND module_id IS NULL`, [ids.quiz_questions]), 1);
    await asUser(db, ADMIN, `DELETE FROM public.campaigns WHERE id = $1`, [id]);
    for (const table of TABLES) assert.equal(await count(db, `SELECT count(*) FROM public.${table} WHERE campaign_id = $1`, [id]), 0, table);
  });
});

describe("migration 047: published and archived content is immutable", () => {
  it("still publishes a campaign with manual content: modules become published and missions are created (5, 13)", async () => {
    const db = await createDatabase("047");
    const id = await draftCampaign(db);
    await addContent(db, id);
    await asUser(db, ADMIN, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [id, EMPLOYEE]);
    const result = (await publish(db, id)).rows[0].r;
    assert.equal(result.status, "published");
    assert.equal(result.alreadyPublished, false);
    assert.equal(await count(db, `SELECT count(*) FROM public.learning_modules WHERE campaign_id = $1 AND status = 'published'`, [id]), 1);
    assert.ok(result.missionsCreated >= 3, "lesson, quiz and scenario missions");
    assert.equal((await publish(db, id)).rows[0].r.alreadyPublished, true, "idempotent retry");
  });

  it("refuses inserting each content type into a published campaign, for the admin, service_role and the owner (6, 14)", async () => {
    const db = await createDatabase("047");
    const { id } = await publishedCampaign(db);
    for (const [writer, write] of WRITERS) {
      for (const table of TABLES) await assert.rejects(write(db, INSERT_SQL[table], [id]), LOCKED, `${writer} ${table}`);
    }
  });

  it("refuses updating, archiving and deleting each content type of a published campaign, for every writer (7, 8, 14)", async () => {
    const db = await createDatabase("047");
    const { ids } = await publishedCampaign(db);
    const before = await snapshot(db, { data: true });
    for (const [writer, write] of WRITERS) {
      for (const table of TABLES) {
        await assert.rejects(write(db, EDIT_SQL[table], [ids[table]]), LOCKED, `${writer} ${table} edit`);
        await assert.rejects(write(db, ARCHIVE_SQL[table], [ids[table]]), LOCKED, `${writer} ${table} archive`);
        await assert.rejects(write(db, `DELETE FROM public.${table} WHERE id = $1`, [ids[table]]), LOCKED, `${writer} ${table} delete`);
      }
    }
    // A module's status is refused too (the lifecycle sets it only while the campaign is draft).
    await assert.rejects(db.query(`UPDATE public.learning_modules SET status = 'draft' WHERE id = $1`, [ids.learning_modules]), LOCKED);
    assert.deepEqual(await snapshot(db, { data: true }), before);
  });

  it("refuses moving content out of and into a published campaign (9, 10)", async () => {
    const db = await createDatabase("047");
    const { id: publishedId, ids: publishedIds } = await publishedCampaign(db);
    const draftId = await draftCampaign(db);
    const draftIds = await addContent(db, draftId);
    for (const [writer, write] of WRITERS) {
      for (const table of TABLES) {
        await assert.rejects(write(db, `UPDATE public.${table} SET campaign_id = $2 WHERE id = $1`, [publishedIds[table], draftId]), LOCKED, `${writer} ${table} out`);
        await assert.rejects(write(db, `UPDATE public.${table} SET campaign_id = $2 WHERE id = $1`, [draftIds[table], publishedId]), LOCKED, `${writer} ${table} in`);
      }
    }
    for (const table of TABLES) {
      assert.equal(await count(db, `SELECT count(*) FROM public.${table} WHERE campaign_id = $1`, [publishedId]), 1, table);
      assert.equal(await count(db, `SELECT count(*) FROM public.${table} WHERE campaign_id = $1`, [draftId]), 1, table);
    }
  });

  it("keeps archived campaign content immutable, and archive_campaign still works (12, 13)", async () => {
    const db = await createDatabase("047");
    const { id, ids } = await publishedCampaign(db);
    const result = (await archive(db, id)).rows[0].r;
    assert.equal(result.status, "archived");
    assert.equal(result.alreadyArchived, false);
    for (const [writer, write] of WRITERS) {
      for (const table of TABLES) {
        await assert.rejects(write(db, INSERT_SQL[table], [id]), LOCKED, `${writer} ${table} insert`);
        await assert.rejects(write(db, EDIT_SQL[table], [ids[table]]), LOCKED, `${writer} ${table} edit`);
        await assert.rejects(write(db, `DELETE FROM public.${table} WHERE id = $1`, [ids[table]]), LOCKED, `${writer} ${table} delete`);
      }
    }
    assert.equal((await archive(db, id)).rows[0].r.alreadyArchived, true);
  });

  it("refuses TRUNCATE of a content table holding published content, for every role that holds TRUNCATE", async () => {
    const db = await createDatabase("047");
    await publishedCampaign(db);
    for (const role of ["anon", "authenticated", "service_role"]) {
      await assert.rejects(as(db, `TRUNCATE public.flashcards`, [], role), LOCKED, role);
    }
    await assert.rejects(db.query(`TRUNCATE public.flashcards`), LOCKED, "owner");
    assert.equal(await count(db, `SELECT count(*) FROM public.flashcards`), 1);

    const draftOnly = await createDatabase("047");
    await addContent(draftOnly, await draftCampaign(draftOnly));
    await draftOnly.query(`TRUNCATE public.flashcards`);
    assert.equal(await count(draftOnly, `SELECT count(*) FROM public.flashcards`), 0, "draft-only content can still be truncated by the owner");
  });

  it("offers no bypass: neither lifecycle nor materialisation markers nor another company's admin get through (14)", async () => {
    const db = await createDatabase("047");
    const { id, ids } = await publishedCampaign(db);
    for (const table of TABLES) {
      await db.exec("BEGIN");
      try {
        await db.query(`SELECT set_config('safetyxp.campaign_lifecycle', $1, true), set_config('safetyxp.ai_materialization', $1, true)`, [id]);
        await assert.rejects(db.query(ARCHIVE_SQL[table], [ids[table]]), LOCKED, `${table} status-only change under both markers`);
      } finally {
        await db.exec("ROLLBACK");
      }
      // Another company's admin does not see the row (RLS): nothing is changed.
      assert.equal((await asUser(db, ADMIN_B, EDIT_SQL[table], [ids[table]])).affectedRows, 0, `${table} other company`);
    }
    // The employee has no write path at all.
    await assert.rejects(asUser(db, EMPLOYEE, INSERT_SQL.quiz_questions, [id]), /row-level security|campaign_content_locked/);
  });
});

describe("migration 047: AI-materialised content", () => {
  /** A draft campaign with one AI-provenance row of every type, written under 042's materialisation marker. */
  async function aiCampaign(db) {
    const id = await draftCampaign(db);
    const gc = (await db.query(`INSERT INTO public.generated_content (company_id, content_type, content, status) VALUES ($1, 'lessons', '{}', 'UNDER_REVIEW') RETURNING id`, [COMPANY])).rows[0].id;
    const ids = {};
    await db.exec("BEGIN");
    await db.query(`SELECT set_config('safetyxp.ai_materialization', $1, true)`, [id]);
    ids.learning_modules = (await db.query(`INSERT INTO public.learning_modules (campaign_id, title, content, order_index, source_generated_content_id, source_item_id) VALUES ($1, 'AI module', 'Text', 1, $2, 'l1') RETURNING id`, [id, gc])).rows[0].id;
    ids.quiz_questions = (await db.query(`INSERT INTO public.quiz_questions (campaign_id, question, options, correct_answer, source_generated_content_id, source_item_id) VALUES ($1, 'Q', '["A","B"]', 'A', $2, 'q1') RETURNING id`, [id, gc])).rows[0].id;
    ids.scenarios = (await db.query(`INSERT INTO public.scenarios (campaign_id, title, situation, options, correct_response, source_generated_content_id, source_item_id) VALUES ($1, 'S', 'x', '["A","B"]', 'A', $2, 's1') RETURNING id`, [id, gc])).rows[0].id;
    ids.flashcards = (await db.query(`INSERT INTO public.flashcards (campaign_id, front, back, source_generated_content_id, source_item_id) VALUES ($1, 'F', 'B', $2, 'f1') RETURNING id`, [id, gc])).rows[0].id;
    await db.exec("COMMIT");
    return { id, ids, gc };
  }

  it("keeps 042's provenance rules in draft and its lock (with its own error code) after publication (11)", async () => {
    const db = await createDatabase("047");
    const { id, ids, gc } = await aiCampaign(db);
    // 042 in draft: no provenance without the marker, provenance immutable.
    await assert.rejects(db.query(`INSERT INTO public.quiz_questions (campaign_id, question, options, correct_answer, source_generated_content_id, source_item_id) VALUES ($1, 'Q', '["A"]', 'A', $2, 'q9')`, [id, gc]), /ai_content_provenance_forbidden/);
    await assert.rejects(db.query(`UPDATE public.quiz_questions SET source_item_id = 'other' WHERE id = $1`, [ids.quiz_questions]), /ai_content_provenance_immutable/);
    await assert.rejects(db.query(`UPDATE public.quiz_questions SET source_generated_content_id = NULL, source_item_id = NULL WHERE id = $1`, [ids.quiz_questions]), /ai_content_provenance_immutable/);
    // Draft AI content is still editable (042 allows it; so does 047).
    assert.equal((await db.query(`UPDATE public.quiz_questions SET explanation = 'Edited in draft' WHERE id = $1`, [ids.quiz_questions])).affectedRows, 1);

    await publish(db, id);
    for (const table of TABLES) {
      await assert.rejects(db.query(EDIT_SQL[table], [ids[table]]), /ai_content_locked/, `${table} edit`);
      await assert.rejects(db.query(`DELETE FROM public.${table} WHERE id = $1`, [ids[table]]), /ai_content_locked|content_has_evidence/, `${table} delete`);
    }
    // 042 alone would let a status-only change through under the lifecycle marker; 047 does not.
    for (const table of TABLES) {
      await db.exec("BEGIN");
      try {
        await db.query(`SELECT set_config('safetyxp.campaign_lifecycle', $1, true)`, [id]);
        await assert.rejects(db.query(ARCHIVE_SQL[table], [ids[table]]), LOCKED, `${table} marker status change`);
      } finally {
        await db.exec("ROLLBACK");
      }
    }
  });
});

describe("migration 047: parent campaign locking", () => {
  it("locks the campaign an inserted row enters FOR SHARE (15)", async () => {
    const db = await createDatabase("047");
    const id = await draftCampaign(db);
    for (const table of TABLES) {
      await inTransaction(db, async () => {
        assert.equal(await campaignLockedByMe(db, id), false, "not locked before");
        await db.query(INSERT_SQL[table], [id]);
        assert.equal(await campaignLockedByMe(db, id), true, `${table}: locked by the insert`);
      });
    }
  });

  it("under READ COMMITTED, an update or delete within one campaign relies on the row lock and leaves the campaign unlocked (15)", async () => {
    const db = await createDatabase("047");
    const id = await draftCampaign(db);
    const ids = await addContent(db, id);
    for (const table of TABLES) {
      await inTransaction(db, async () => {
        await db.query(EDIT_SQL[table], [ids[table]]);
        assert.equal(await campaignLockedByMe(db, id), false, `${table}: update`);
        await db.query(`DELETE FROM public.${table} WHERE id = $1`, [ids[table]]);
        assert.equal(await campaignLockedByMe(db, id), false, `${table}: delete`);
      });
    }
  });

  it("under REPEATABLE READ and SERIALIZABLE, an update or delete locks the row's campaign too (15)", async () => {
    const db = await createDatabase("047");
    const id = await draftCampaign(db);
    const ids = await addContent(db, id);
    for (const isolation of ["REPEATABLE READ", "SERIALIZABLE"]) {
      for (const table of TABLES) {
        await inTransaction(db, async () => {
          await db.query(EDIT_SQL[table], [ids[table]]);
          assert.equal(await campaignLockedByMe(db, id), true, `${isolation} ${table}: update`);
        }, isolation);
        await inTransaction(db, async () => {
          await db.query(`DELETE FROM public.${table} WHERE id = $1`, [ids[table]]);
          assert.equal(await campaignLockedByMe(db, id), true, `${isolation} ${table}: delete`);
        }, isolation);
      }
    }
  });

  it("locks the campaign a moved row enters, and under REPEATABLE READ both, in ascending id order (15)", async () => {
    const db = await createDatabase("047");
    const [low, high] = [await draftCampaign(db), await draftCampaign(db)].sort();
    const ids = await addContent(db, high);
    await inTransaction(db, async () => {
      await db.query(`UPDATE public.quiz_questions SET campaign_id = $2 WHERE id = $1`, [ids.quiz_questions, low]);
      assert.equal(await campaignLockedByMe(db, low), true, "entered campaign locked");
      assert.equal(await campaignLockedByMe(db, high), false, "left campaign covered by the row lock");
    });
    await inTransaction(db, async () => {
      await db.query(`UPDATE public.quiz_questions SET campaign_id = $2 WHERE id = $1`, [ids.quiz_questions, low]);
      assert.equal(await campaignLockedByMe(db, low), true);
      assert.equal(await campaignLockedByMe(db, high), true);
    }, "REPEATABLE READ");

    const src = await prosrc(db, FREEZE);
    assert.match(src, /array_agg\(distinct x\.id order by x\.id\)/, "campaign ids are visited in ascending order");
    assert.match(src, /where c\.id = v_id for share;/, "the lock is FOR SHARE");
    assert.doesNotMatch(src, /for update|for no key update|current_setting\('safetyxp\./, "no stronger lock and no marker");
  });

  it("refuses under REPEATABLE READ too, and an insert into a published campaign leaves its row intact", async () => {
    const db = await createDatabase("047");
    const { id, ids } = await publishedCampaign(db);
    await inTransaction(db, async () => {
      await assert.rejects(db.query(EDIT_SQL.quiz_questions, [ids.quiz_questions]), LOCKED);
    }, "REPEATABLE READ");
    await inTransaction(db, async () => {
      await assert.rejects(db.query(INSERT_SQL.scenarios, [id]), LOCKED);
    }, "SERIALIZABLE");
  });
});

describe("migration 047: rollback", () => {
  it("drops exactly the 047 objects, keeps every row and the 042/043 guards, and 047 applies again (16)", async () => {
    const db = await createDatabase("046");
    const pre = await snapshot(db);
    await db.exec(migration(MIGRATION_047));
    const { id, ids } = await publishedCampaign(db);
    const evidence = await snapshot(db, { data: true });
    await db.exec(rollback(ROLLBACK_047));
    const after = await snapshot(db, { data: true });
    for (const key of Object.keys(pre)) assert.deepEqual(after[key], pre[key], `${key}: catalog as before 047`);
    for (const key of Object.keys(evidence).filter((k) => k.startsWith("data_"))) assert.deepEqual(after[key], evidence[key], `${key}: rows kept`);
    // The pre-047 behaviour: manual published content is editable again; AI rules unchanged (pins).
    assert.equal((await asUser(db, ADMIN, EDIT_SQL.flashcards, [ids.flashcards])).affectedRows, 1);
    for (const [signature, pin] of EARLIER_PINS) assert.equal(await md5Of(db, signature), pin, signature);
    await db.exec(migration(MIGRATION_047));
    await assert.rejects(db.query(INSERT_SQL.flashcards, [id]), LOCKED);
  });

  it("refuses when 047 is not installed and while 048 is installed", async () => {
    const without = await createDatabase("046");
    await assert.rejects(without.exec(rollback(ROLLBACK_047)), /rollback_047_refused: migration 047 is not installed/);
    const with048 = await createDatabase("048");
    await assert.rejects(with048.exec(rollback(ROLLBACK_047)), /rollback_047_refused: migration 048 is installed/);
    await with048.exec(rollback(ROLLBACK_048));
    await with048.exec(rollback(ROLLBACK_047));
    assert.equal(await md5Of(with048, FREEZE), undefined);
    assert.ok(MIGRATIONS.includes(MIGRATION_048));
  });
});
