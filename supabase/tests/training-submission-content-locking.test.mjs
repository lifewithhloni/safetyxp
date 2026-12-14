// Tests for migration 048 (training submission content locking), its rollback, and migrations 047 and 048
// together. Applies the real migration files and rollbacks to an in-process Postgres (PGlite) on top of a
// minimal stub of the Supabase platform. Never connects to a Supabase project or any other database, and
// writes nothing to disk.
//
// Limitation: PGlite is a single connection, so concurrent sessions cannot run here. This suite proves which
// content rows each submission function locks (a row lock is visible as the row's xmax inside the locking
// transaction), the statement order, the unchanged behaviour, the corrected failed-quiz status, privileges and
// the rollback. It does NOT establish real-PostgreSQL concurrency correctness (a separate, owner-approved
// stage, T6).
//
// Test-only seams (throwaway databases only): direct superuser edits of fixture rows (mission status set to
// missed / overdue, which no function sets today).
//
// Run: node --test supabase/tests/training-submission-content-locking.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_046 = "046_training_completion_and_activity_xp.sql";
const MIGRATION_047 = "047_published_campaign_content_immutability.sql";
const MIGRATION_048 = "048_training_submission_content_locking.sql";
const ROLLBACK_046 = "046_training_completion_and_activity_xp.rollback.sql";
const ROLLBACK_047 = "047_published_campaign_content_immutability.rollback.sql";
const ROLLBACK_048 = "048_training_submission_content_locking.rollback.sql";

const LESSON = "public.complete_lesson_mission(uuid, uuid, uuid)";
const QUIZ = "public.submit_quiz_attempt(uuid, uuid, uuid, jsonb)";
const SCENARIO = "public.submit_scenario_responses(uuid, uuid, uuid, jsonb)";
const PUBLIC_FUNCTIONS = [LESSON, QUIZ, SCENARIO];
const HELPERS = ["public.training_activity_xp(text)", "public.training_lock_mission_context(uuid, uuid, text)", "public.training_recompute_participant(uuid, uuid)"];
const PINS_046 = { [LESSON]: "577e9cf43559a07e0cbbf0e9d909a86c", [QUIZ]: "76f33ebc632342fe6117674b8942d19f", [SCENARIO]: "169eaa3d10367bba793244daa13f3bf2" };
const PINS_048 = { [LESSON]: "128a3b4c71ba26fcef24a301fadeafd3", [QUIZ]: "1dbce315979c6eab6775b4f031d72ba6", [SCENARIO]: "f4d0f07cab8d316d405bfb1a0aac0c2b" };
const HELPER_PINS = {
  "public.training_activity_xp(text)": "be6a4134e42323320a8ce948da22db94",
  "public.training_lock_mission_context(uuid, uuid, text)": "4fb0b9b3e97bec442b54bc627eebdeff",
  "public.training_recompute_participant(uuid, uuid)": "76c67b5c4e37729acf9aa4294a9f6aa3",
};

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const ADMIN = "a0000000-0000-4000-8000-00000000000a";
const EMPLOYEE = "a0000000-0000-4000-8000-00000000000c";
const EMPLOYEE2 = "a0000000-0000-4000-8000-00000000000d";
const SECRET_EXPLANATION = "EXPLANATION-MARKER-7f3a";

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

async function createDatabase(through = "048") {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) {
    await db.exec(migrationSql(name));
    if (name.startsWith("001_")) {
      await db.exec(`
        INSERT INTO auth.users (id, email) SELECT u, u || '@example.test' FROM unnest(ARRAY['${[ADMIN, EMPLOYEE, EMPLOYEE2].join("','")}']::uuid[]) u;
        INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN}', '${COMPANY}', 'admin@a.test', 'A', 'Admin', 'admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES
          ('${EMPLOYEE}', '${COMPANY}', 'e1@a.test', 'A', 'Employee', 'employee'),
          ('${EMPLOYEE2}', '${COMPANY}', 'e2@a.test', 'A', 'Employee2', 'employee');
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

const count = async (db, sql, params = []) => Number(Object.values((await db.query(sql, params)).rows[0])[0]);
const one = async (db, sql, params = []) => (await db.query(sql, params)).rows[0];
const prosrc = async (db, signature) => (await db.query(`SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure($1)`, [signature])).rows[0]?.prosrc;
const md5Of = async (db, signature) => (await db.query(`SELECT md5(replace(prosrc, chr(13), '')) AS m FROM pg_proc WHERE oid = to_regprocedure($1)`, [signature])).rows[0]?.m;
const properties = async (db, signature) => (await db.query(`
  SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS secdef, p.proconfig::text AS config,
         (SELECT string_agg(CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type, ',' ORDER BY 1)
            FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee <> p.proowner) AS grants
  FROM pg_proc p WHERE p.oid = to_regprocedure($1)`, [signature])).rows[0];
/** Everything about a function's interface except its body. */
const signatureOf = async (db, signature) => (await db.query(`
  SELECT p.oid::text AS oid, p.proname, p.proargtypes::regtype[]::text AS args, p.proargnames::text AS names, p.prorettype::regtype::text AS returns,
         p.provolatile::text AS volatility, p.prokind::text AS kind, p.prolang::regproc::text AS lang,
         (SELECT d.description FROM pg_description d WHERE d.classoid = 'pg_proc'::regclass AND d.objoid = p.oid) AS comment
  FROM pg_proc p WHERE p.oid = to_regprocedure($1)`, [signature])).rows[0];

/**
 * A published campaign: two lesson modules, two active quiz questions (Q1 correct index 0, Q2 correct index 2),
 * one archived quiz question (Q3), two active scenarios (S1 correct 0, S2 correct 1), one archived scenario (S3),
 * a flashcard; participants assigned after publishing.
 */
async function campaign(db, { participants = [EMPLOYEE] } = {}) {
  const id = randomUUID();
  await db.query(`INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline)
    VALUES ($1, $2, 'Campaign', '2027-01-31T00:00:00Z', '2027-01-29T00:00:00Z')`, [id, COMPANY]);
  const modules = [];
  for (let i = 1; i <= 2; i += 1) modules.push((await db.query(`INSERT INTO public.learning_modules (campaign_id, title, content, order_index) VALUES ($1, $2, 'Lesson text', $3) RETURNING id`, [id, `Module ${i}`, i])).rows[0].id);
  const [q1, q2, q3, s1, s2, s3] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await db.query(`INSERT INTO public.quiz_questions (id, campaign_id, question, options, correct_answer, explanation, status) VALUES
    ($1, $4, 'Q1?', '["Yes","No"]', 'Yes', '${SECRET_EXPLANATION}-q1', 'active'),
    ($2, $4, 'Q2?', '["Red","Green","Blue"]', 'Blue', '${SECRET_EXPLANATION}-q2', 'active'),
    ($3, $4, 'Q3?', '["Up","Down"]', 'Up', 'retired', 'archived')`, [q1, q2, q3, id]);
  await db.query(`INSERT INTO public.scenarios (id, campaign_id, title, situation, options, correct_response, explanation, status) VALUES
    ($1, $4, 'S1', 'x', '["Act","Wait"]', 'Act', 'Because acting', 'active'),
    ($2, $4, 'S2', 'y', '["Run","Report"]', 'Report', 'Because reporting', 'active'),
    ($3, $4, 'S3', 'z', '["Stay","Go"]', 'Go', 'retired', 'archived')`, [s1, s2, s3, id]);
  await db.query(`INSERT INTO public.flashcards (campaign_id, front, back) VALUES ($1, 'F', 'B')`, [id]);
  await as(db, `SELECT public.publish_campaign($1, $2, $3)`, [ADMIN, COMPANY, id]);
  if (participants.length) {
    await asUser(db, ADMIN, `INSERT INTO public.campaign_participants (campaign_id, employee_id) SELECT $1, unnest($2::uuid[])`, [id, participants]);
  }
  return { id, modules, q1, q2, q3, s1, s2, s3 };
}

async function missions(db, campaignId, employee = EMPLOYEE) {
  const rows = (await db.query(`SELECT id, type, module_id FROM public.daily_missions WHERE campaign_id = $1 AND employee_id = $2 ORDER BY order_index, id`, [campaignId, employee])).rows;
  return { lessons: rows.filter((r) => r.type === "lesson").map((r) => r.id), lessonModules: rows.filter((r) => r.type === "lesson").map((r) => r.module_id),
    quiz: rows.find((r) => r.type === "quiz")?.id, scenario: rows.find((r) => r.type === "scenario")?.id };
}

const lessonSql = `SELECT public.complete_lesson_mission($1, $2, $3) AS r`;
const quizSql = `SELECT public.submit_quiz_attempt($1, $2, $3, $4::jsonb) AS r`;
const scenarioSql = `SELECT public.submit_scenario_responses($1, $2, $3, $4::jsonb) AS r`;
const lesson = async (db, employee, mission, request = randomUUID()) => (await as(db, lessonSql, [employee, mission, request])).rows[0].r;
const quiz = async (db, employee, mission, answers, request = randomUUID()) => (await as(db, quizSql, [employee, mission, request, JSON.stringify(answers)])).rows[0].r;
const scenario = async (db, employee, mission, responses, request = randomUUID()) => (await as(db, scenarioSql, [employee, mission, request, JSON.stringify(responses)])).rows[0].r;

const quizAnswers = (c, { q1 = true, q2 = true } = {}) => [
  { questionId: c.q1, selectedOptionIndex: q1 ? 0 : 1 },
  { questionId: c.q2, selectedOptionIndex: q2 ? 2 : 0 },
];
const scenarioResponses = (c, { s1 = true, s2 = true } = {}) => [
  { scenarioId: c.s1, selectedOptionIndex: s1 ? 0 : 1 },
  { scenarioId: c.s2, selectedOptionIndex: s2 ? 1 : 0 },
];

const xp = async (db, employee = EMPLOYEE) => (await db.query(`SELECT total_xp, current_level FROM public.employee_xp WHERE employee_id = $1`, [employee])).rows[0] ?? null;
const missionRow = (db, id) => one(db, `SELECT status, xp_reward FROM public.daily_missions WHERE id = $1`, [id]);
const participant = (db, campaignId, employee = EMPLOYEE) => one(db, `SELECT status, completion_percentage::text AS pct, completed_at FROM public.campaign_participants WHERE campaign_id = $1 AND employee_id = $2`, [campaignId, employee]);
const audits = (db, mission) => count(db, `SELECT count(*) FROM public.audit_logs WHERE entity_type = 'training_submission' AND entity_id = $1`, [mission]);

/**
 * Calls a submission function as service_role inside a transaction, then (as the superuser, still inside it)
 * reports which of `rows` ({table, id}) the transaction holds locked, and rolls everything back.
 */
async function locksTakenBy(db, sql, params, rows) {
  await db.exec("BEGIN");
  try {
    await db.exec("SET LOCAL ROLE service_role");
    const result = (await db.query(sql, params)).rows[0].r;
    await db.exec("RESET ROLE");
    const locked = {};
    for (const { table, id, label } of rows) {
      locked[label] = (await db.query(`SELECT (t.xmax::text = pg_current_xact_id()::text) AS mine FROM public.${table} t WHERE t.id = $1`, [id])).rows[0].mine;
    }
    return { result, locked };
  } finally {
    await db.exec("ROLLBACK");
  }
}

/** Catalog (and optional data) fingerprint. */
async function snapshot(db, { data = false } = {}) {
  const queries = {
    functions: `SELECT p.oid::regprocedure::text || '|' || p.oid::text || '|' || md5(replace(p.prosrc, chr(13), '')) || '|' || pg_get_userbyid(p.proowner) || '|' || p.prosecdef || '|' || coalesce(p.proconfig::text, '') || '|' || coalesce(p.proacl::text, '') AS x FROM pg_proc p WHERE p.pronamespace IN ('public'::regnamespace, 'auth'::regnamespace)`,
    comments: `SELECT objoid::regprocedure::text || '|' || md5(description) AS x FROM pg_description WHERE classoid = 'pg_proc'::regclass AND objoid IN (SELECT oid FROM pg_proc WHERE pronamespace = 'public'::regnamespace)`,
    triggers: `SELECT tgrelid::regclass::text || '|' || tgname || '|' || tgenabled::text || '|' || tgtype || '|' || tgfoid::regprocedure::text AS x FROM pg_trigger WHERE NOT tgisinternal`,
    policies: `SELECT schemaname || '.' || tablename || '|' || policyname || '|' || cmd || '|' || roles::text || '|' || md5(coalesce(qual, '')) || '|' || md5(coalesce(with_check, '')) AS x FROM pg_policies`,
    relations: `SELECT c.oid::regclass::text || '|' || c.relkind::text || '|' || pg_get_userbyid(c.relowner) || '|' || c.relrowsecurity || '|' || c.relforcerowsecurity || '|' || coalesce(c.relacl::text, '') AS x FROM pg_class c WHERE c.relnamespace IN ('public'::regnamespace, 'storage'::regnamespace, 'auth'::regnamespace)`,
    constraints: `SELECT conrelid::regclass::text || '|' || conname || '|' || md5(pg_get_constraintdef(oid)) AS x FROM pg_constraint WHERE connamespace = 'public'::regnamespace`,
  };
  if (data) {
    for (const table of ["campaigns", "learning_modules", "quiz_questions", "scenarios", "campaign_participants", "daily_missions", "mission_progress",
      "quiz_answers", "scenario_answers", "employee_xp", "audit_logs", "certificates"]) {
      queries[`data_${table}`] = `SELECT to_jsonb(t)::text AS x FROM public.${table} t`;
    }
  }
  const out = {};
  for (const [key, sql] of Object.entries(queries)) out[key] = (await db.query(sql)).rows.map((row) => row.x).sort();
  return out;
}

// -------------------------------------------------------------------------------------------------

describe("migration 048: files, preconditions and catalog", () => {
  it("follows migration 047, with a rollback (1, 19)", () => {
    const index = MIGRATIONS.indexOf(MIGRATION_048);
    assert.ok(index > 0);
    assert.equal(MIGRATIONS[index - 1], MIGRATION_047);
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_048));
  });

  it("refuses without 047, without the accepted 046, and when applied twice (1)", async () => {
    const without047 = await createDatabase("046");
    await assert.rejects(without047.exec(migration(MIGRATION_048)), /migration_048_refused: migration 047 is not installed/);
    const without046 = await createDatabase("045");
    await assert.rejects(without046.exec(migration(MIGRATION_048)), /migration_048_refused: migration 046 is missing/);
    const twice = await createDatabase("048");
    await assert.rejects(twice.exec(migration(MIGRATION_048)), /migration_048_refused: .*048 is already applied/);
  });

  it("replaces exactly the three function bodies, keeping oids, signatures, comments, owner, security and grants (2, 3)", async () => {
    const db = await createDatabase("047");
    const c = await campaign(db);
    const before = await snapshot(db, { data: true });
    const interfaces = {};
    for (const signature of [...PUBLIC_FUNCTIONS, ...HELPERS]) interfaces[signature] = await signatureOf(db, signature);
    await db.exec(migration(MIGRATION_048));
    const after = await snapshot(db, { data: true });
    for (const key of Object.keys(before).filter((k) => k !== "functions")) assert.deepEqual(after[key], before[key], `${key} unchanged`);
    const changed = after.functions.filter((x) => !before.functions.includes(x)).map((x) => x.split("|")[0]).sort();
    assert.deepEqual(changed, ["complete_lesson_mission(uuid,uuid,uuid)", "submit_quiz_attempt(uuid,uuid,uuid,jsonb)", "submit_scenario_responses(uuid,uuid,uuid,jsonb)"]);
    for (const signature of [...PUBLIC_FUNCTIONS, ...HELPERS]) assert.deepEqual(await signatureOf(db, signature), interfaces[signature], `${signature} interface`);
    for (const signature of PUBLIC_FUNCTIONS) {
      assert.equal(await md5Of(db, signature), PINS_048[signature]);
      assert.deepEqual(await properties(db, signature), { owner: "postgres", secdef: true, config: '{"search_path=\\"\\""}', grants: "service_role:EXECUTE" }, signature);
    }
    for (const signature of HELPERS) {
      assert.equal(await md5Of(db, signature), HELPER_PINS[signature], `${signature} unchanged`);
      assert.deepEqual(await properties(db, signature), { owner: "postgres", secdef: true, config: '{"search_path=\\"\\""}', grants: null }, signature);
    }
    assert.ok(c.id);
  });

  it("refuses anon and authenticated on the submission functions, and every client role on the helpers (3)", async () => {
    const db = await createDatabase("048");
    const c = await campaign(db);
    const m = await missions(db, c.id);
    for (const role of ["anon", "authenticated"]) {
      await assert.rejects(as(db, lessonSql, [EMPLOYEE, m.lessons[0], randomUUID()], role), /permission denied/, role);
      await assert.rejects(as(db, quizSql, [EMPLOYEE, m.quiz, randomUUID(), JSON.stringify(quizAnswers(c))], role), /permission denied/, role);
      await assert.rejects(as(db, scenarioSql, [EMPLOYEE, m.scenario, randomUUID(), JSON.stringify(scenarioResponses(c))], role), /permission denied/, role);
    }
    for (const role of ["anon", "authenticated", "service_role"]) {
      await assert.rejects(as(db, `SELECT public.training_recompute_participant($1, $2)`, [c.id, EMPLOYEE], role), /permission denied/, role);
      await assert.rejects(as(db, `SELECT * FROM public.training_lock_mission_context($1, $2, 'quiz')`, [EMPLOYEE, m.quiz], role), /permission denied/, role);
    }
  });
});

describe("migration 048: content locking", () => {
  it("source order: context locks, then the content lock, then idempotency, then the content reads (4-8)", async () => {
    const db = await createDatabase("048");
    const lessonSrc = await prosrc(db, LESSON);
    const pos = (src, needle) => { const i = src.indexOf(needle); assert.ok(i >= 0, `missing: ${needle}`); return i; };
    assert.ok(pos(lessonSrc, "training_lock_mission_context(p_employee_id, p_mission_id, 'lesson')") < pos(lessonSrc, "where lm.id = v_ctx.o_module_id for share"));
    assert.ok(pos(lessonSrc, "where lm.id = v_ctx.o_module_id for share") < pos(lessonSrc, "from public.audit_logs a"));
    assert.ok(pos(lessonSrc, "from public.audit_logs a") < pos(lessonSrc, "lesson_content_unavailable"));

    for (const [signature, table, alias, type] of [[QUIZ, "quiz_questions", "q", "quiz"], [SCENARIO, "scenarios", "s", "scenario"]]) {
      const src = await prosrc(db, signature);
      const lock = `perform 1 from public.${table} ${alias} where ${alias}.campaign_id = v_ctx.o_campaign_id order by ${alias}.id for share;`;
      assert.ok(pos(src, `training_lock_mission_context(p_employee_id, p_mission_id, '${type}')`) < pos(src, lock), `${type}: context first`);
      assert.ok(pos(src, lock) < pos(src, "from public.audit_logs a"), `${type}: lock before idempotency`);
      assert.ok(pos(src, lock) < pos(src, `from public.${table} ${alias} where ${alias}.campaign_id = v_ctx.o_campaign_id and ${alias}.status = 'active'`), `${type}: lock before the active set`);
      assert.equal(src.split(" for share").length - 1, 1, `${type}: one content lock statement, ascending id`);
      assert.doesNotMatch(src, /for update|nowait|skip locked/, `${type}: no other lock`);
    }
  });

  it("locks the lesson's module, and no other module (4)", async () => {
    const db = await createDatabase("048");
    const c = await campaign(db);
    const m = await missions(db, c.id);
    const { result, locked } = await locksTakenBy(db, lessonSql, [EMPLOYEE, m.lessons[0], randomUUID()], [
      { table: "learning_modules", id: m.lessonModules[0], label: "own" }, { table: "learning_modules", id: m.lessonModules[1], label: "other" }]);
    assert.equal(result.xpAwarded, 10);
    assert.deepEqual(locked, { own: true, other: false });

    const before = await createDatabase("047");
    const c0 = await campaign(before);
    const m0 = await missions(before, c0.id);
    const { locked: locked046 } = await locksTakenBy(before, lessonSql, [EMPLOYEE, m0.lessons[0], randomUUID()], [{ table: "learning_modules", id: m0.lessonModules[0], label: "own" }]);
    assert.deepEqual(locked046, { own: false }, "046 alone does not lock the module");
  });

  it("locks every quiz question of the campaign, archived included, and none of another campaign (5, 7)", async () => {
    const db = await createDatabase("048");
    const c = await campaign(db);
    const other = await campaign(db, { participants: [] });
    const m = await missions(db, c.id);
    const rows = [["q1", c.q1], ["q2", c.q2], ["q3_archived", c.q3], ["other_campaign", other.q1]].map(([label, id]) => ({ table: "quiz_questions", id, label }));
    const failed = await locksTakenBy(db, quizSql, [EMPLOYEE, m.quiz, randomUUID(), JSON.stringify(quizAnswers(c, { q2: false }))], rows);
    assert.equal(failed.result.passed, false);
    assert.deepEqual(failed.locked, { q1: true, q2: true, q3_archived: true, other_campaign: false });

    const before = await createDatabase("047");
    const c0 = await campaign(before);
    const m0 = await missions(before, c0.id);
    const { locked } = await locksTakenBy(before, quizSql, [EMPLOYEE, m0.quiz, randomUUID(), JSON.stringify(quizAnswers(c0))], [{ table: "quiz_questions", id: c0.q3, label: "q3_archived" }]);
    assert.deepEqual(locked, { q3_archived: false }, "046 alone does not lock the question set");
  });

  it("locks every scenario of the campaign, archived included, and none of another campaign (6, 8)", async () => {
    const db = await createDatabase("048");
    const c = await campaign(db);
    const other = await campaign(db, { participants: [] });
    const m = await missions(db, c.id);
    const rows = [["s1", c.s1], ["s2", c.s2], ["s3_archived", c.s3], ["other_campaign", other.s1]].map(([label, id]) => ({ table: "scenarios", id, label }));
    const { result, locked } = await locksTakenBy(db, scenarioSql, [EMPLOYEE, m.scenario, randomUUID(), JSON.stringify(scenarioResponses(c, { s1: false }))], rows);
    assert.equal(result.missionStatus, "completed");
    assert.deepEqual(locked, { s1: true, s2: true, s3_archived: true, other_campaign: false });
  });

  it("takes the content locks before the idempotency check: a replay locks them too and still writes nothing", async () => {
    const db = await createDatabase("048");
    const c = await campaign(db);
    const m = await missions(db, c.id);
    const request = randomUUID();
    const first = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q2: false }), request);
    const { result, locked } = await locksTakenBy(db, quizSql, [EMPLOYEE, m.quiz, request, JSON.stringify(quizAnswers(c, { q2: false }))], [{ table: "quiz_questions", id: c.q3, label: "q3_archived" }]);
    assert.deepEqual(result, { ...first, replayed: true });
    assert.deepEqual(locked, { q3_archived: true });
    assert.equal(await audits(db, m.quiz), 1);
    assert.equal(await count(db, `SELECT count(*) FROM public.quiz_answers WHERE employee_id = $1`, [EMPLOYEE]), 2);
  });
});

describe("migration 048: behaviour preserved", () => {
  it("keeps quiz scoring, retries, the threshold, first-pass XP 30 and the refusal after a pass (9-11)", async () => {
    const db = await createDatabase("048");
    const c = await campaign(db);
    const m = await missions(db, c.id);
    const fail1 = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q1: false, q2: false }));
    assert.deepEqual([fail1.attempt, fail1.score, fail1.passed, fail1.correctCount, fail1.questionCount, fail1.xpAwarded, fail1.missionStatus], [1, 0, false, 0, 2, 0, "in_progress"]);
    assert.equal(fail1.feedback, undefined, "no feedback on a failed attempt");
    assert.doesNotMatch(JSON.stringify(fail1), new RegExp(SECRET_EXPLANATION));
    const fail2 = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q2: false }));
    assert.deepEqual([fail2.attempt, fail2.score, fail2.passed], [2, 50, false], "50 < 80 (default minimum)");
    const pass = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c));
    assert.deepEqual([pass.attempt, pass.score, pass.passed, pass.xpAwarded, pass.missionStatus], [3, 100, true, 30, "completed"]);
    assert.equal(pass.feedback.length, 2);
    assert.equal(pass.feedback[1].correctOptionIndex, 2);
    assert.deepEqual(await missionRow(db, m.quiz), { status: "completed", xp_reward: 30 });
    await assert.rejects(quiz(db, EMPLOYEE, m.quiz, quizAnswers(c)), /mission_already_completed/);
    assert.equal((await xp(db)).total_xp, 30);
    assert.equal(await count(db, `SELECT count(*) FROM public.quiz_answers WHERE employee_id = $1 AND quiz_question_id = $2`, [EMPLOYEE, c.q3]), 0, "the archived question is never answered");
  });

  it("refuses a submission naming an archived question as before (item set mismatch)", async () => {
    const db = await createDatabase("048");
    const c = await campaign(db);
    const m = await missions(db, c.id);
    await assert.rejects(quiz(db, EMPLOYEE, m.quiz, [...quizAnswers(c), { questionId: c.q3, selectedOptionIndex: 0 }]), (e) => /invalid_submission/.test(e.message) && e.detail === "item_set_mismatch");
    await assert.rejects(scenario(db, EMPLOYEE, m.scenario, [{ scenarioId: c.s3, selectedOptionIndex: 1 }, scenarioResponses(c)[0]]), (e) => /invalid_submission/.test(e.message) && e.detail === "item_set_mismatch");
  });

  it("keeps lesson XP 10 and scenario XP 20, once, and completes the participant as before (12, 13, 18)", async () => {
    const db = await createDatabase("048");
    const c = await campaign(db);
    const m = await missions(db, c.id);
    assert.equal((await participant(db, c.id)).status, "assigned");
    assert.equal((await lesson(db, EMPLOYEE, m.lessons[0])).xpAwarded, 10);
    assert.equal((await participant(db, c.id)).status, "active");
    const again = await lesson(db, EMPLOYEE, m.lessons[0]);
    assert.deepEqual([again.alreadyCompleted, again.xpAwarded], [true, 0]);
    assert.equal((await lesson(db, EMPLOYEE, m.lessons[1])).xpAwarded, 10);
    const sc = await scenario(db, EMPLOYEE, m.scenario, scenarioResponses(c, { s1: false }));
    assert.deepEqual([sc.xpAwarded, sc.correctCount, sc.scenarioCount, sc.missionStatus], [20, 1, 2, "completed"]);
    await assert.rejects(scenario(db, EMPLOYEE, m.scenario, scenarioResponses(c)), /mission_already_completed/);
    assert.equal((await participant(db, c.id)).status, "active");
    const pass = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c));
    assert.deepEqual([pass.participantStatus, String(pass.completionPercentage)], ["completed", "100"]);
    const done = await participant(db, c.id);
    assert.equal(done.status, "completed");
    assert.ok(done.completed_at);
    assert.deepEqual(await xp(db), { total_xp: 70, current_level: 1 });
    assert.equal(await count(db, `SELECT sum(xp_reward) FROM public.daily_missions WHERE employee_id = $1 AND status = 'completed'`, [EMPLOYEE]), 70);
    assert.equal(await count(db, `SELECT count(*) FROM public.certificates`), 0, "no certificate issued");
  });

  it("replays without duplicate XP, answers or audit rows, and keeps request-id conflicts (14, 15)", async () => {
    const db = await createDatabase("048");
    const c = await campaign(db, { participants: [EMPLOYEE, EMPLOYEE2] });
    const m = await missions(db, c.id);
    const m2 = await missions(db, c.id, EMPLOYEE2);
    const [rl, rq, rs] = [randomUUID(), randomUUID(), randomUUID()];
    const l = await lesson(db, EMPLOYEE, m.lessons[0], rl);
    const q = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c), rq);
    const s = await scenario(db, EMPLOYEE, m.scenario, scenarioResponses(c), rs);
    const before = await snapshot(db, { data: true });
    assert.deepEqual(await lesson(db, EMPLOYEE, m.lessons[0], rl), { ...l, replayed: true });
    assert.deepEqual(await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c), rq), { ...q, replayed: true });
    assert.deepEqual(await scenario(db, EMPLOYEE, m.scenario, scenarioResponses(c), rs), { ...s, replayed: true });
    assert.deepEqual(await snapshot(db, { data: true }), before, "replays write nothing");
    assert.equal((await xp(db)).total_xp, 60);

    await assert.rejects(quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q1: false }), rq), /request_id_conflict/, "other payload");
    await assert.rejects(lesson(db, EMPLOYEE, m.lessons[1], rl), /request_id_conflict/, "other mission");
    await assert.rejects(quiz(db, EMPLOYEE2, m2.quiz, quizAnswers(c), rs), /request_id_conflict/, "other employee and activity");
    await assert.rejects(scenario(db, EMPLOYEE2, m2.scenario, scenarioResponses(c), rq), /request_id_conflict/, "other employee and activity");
    assert.deepEqual(await snapshot(db, { data: true }), before, "conflicts write nothing");
  });

  it("returns the persisted status after a failed quiz on missed, overdue, scheduled and in_progress missions (16, 17)", async () => {
    const db = await createDatabase("048");
    const c = await campaign(db);
    const m = await missions(db, c.id);
    for (const status of ["missed", "overdue"]) {
      await db.query(`UPDATE public.daily_missions SET status = $2 WHERE id = $1`, [m.quiz, status]);
      const failed = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q2: false }));
      assert.equal(failed.missionStatus, status, `${status}: result`);
      assert.equal((await missionRow(db, m.quiz)).status, status, `${status}: stored status unchanged (policy unchanged)`);
      const audit = await one(db, `SELECT metadata -> 'result' ->> 'missionStatus' AS s FROM public.audit_logs WHERE entity_type = 'training_submission' AND (metadata ->> 'requestId') = $1`, [failed.requestId]);
      assert.equal(audit.s, status, `${status}: audit result`);
    }
    await db.query(`UPDATE public.daily_missions SET status = 'scheduled' WHERE id = $1`, [m.quiz]);
    assert.equal((await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q2: false }))).missionStatus, "in_progress", "scheduled moves to in_progress");
    assert.equal((await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q2: false }))).missionStatus, "in_progress", "in_progress stays");
    // A pass on an overdue mission still completes it with 30 XP (completion of missed/overdue is unchanged).
    await db.query(`UPDATE public.daily_missions SET status = 'overdue' WHERE id = $1`, [m.quiz]);
    const pass = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c));
    assert.deepEqual([pass.missionStatus, pass.xpAwarded], ["completed", 30]);
    assert.deepEqual(await missionRow(db, m.quiz), { status: "completed", xp_reward: 30 });
  });
});

describe("migrations 047 and 048 together", () => {
  it("refuses every edit of the content a submission grades against, before, during and after the submission", async () => {
    const db = await createDatabase("048");
    const c = await campaign(db);
    const m = await missions(db, c.id);
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.quiz_questions SET correct_answer = 'No' WHERE id = $1`, [c.q1]), /campaign_content_locked/);
    await assert.rejects(asUser(db, ADMIN, `INSERT INTO public.quiz_questions (campaign_id, question, options, correct_answer) VALUES ($1, 'New?', '["A"]', 'A')`, [c.id]), /campaign_content_locked/);
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.scenarios SET status = 'active' WHERE id = $1`, [c.s3]), /campaign_content_locked/);
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.learning_modules SET content = '' WHERE campaign_id = $1`, [c.id]), /campaign_content_locked/);

    // Inside the submitting transaction (the only interleaving one connection can run), the content is
    // still frozen: grading, stored answers and feedback all agree.
    await db.exec("BEGIN");
    try {
      await db.exec("SET LOCAL ROLE service_role");
      const pass = (await db.query(quizSql, [EMPLOYEE, m.quiz, randomUUID(), JSON.stringify(quizAnswers(c))])).rows[0].r;
      await db.exec("RESET ROLE");
      await assert.rejects(db.query(`UPDATE public.quiz_questions SET correct_answer = 'No' WHERE id = $1`, [c.q1]), /campaign_content_locked/);
      assert.equal(pass.passed, true);
    } finally {
      await db.exec("ROLLBACK");
    }
    const pass = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c));
    const stored = (await db.query(`SELECT quiz_question_id::text AS id, selected_answer, is_correct FROM public.quiz_answers WHERE employee_id = $1 ORDER BY selected_answer`, [EMPLOYEE])).rows;
    assert.deepEqual(stored, [{ id: c.q2, selected_answer: "Blue", is_correct: true }, { id: c.q1, selected_answer: "Yes", is_correct: true }]);
    assert.deepEqual(pass.feedback.map((f) => [f.questionId, f.isCorrect, f.correctAnswer]), [[c.q1, true, "Yes"], [c.q2, true, "Blue"]]);
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.quiz_questions WHERE id = $1`, [c.q3]), /campaign_content_locked/);
  });

  it("applies and rolls back in order: 048 -> 047 -> 046 rollbacks, then 046 -> 047 -> 048 again", async () => {
    const db = await createDatabase("048");
    const c = await campaign(db);
    const m = await missions(db, c.id);
    await lesson(db, EMPLOYEE, m.lessons[0]);
    const data = await snapshot(db, { data: true });
    await assert.rejects(db.exec(rollback(ROLLBACK_047)), /rollback_047_refused: migration 048 is installed/);
    await db.exec(rollback(ROLLBACK_048));
    await db.exec(rollback(ROLLBACK_047));
    await db.exec(rollback(ROLLBACK_046));
    const rolled = await snapshot(db, { data: true });
    for (const key of Object.keys(data).filter((k) => k.startsWith("data_"))) assert.deepEqual(rolled[key], data[key], `${key}: rows kept`);
    await db.exec(migration(MIGRATION_046));
    await db.exec(migration(MIGRATION_047));
    await db.exec(migration(MIGRATION_048));
    for (const signature of PUBLIC_FUNCTIONS) assert.equal(await md5Of(db, signature), PINS_048[signature]);
    assert.equal((await lesson(db, EMPLOYEE, m.lessons[1])).xpAwarded, 10);
  });
});

describe("migration 048: rollback", () => {
  it("restores the exact 046 functions (bodies, oids, comments, owner, grants) and keeps every row (19)", async () => {
    const db = await createDatabase("047");
    const pre = await snapshot(db);
    await db.exec(migration(MIGRATION_048));
    const c = await campaign(db);
    const m = await missions(db, c.id);
    await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q2: false }));
    const evidence = await snapshot(db, { data: true });
    await db.exec(rollback(ROLLBACK_048));
    const after = await snapshot(db, { data: true });
    for (const key of Object.keys(pre)) assert.deepEqual(after[key], pre[key], `${key}: catalog as before 048`);
    for (const key of Object.keys(evidence).filter((k) => k.startsWith("data_"))) assert.deepEqual(after[key], evidence[key], `${key}: rows kept`);
    for (const signature of PUBLIC_FUNCTIONS) {
      assert.equal(await md5Of(db, signature), PINS_046[signature], signature);
      assert.deepEqual(await properties(db, signature), { owner: "postgres", secdef: true, config: '{"search_path=\\"\\""}', grants: "service_role:EXECUTE" });
    }
    // The 046 behaviour is back: a failed attempt on a missed mission reports in_progress (T5 finding 4b).
    await db.query(`UPDATE public.daily_missions SET status = 'missed' WHERE id = $1`, [m.quiz]);
    assert.equal((await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q2: false }))).missionStatus, "in_progress");
    await db.exec(migration(MIGRATION_048));
    assert.equal((await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q2: false }))).missionStatus, "missed");
  });

  it("refuses when 048 is not installed", async () => {
    const db = await createDatabase("047");
    await assert.rejects(db.exec(rollback(ROLLBACK_048)), /rollback_048_refused: migration 048 is not installed/);
  });
});
