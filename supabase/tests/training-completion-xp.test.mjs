// Tests for migration 046 (employee training completion and activity XP) and its rollback. Applies the
// real migration files 001-046 and the real 046 rollback to an in-process Postgres (PGlite) on top of a
// minimal stub of the Supabase platform. Never connects to a Supabase project or any other database, and
// writes nothing to disk.
//
// Limitation: PGlite is a single connection, so concurrent sessions cannot run here. This suite proves the
// function behaviour, the lock statements and their order, idempotency, atomicity, privileges and the
// rollback. It does NOT establish real-PostgreSQL concurrency correctness (a separate, owner-approved stage).
//
// Test-only seams (throwaway databases only): failing triggers on audit_logs / employee_xp to prove
// atomicity, and direct superuser edits of fixture rows.
//
// Run: node --test supabase/tests/training-completion-xp.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_046 = "046_training_completion_and_activity_xp.sql";
const ROLLBACK_046 = "046_training_completion_and_activity_xp.rollback.sql";

const LESSON = "public.complete_lesson_mission(uuid, uuid, uuid)";
const QUIZ = "public.submit_quiz_attempt(uuid, uuid, uuid, jsonb)";
const SCENARIO = "public.submit_scenario_responses(uuid, uuid, uuid, jsonb)";
const HELPERS = ["public.training_activity_xp(text)", "public.training_lock_mission_context(uuid, uuid, text)", "public.training_recompute_participant(uuid, uuid)"];
const PUBLIC_FUNCTIONS = [LESSON, QUIZ, SCENARIO];
const INDEX = "idx_audit_logs_training_submission_request_id";
/** Pins of earlier migrations that 046 must leave untouched. */
const EARLIER_PINS = [
  ["public.publish_campaign(uuid, uuid, uuid)", "505b547a87e66a34626d792db18ea50c"],
  ["public.guard_campaign_participant_insert()", "ac71d19f02bd9713738bef06b3485615"],
  ["public.create_campaign_participant_missions(uuid, uuid)", "1748db276fefb28891de19286be2a900"],
  ["public.archive_campaign(uuid, uuid, uuid)", "c74dbe97aaa490dfe4756ea767af887c"],
  ["public.guard_campaign_lifecycle()", "7b49166d6091fba9c218c89731f1f433"],
  ["public.campaign_publication_issues(uuid)", "90a01e52aaa055cb6b07828805491d09"],
];

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN = "a0000000-0000-4000-8000-00000000000a";
const EMPLOYEE = "a0000000-0000-4000-8000-00000000000c";
const EMPLOYEE2 = "a0000000-0000-4000-8000-00000000000d";
const EMPLOYEE3 = "a0000000-0000-4000-8000-00000000000f";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000e";
const EMPLOYEE_B = "a0000000-0000-4000-8000-000000000012";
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
const migration046 = () => readFileSync(new URL(MIGRATION_046, MIGRATIONS_DIR), "utf8");
const rollback046 = () => readFileSync(new URL(ROLLBACK_046, ROLLBACKS_DIR), "utf8");

async function createDatabase(through = "046") {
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
const one = async (db, sql, params = []) => (await db.query(sql, params)).rows[0];
const prosrc = async (db, signature) => (await db.query(`SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure($1)`, [signature])).rows[0]?.prosrc;
const md5Of = async (db, signature) => (await db.query(`SELECT md5(replace(prosrc, chr(13), '')) AS m FROM pg_proc WHERE oid = to_regprocedure($1)`, [signature])).rows[0]?.m;
const properties = async (db, signature) => (await db.query(`
  SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS secdef, p.proconfig::text AS config,
         (SELECT string_agg(CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type, ',' ORDER BY 1)
            FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee <> p.proowner) AS grants
  FROM pg_proc p WHERE p.oid = to_regprocedure($1)`, [signature])).rows[0];

/**
 * A published campaign: two lesson modules, two quiz questions (Q1 correct index 0, Q2 correct index 2),
 * two scenarios (S1 correct index 0, S2 correct index 1), a flashcard; participants assigned after publishing.
 */
async function campaign(db, { participants = [EMPLOYEE], company = COMPANY, admin = ADMIN, minimumQuizScore } = {}) {
  const id = randomUUID();
  await db.query(`INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline${minimumQuizScore === undefined ? "" : ", minimum_quiz_score"})
    VALUES ($1, $2, 'Campaign', '2027-01-31T00:00:00Z', '2027-01-29T00:00:00Z'${minimumQuizScore === undefined ? "" : ", $3"})`,
  minimumQuizScore === undefined ? [id, company] : [id, company, minimumQuizScore]);
  for (let i = 1; i <= 2; i += 1) await db.query(`INSERT INTO public.learning_modules (campaign_id, title, content, order_index) VALUES ($1, $2, 'Lesson text', $3)`, [id, `Module ${i}`, i]);
  const q1 = randomUUID(); const q2 = randomUUID(); const s1 = randomUUID(); const s2 = randomUUID();
  await db.query(`INSERT INTO public.quiz_questions (id, campaign_id, question, options, correct_answer, explanation) VALUES
    ($1, $3, 'Q1?', '["Yes","No"]', 'Yes', '${SECRET_EXPLANATION}-q1'),
    ($2, $3, 'Q2?', '["Red","Green","Blue"]', 'Blue', '${SECRET_EXPLANATION}-q2')`, [q1, q2, id]);
  await db.query(`INSERT INTO public.scenarios (id, campaign_id, title, situation, options, correct_response, explanation) VALUES
    ($1, $3, 'S1', 'x', '["Act","Wait"]', 'Act', 'Because acting'),
    ($2, $3, 'S2', 'y', '["Run","Report"]', 'Report', 'Because reporting')`, [s1, s2, id]);
  await db.query(`INSERT INTO public.flashcards (campaign_id, front, back) VALUES ($1, 'F', 'B')`, [id]);
  await as(db, `SELECT public.publish_campaign($1, $2, $3)`, [admin, company, id]);
  if (participants.length) {
    await asUser(db, admin, `INSERT INTO public.campaign_participants (campaign_id, employee_id) SELECT $1, unnest($2::uuid[])`, [id, participants]);
  }
  return { id, q1, q2, s1, s2 };
}

async function missions(db, campaignId, employee = EMPLOYEE) {
  const rows = (await db.query(`SELECT id, type FROM public.daily_missions WHERE campaign_id = $1 AND employee_id = $2 ORDER BY order_index, id`, [campaignId, employee])).rows;
  return { lessons: rows.filter((r) => r.type === "lesson").map((r) => r.id), quiz: rows.find((r) => r.type === "quiz")?.id, scenario: rows.find((r) => r.type === "scenario")?.id };
}

const lesson = async (db, employee, mission, request = randomUUID()) =>
  (await as(db, `SELECT public.complete_lesson_mission($1, $2, $3) AS r`, [employee, mission, request])).rows[0].r;
const quiz = async (db, employee, mission, answers, request = randomUUID()) =>
  (await as(db, `SELECT public.submit_quiz_attempt($1, $2, $3, $4::jsonb) AS r`, [employee, mission, request, JSON.stringify(answers)])).rows[0].r;
const scenario = async (db, employee, mission, responses, request = randomUUID()) =>
  (await as(db, `SELECT public.submit_scenario_responses($1, $2, $3, $4::jsonb) AS r`, [employee, mission, request, JSON.stringify(responses)])).rows[0].r;

const quizAnswers = (c, { q1 = true, q2 = true } = {}) => [
  { questionId: c.q1, selectedOptionIndex: q1 ? 0 : 1 },
  { questionId: c.q2, selectedOptionIndex: q2 ? 2 : 0 },
];
const scenarioResponses = (c, { s1 = true, s2 = true } = {}) => [
  { scenarioId: c.s1, selectedOptionIndex: s1 ? 0 : 1 },
  { scenarioId: c.s2, selectedOptionIndex: s2 ? 1 : 0 },
];

const xp = async (db, employee = EMPLOYEE) => (await db.query(`SELECT total_xp, current_level FROM public.employee_xp WHERE employee_id = $1`, [employee])).rows[0] ?? null;
const mission = (db, id) => one(db, `SELECT status, xp_reward, completed_at FROM public.daily_missions WHERE id = $1`, [id]);
const participant = (db, campaignId, employee = EMPLOYEE) => one(db, `SELECT status, completion_percentage::text AS pct, completed_at FROM public.campaign_participants WHERE campaign_id = $1 AND employee_id = $2`, [campaignId, employee]);
const audits = (db, mission) => count(db, `SELECT count(*) FROM public.audit_logs WHERE entity_type = 'training_submission' AND entity_id = $1`, [mission]);

/** Every key name in a JSON value, recursively. */
const keysOf = (value) => (value && typeof value === "object") ? Object.entries(value).flatMap(([k, v]) => [Array.isArray(value) ? [] : [k], keysOf(v)].flat()) : [];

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
    for (const table of ["campaigns", "learning_modules", "quiz_questions", "scenarios", "campaign_participants", "daily_missions", "mission_progress",
      "quiz_answers", "scenario_answers", "employee_xp", "audit_logs", "profiles", "certificates"]) {
      queries[`data_${table}`] = `SELECT to_jsonb(t)::text AS x FROM public.${table} t`;
    }
  }
  const out = {};
  for (const [key, sql] of Object.entries(queries)) out[key] = (await db.query(sql)).rows.map((row) => row.x).sort();
  return out;
}

// -------------------------------------------------------------------------------------------------

describe("migration 046: files, preconditions and catalog", () => {
  it("follows migration 045, with a rollback", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.equal(prefixes.indexOf("046"), prefixes.indexOf("045") + 1);
    assert.ok(MIGRATIONS.includes(MIGRATION_046));
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_046));
  });

  it("refuses without migration 045, changing nothing", async () => {
    const db = await createDatabase("044");
    await assert.rejects(db.exec(migration046()), /migration_046_refused: migrations 043-045 are missing/);
    assert.equal(await md5Of(db, LESSON), undefined);
    assert.equal(await count(db, `SELECT count(*) FROM pg_class WHERE relname = '${INDEX}'`), 0);
  });

  it("refuses duplicate training_submission request IDs, a missing unique key or a client write grant; cannot be applied twice", async () => {
    const dup = await createDatabase("045");
    const rid = randomUUID();
    await dup.query(`INSERT INTO public.audit_logs (company_id, action, entity_type, entity_id, metadata) VALUES ($1, 'x', 'training_submission', $2, $3), ($1, 'x', 'training_submission', $2, $3)`,
      [COMPANY, randomUUID(), JSON.stringify({ requestId: rid })]);
    await assert.rejects(dup.exec(migration046()), /duplicate training_submission requestId values/);

    const key = await createDatabase("045");
    await key.exec(`ALTER TABLE public.employee_xp DROP CONSTRAINT employee_xp_employee_id_key`);
    await assert.rejects(key.exec(migration046()), /a unique key of the training evidence tables is missing or changed/);

    const grant = await createDatabase("045");
    await grant.exec(`GRANT UPDATE ON public.employee_xp TO authenticated`);
    await assert.rejects(grant.exec(migration046()), /the migration 024 evidence write boundary is not installed/);

    const twice = await createDatabase();
    await assert.rejects(twice.exec(migration046()), /migration_046_refused/);
  });

  it("adds only the six functions, their comments and the index; changes no existing object or row", async () => {
    const db = await createDatabase("045");
    const c = await campaign(db, { participants: [EMPLOYEE, EMPLOYEE2] });
    await db.query(`INSERT INTO public.employee_xp (employee_id, total_xp, current_level) VALUES ($1, 50, 3)`, [EMPLOYEE]);
    const before = await snapshot(db, { data: true });
    await db.exec(migration046());
    const after = await snapshot(db, { data: true });
    for (const key of Object.keys(before)) {
      const removed = before[key].filter((row) => !after[key].includes(row));
      const added = after[key].filter((row) => !before[key].includes(row));
      assert.deepEqual(removed, [], `${key}: nothing removed or changed`);
      if (key === "functions") {
        assert.deepEqual(added.map((row) => row.split("|")[0]).sort(), [
          "complete_lesson_mission(uuid,uuid,uuid)", "submit_quiz_attempt(uuid,uuid,uuid,jsonb)", "submit_scenario_responses(uuid,uuid,uuid,jsonb)",
          "training_activity_xp(text)", "training_lock_mission_context(uuid,uuid,text)", "training_recompute_participant(uuid,uuid)",
        ]);
      } else if (key === "comments") {
        assert.equal(added.length, 3);
      } else if (key === "relations") {
        assert.deepEqual(added.map((row) => row.split("|")[0]), [INDEX]);
      } else {
        assert.deepEqual(added, [], key);
      }
    }
    const def = (await one(db, `SELECT pg_get_indexdef(to_regclass('public.${INDEX}')) AS d`)).d;
    assert.match(def, /CREATE UNIQUE INDEX .* ON public\.audit_logs USING btree \(\(\(metadata ->> 'requestId'::text\)\)\) WHERE \(\(entity_type = 'training_submission'::text\) AND \(\(metadata ->> 'requestId'::text\) IS NOT NULL\)\)/);
    for (const [sig, hash] of EARLIER_PINS) assert.equal(await md5Of(db, sig), hash, sig);
    assert.ok(c.id);
  });
});

describe("migration 046: security", () => {
  it("every function is owned by postgres, SECURITY DEFINER with an empty search_path; exact ACLs", async () => {
    const db = await createDatabase();
    for (const sig of PUBLIC_FUNCTIONS) {
      assert.deepEqual(await properties(db, sig), { owner: "postgres", secdef: true, config: '{"search_path=\\"\\""}', grants: "service_role:EXECUTE" }, sig);
    }
    for (const sig of HELPERS) {
      assert.deepEqual(await properties(db, sig), { owner: "postgres", secdef: true, config: '{"search_path=\\"\\""}', grants: null }, sig);
    }
  });

  it("anon and authenticated cannot execute anything; service_role cannot execute the helpers", async () => {
    const db = await createDatabase();
    const calls = [
      [`SELECT public.complete_lesson_mission($1, $2, $3)`, [EMPLOYEE, randomUUID(), randomUUID()], "complete_lesson_mission"],
      [`SELECT public.submit_quiz_attempt($1, $2, $3, '[]')`, [EMPLOYEE, randomUUID(), randomUUID()], "submit_quiz_attempt"],
      [`SELECT public.submit_scenario_responses($1, $2, $3, '[]')`, [EMPLOYEE, randomUUID(), randomUUID()], "submit_scenario_responses"],
    ];
    const helperCalls = [
      [`SELECT public.training_activity_xp('lesson')`, [], "training_activity_xp"],
      [`SELECT * FROM public.training_lock_mission_context($1, $2, 'lesson')`, [EMPLOYEE, randomUUID()], "training_lock_mission_context"],
      [`SELECT public.training_recompute_participant($1, $2)`, [randomUUID(), EMPLOYEE], "training_recompute_participant"],
    ];
    for (const role of ["anon", "authenticated"]) {
      for (const [sql, params, name] of [...calls, ...helperCalls]) {
        await assert.rejects(asUser(db, EMPLOYEE, sql, params, role), new RegExp(`permission denied for function ${name}`), `${role} ${name}`);
      }
    }
    for (const [sql, params, name] of helperCalls) {
      await assert.rejects(as(db, sql, params), new RegExp(`permission denied for function ${name}`), `service_role ${name}`);
    }
    await assert.rejects(as(db, calls[0][0], calls[0][1]), /mission_not_found/, "service_role reaches the function");
  });

  it("the XP helper returns only the approved fixed values", async () => {
    const db = await createDatabase();
    assert.deepEqual((await db.query(`SELECT public.training_activity_xp('lesson') AS l, public.training_activity_xp('quiz') AS q, public.training_activity_xp('scenario') AS s`)).rows[0], { l: 10, q: 30, s: 20 });
    await assert.rejects(db.query(`SELECT public.training_activity_xp('flashcard')`), /unsupported_activity_type/);
    for (const sig of PUBLIC_FUNCTIONS) {
      assert.doesNotMatch(await prosrc(db, sig), /xp_reward\s*=\s*(p_|\(?\s*(e\.v|q\.|s\.)\S*xp)/, `${sig}: XP is never taken from input or content`);
    }
  });

  it("the lock context takes the approved order: campaign FOR SHARE, profile FOR SHARE, participant and mission FOR NO KEY UPDATE", async () => {
    const db = await createDatabase();
    const source = await prosrc(db, HELPERS[1]);
    const at = (text) => { const i = source.indexOf(text); assert.ok(i >= 0, text); return i; };
    const order = [
      at("from public.daily_missions m where m.id = p_mission_id;"),
      at("from public.campaigns c where c.id = o_campaign_id\n  for share;"),
      at("from public.profiles p where p.id = p_employee_id\n  for share;"),
      at("where cp.campaign_id = o_campaign_id and cp.employee_id = p_employee_id\n  for no key update;"),
      at("from public.daily_missions m where m.id = p_mission_id\n  for no key update;"),
    ];
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    for (const sig of PUBLIC_FUNCTIONS) {
      const body = await prosrc(db, sig);
      const steps = [body.indexOf("training_lock_mission_context("), body.indexOf("from public.audit_logs a"),
        body.indexOf("insert into public.mission_progress"), body.indexOf("update public.daily_missions m set status = 'completed'"),
        body.indexOf("insert into public.employee_xp"), body.indexOf("training_recompute_participant("), body.indexOf("insert into public.audit_logs")];
      assert.ok(steps.every((i) => i > 0), sig);
      assert.deepEqual(steps, [...steps].sort((a, b) => a - b), `${sig}: locks, idempotency, progress, completion, XP, participant, audit`);
    }
  });
});

describe("migration 046: lessons", () => {
  it("completes a lesson once and awards 10 XP once; repeats award nothing", async () => {
    const db = await createDatabase();
    const c = await campaign(db);
    const m = await missions(db, c.id);
    const first = await lesson(db, EMPLOYEE, m.lessons[0]);
    assert.equal(first.xpAwarded, 10); assert.equal(first.missionStatus, "completed"); assert.equal(first.alreadyCompleted, false);
    assert.deepEqual(await xp(db), { total_xp: 10, current_level: 1 });
    const row = await mission(db, m.lessons[0]);
    assert.equal(row.status, "completed"); assert.equal(row.xp_reward, 10); assert.ok(row.completed_at);
    const again = await lesson(db, EMPLOYEE, m.lessons[0]);
    assert.equal(again.alreadyCompleted, true); assert.equal(again.xpAwarded, 0);
    assert.deepEqual(await xp(db), { total_xp: 10, current_level: 1 });
    assert.deepEqual(await mission(db, m.lessons[0]), row, "completion timestamp unchanged");
    assert.equal(await audits(db, m.lessons[0]), 1);
    assert.equal((await one(db, `SELECT status FROM public.mission_progress WHERE mission_id = $1`, [m.lessons[0]])).status, "completed");
  });

  it("refuses missing lesson content (archived or blank module)", async () => {
    const db = await createDatabase();
    const c = await campaign(db);
    const m = await missions(db, c.id);
    await db.exec(`ALTER TABLE public.learning_modules DISABLE TRIGGER guard_ai_materialized_content`);
    await db.query(`UPDATE public.learning_modules SET content = '  ' WHERE id = (SELECT module_id FROM public.daily_missions WHERE id = $1)`, [m.lessons[0]]);
    await db.query(`UPDATE public.learning_modules SET status = 'archived' WHERE id = (SELECT module_id FROM public.daily_missions WHERE id = $1)`, [m.lessons[1]]);
    await db.exec(`ALTER TABLE public.learning_modules ENABLE TRIGGER guard_ai_materialized_content`);
    await assert.rejects(lesson(db, EMPLOYEE, m.lessons[0]), /lesson_content_unavailable/);
    await assert.rejects(lesson(db, EMPLOYEE, m.lessons[1]), /lesson_content_unavailable/);
    assert.equal(await xp(db), null);
    assert.equal((await mission(db, m.lessons[0])).status, "scheduled");
    assert.equal(await audits(db, m.lessons[0]), 0);
  });
});

describe("migration 046: quizzes", () => {
  it("a failed attempt awards nothing, stays retryable and reveals no answers or explanations", async () => {
    const db = await createDatabase();
    const c = await campaign(db);
    const m = await missions(db, c.id);
    const failed = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q2: false }));
    assert.equal(failed.passed, false); assert.equal(failed.score, 50); assert.equal(failed.attempt, 1); assert.equal(failed.xpAwarded, 0);
    assert.equal(failed.missionStatus, "in_progress");
    const keys = keysOf(failed);
    for (const forbidden of ["feedback", "isCorrect", "correctAnswer", "correctOptionIndex", "explanation"]) assert.ok(!keys.includes(forbidden), forbidden);
    assert.doesNotMatch(JSON.stringify(failed), new RegExp(SECRET_EXPLANATION));
    const stored = (await one(db, `SELECT metadata FROM public.audit_logs WHERE entity_type = 'training_submission' AND entity_id = $1`, [m.quiz])).metadata;
    assert.doesNotMatch(JSON.stringify(stored), new RegExp(SECRET_EXPLANATION), "the stored result has no explanations either");
    assert.equal(await xp(db), null);
    assert.equal((await mission(db, m.quiz)).status, "in_progress");
    assert.equal((await mission(db, m.quiz)).xp_reward, 0);
    assert.equal(await count(db, `SELECT count(*) FROM public.quiz_answers WHERE mission_id = $1 AND attempt = 1`, [m.quiz]), 2);
    assert.equal(Number((await one(db, `SELECT score FROM public.mission_progress WHERE mission_id = $1`, [m.quiz])).score), 50);

    const failedAgain = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q1: false, q2: false }));
    assert.equal(failedAgain.attempt, 2); assert.equal(failedAgain.score, 0);

    const passed = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c));
    assert.equal(passed.passed, true); assert.equal(passed.attempt, 3); assert.equal(passed.score, 100); assert.equal(passed.xpAwarded, 30);
    assert.equal(passed.feedback.length, 2);
    assert.deepEqual(passed.feedback.map((f) => [f.questionId, f.isCorrect, f.correctOptionIndex, f.correctAnswer]), [[c.q1, true, 0, "Yes"], [c.q2, true, 2, "Blue"]]);
    assert.match(passed.feedback[0].explanation, new RegExp(SECRET_EXPLANATION));
    assert.deepEqual(await xp(db), { total_xp: 30, current_level: 1 });
    const row = await mission(db, m.quiz);
    assert.equal(row.status, "completed"); assert.equal(row.xp_reward, 30);

    await assert.rejects(quiz(db, EMPLOYEE, m.quiz, quizAnswers(c)), /mission_already_completed/);
    await assert.rejects(quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q1: false })), /mission_already_completed/);
    assert.deepEqual(await xp(db), { total_xp: 30, current_level: 1 });
    assert.equal(await count(db, `SELECT count(*) FROM public.quiz_answers WHERE mission_id = $1`, [m.quiz]), 6);
    assert.deepEqual(await mission(db, m.quiz), row);
  });

  it("passes against the frozen minimum_quiz_score exactly (no rounding)", async () => {
    const db = await createDatabase();
    const fifty = await campaign(db, { minimumQuizScore: 50 });
    const r = await quiz(db, EMPLOYEE, (await missions(db, fifty.id)).quiz, quizAnswers(fifty, { q2: false }));
    assert.equal(r.passed, true); assert.equal(r.minimumScore, 50);
    const high = await campaign(db, { minimumQuizScore: 50.01 });
    assert.equal((await quiz(db, EMPLOYEE, (await missions(db, high.id)).quiz, quizAnswers(high, { q2: false }))).passed, false);
  });

  it("validates the submission server-side and writes nothing for an invalid one", async () => {
    const db = await createDatabase();
    const c = await campaign(db);
    const m = await missions(db, c.id);
    const extra = randomUUID();
    const cases = [
      [{ questionId: c.q1, selectedOptionIndex: 0 }, /invalid_submission/, "not an array"],
      [[], /invalid_submission/, "empty"],
      [[{ questionId: c.q1, selectedOptionIndex: 0 }], /invalid_submission/, "missing question"],
      [[...quizAnswers(c), { questionId: extra, selectedOptionIndex: 0 }], /invalid_submission/, "unexpected question"],
      [[{ questionId: c.q1, selectedOptionIndex: 0 }, { questionId: c.q1, selectedOptionIndex: 1 }], /invalid_submission/, "duplicate"],
      [[{ questionId: c.q1, selectedOptionIndex: 0 }, { questionId: extra, selectedOptionIndex: 0 }], /invalid_submission/, "foreign id"],
      [[{ questionId: c.q1, selectedOptionIndex: 0, isCorrect: true }, quizAnswers(c)[1]], /invalid_submission/, "client correctness"],
      [[{ questionId: c.q1, selectedOptionIndex: 0, score: 100 }, quizAnswers(c)[1]], /invalid_submission/, "client score"],
      [[{ questionId: c.q1, selectedOptionIndex: 2 }, quizAnswers(c)[1]], /invalid_submission/, "option out of range"],
      [[{ questionId: c.q1, selectedOptionIndex: -1 }, quizAnswers(c)[1]], /invalid_submission/, "negative"],
      [[{ questionId: c.q1, selectedOptionIndex: 0.5 }, quizAnswers(c)[1]], /invalid_submission/, "fraction"],
      [[{ questionId: c.q1, selectedOptionIndex: "0" }, quizAnswers(c)[1]], /invalid_submission/, "string index"],
      [[{ questionId: "not-a-uuid", selectedOptionIndex: 0 }, quizAnswers(c)[1]], /invalid_submission/, "bad uuid"],
      [[1, 2], /invalid_submission/, "not objects"],
    ];
    for (const [payload, error, label] of cases) await assert.rejects(quiz(db, EMPLOYEE, m.quiz, payload), error, label);
    await assert.rejects(as(db, `SELECT public.submit_quiz_attempt($1, $2, $3, NULL)`, [EMPLOYEE, m.quiz, randomUUID()]), /invalid_submission/, "null");
    assert.equal(await count(db, `SELECT count(*) FROM public.quiz_answers`), 0);
    assert.equal(await audits(db, m.quiz), 0);
    assert.equal((await mission(db, m.quiz)).status, "scheduled");
  });

  it("covers exactly the active questions: an archived question is not expected", async () => {
    const db = await createDatabase();
    const c = await campaign(db);
    const m = await missions(db, c.id);
    await db.exec(`ALTER TABLE public.quiz_questions DISABLE TRIGGER guard_ai_materialized_content`);
    await db.query(`UPDATE public.quiz_questions SET status = 'archived' WHERE id = $1`, [c.q2]);
    await db.exec(`ALTER TABLE public.quiz_questions ENABLE TRIGGER guard_ai_materialized_content`);
    await assert.rejects(quiz(db, EMPLOYEE, m.quiz, quizAnswers(c)), /invalid_submission/);
    const r = await quiz(db, EMPLOYEE, m.quiz, [quizAnswers(c)[0]]);
    assert.equal(r.passed, true); assert.equal(r.questionCount, 1);
  });
});

describe("migration 046: scenarios", () => {
  it("completes regardless of correctness, awards 20 XP once, records correctness and refuses more submissions", async () => {
    const db = await createDatabase();
    const c = await campaign(db);
    const m = await missions(db, c.id);
    const r = await scenario(db, EMPLOYEE, m.scenario, scenarioResponses(c, { s1: false, s2: false }));
    assert.equal(r.missionStatus, "completed"); assert.equal(r.xpAwarded, 20); assert.equal(r.correctCount, 0);
    assert.deepEqual(r.feedback.map((f) => [f.scenarioId, f.isCorrect, f.correctOptionIndex]), [[c.s1, false, 0], [c.s2, false, 1]]);
    assert.deepEqual((await db.query(`SELECT scenario_id, selected_response, is_correct, score::text FROM public.scenario_answers WHERE mission_id = $1 ORDER BY selected_response`, [m.scenario])).rows,
      [{ scenario_id: c.s2, selected_response: "Run", is_correct: false, score: "0.00" }, { scenario_id: c.s1, selected_response: "Wait", is_correct: false, score: "0.00" }]);
    assert.deepEqual(await xp(db), { total_xp: 20, current_level: 1 });
    assert.equal((await mission(db, m.scenario)).xp_reward, 20);
    await assert.rejects(scenario(db, EMPLOYEE, m.scenario, scenarioResponses(c)), /mission_already_completed/);
    assert.deepEqual(await xp(db), { total_xp: 20, current_level: 1 });
    assert.equal(await count(db, `SELECT count(*) FROM public.scenario_answers WHERE mission_id = $1`, [m.scenario]), 2);
  });

  it("validates the scenario submission", async () => {
    const db = await createDatabase();
    const c = await campaign(db);
    const m = await missions(db, c.id);
    for (const payload of [[scenarioResponses(c)[0]], [scenarioResponses(c)[0], scenarioResponses(c)[0]],
      [{ scenarioId: c.s1, selectedOptionIndex: 5 }, scenarioResponses(c)[1]], [{ questionId: c.s1, selectedOptionIndex: 0 }, scenarioResponses(c)[1]],
      [...scenarioResponses(c), { scenarioId: randomUUID(), selectedOptionIndex: 0 }], "x"]) {
      await assert.rejects(scenario(db, EMPLOYEE, m.scenario, payload), /invalid_submission/, JSON.stringify(payload));
    }
    assert.equal(await count(db, `SELECT count(*) FROM public.scenario_answers`), 0);
    assert.equal(await xp(db), null);
  });
});

describe("migration 046: idempotency", () => {
  it("a repeated request ID returns the original result without new answers, transitions, XP or audit rows", async () => {
    const db = await createDatabase();
    const c = await campaign(db);
    const m = await missions(db, c.id);
    const lr = randomUUID();
    const l1 = await lesson(db, EMPLOYEE, m.lessons[0], lr);
    const l2 = await lesson(db, EMPLOYEE, m.lessons[0], lr);
    assert.equal(l2.replayed, true); assert.deepEqual({ ...l2, replayed: false }, l1);

    const fr = randomUUID();
    const f1 = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q2: false }), fr);
    const f2 = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q2: false }), fr);
    assert.deepEqual({ ...f2, replayed: false }, f1);
    assert.equal(await count(db, `SELECT count(*) FROM public.quiz_answers WHERE mission_id = $1`, [m.quiz]), 2, "no second attempt");

    const pr = randomUUID();
    const p1 = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c), pr);
    const p2 = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c), pr);
    assert.equal(p2.replayed, true); assert.deepEqual({ ...p2, replayed: false }, p1, "replay after the pass returns the pass, not a refusal");

    const sr = randomUUID();
    const s1 = await scenario(db, EMPLOYEE, m.scenario, scenarioResponses(c), sr);
    assert.deepEqual({ ...(await scenario(db, EMPLOYEE, m.scenario, scenarioResponses(c), sr)), replayed: false }, s1);

    assert.deepEqual(await xp(db), { total_xp: 60, current_level: 1 });
    assert.equal(await count(db, `SELECT count(*) FROM public.audit_logs WHERE entity_type = 'training_submission'`), 4);
    assert.equal(await count(db, `SELECT count(*) FROM public.quiz_answers WHERE mission_id = $1`, [m.quiz]), 4);
    assert.equal(await count(db, `SELECT count(*) FROM public.scenario_answers WHERE mission_id = $1`, [m.scenario]), 2);
  });

  it("a request ID reused with another payload, mission, activity or employee is a conflict and writes nothing", async () => {
    const db = await createDatabase();
    const c = await campaign(db, { participants: [EMPLOYEE, EMPLOYEE2] });
    const m = await missions(db, c.id);
    const m2 = await missions(db, c.id, EMPLOYEE2);
    const rid = randomUUID();
    await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q2: false }), rid);
    const before = await snapshot(db, { data: true });
    await assert.rejects(quiz(db, EMPLOYEE, m.quiz, quizAnswers(c), rid), /request_id_conflict/, "other payload");
    await assert.rejects(lesson(db, EMPLOYEE, m.lessons[0], rid), /request_id_conflict/, "other mission and activity");
    await assert.rejects(quiz(db, EMPLOYEE2, m2.quiz, quizAnswers(c, { q2: false }), rid), /request_id_conflict/, "other employee");
    await assert.rejects(scenario(db, EMPLOYEE, m.scenario, scenarioResponses(c), rid), /request_id_conflict/, "other activity");
    assert.deepEqual(await snapshot(db, { data: true }), before);
  });

  it("the unique partial index rejects a second audit row with the same training request ID", async () => {
    const db = await createDatabase();
    const rid = randomUUID();
    const insert = (entityType) => db.query(`INSERT INTO public.audit_logs (company_id, action, entity_type, entity_id, metadata) VALUES ($1, 'x', $2, $3, $4)`,
      [COMPANY, entityType, randomUUID(), JSON.stringify({ requestId: rid })]);
    await insert("training_submission");
    await assert.rejects(insert("training_submission"), /idx_audit_logs_training_submission_request_id/);
    await insert("campaign"); // other entity types are unaffected
  });
});

describe("migration 046: authorisation and campaign state", () => {
  it("refuses other employees' missions, other companies, wrong activity types and unknown missions", async () => {
    const db = await createDatabase();
    const c = await campaign(db, { participants: [EMPLOYEE, EMPLOYEE2] });
    const m = await missions(db, c.id);
    const cb = await campaign(db, { participants: [EMPLOYEE_B], company: COMPANY_B, admin: ADMIN_B });
    const mb = await missions(db, cb.id, EMPLOYEE_B);
    await assert.rejects(lesson(db, EMPLOYEE2, m.lessons[0]), /mission_not_found/, "cross-employee");
    await assert.rejects(quiz(db, EMPLOYEE2, m.quiz, quizAnswers(c)), /mission_not_found/, "cross-employee quiz");
    await assert.rejects(lesson(db, EMPLOYEE, mb.lessons[0]), /mission_not_found/, "cross-company");
    await assert.rejects(scenario(db, EMPLOYEE_B, m.scenario, scenarioResponses(c)), /mission_not_found/, "cross-company scenario");
    await assert.rejects(lesson(db, ADMIN, m.lessons[0]), /mission_not_found/, "admin");
    await assert.rejects(lesson(db, EMPLOYEE, randomUUID()), /mission_not_found/, "unknown");
    await assert.rejects(lesson(db, EMPLOYEE, m.quiz), /wrong_activity_type/);
    await assert.rejects(quiz(db, EMPLOYEE, m.lessons[0], quizAnswers(c)), /wrong_activity_type/);
    await assert.rejects(scenario(db, EMPLOYEE, m.quiz, scenarioResponses(c)), /wrong_activity_type/);
    await assert.rejects(quiz(db, EMPLOYEE, m.scenario, quizAnswers(c)), /wrong_activity_type/);
    await assert.rejects(as(db, `SELECT public.complete_lesson_mission($1, $2, NULL)`, [EMPLOYEE, m.lessons[0]]), /invalid_request/);
    await assert.rejects(as(db, `SELECT public.complete_lesson_mission(NULL, $1, $2)`, [m.lessons[0], randomUUID()]), /invalid_request/);
    assert.equal(await count(db, `SELECT count(*) FROM public.audit_logs WHERE entity_type = 'training_submission'`), 0);
    assert.equal(await count(db, `SELECT count(*) FROM public.employee_xp`), 0);
  });

  it("refuses deactivated employees and archived campaigns, also for replays", async () => {
    const db = await createDatabase();
    const c = await campaign(db, { participants: [EMPLOYEE, EMPLOYEE3] });
    const m = await missions(db, c.id);
    const m3 = await missions(db, c.id, EMPLOYEE3);
    const rid = randomUUID();
    await lesson(db, EMPLOYEE3, m3.lessons[0], rid);
    await deactivate(db, EMPLOYEE3);
    await assert.rejects(lesson(db, EMPLOYEE3, m3.lessons[1]), /employee_deactivated/);
    await assert.rejects(lesson(db, EMPLOYEE3, m3.lessons[0], rid), /employee_deactivated/, "replay");
    await assert.rejects(quiz(db, EMPLOYEE3, m3.quiz, quizAnswers(c)), /employee_deactivated/);
    await as(db, `SELECT public.archive_campaign($1, $2, $3)`, [ADMIN, COMPANY, c.id]);
    await assert.rejects(lesson(db, EMPLOYEE, m.lessons[0]), /campaign_archived/);
    await assert.rejects(quiz(db, EMPLOYEE, m.quiz, quizAnswers(c)), /campaign_archived/);
    await assert.rejects(scenario(db, EMPLOYEE, m.scenario, scenarioResponses(c)), /campaign_archived/);
    assert.equal(await xp(db), null);
    assert.deepEqual(await xp(db, EMPLOYEE3), { total_xp: 10, current_level: 1 });
  });
});

describe("migration 046: participant completion and XP integrity", () => {
  it("assigned -> active on the first submission, completed only when every mission is, completed_at set once", async () => {
    const db = await createDatabase();
    const c = await campaign(db);
    const m = await missions(db, c.id);
    assert.deepEqual(await participant(db, c.id), { status: "assigned", pct: "0", completed_at: null });
    await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c, { q1: false, q2: false }));
    assert.deepEqual(await participant(db, c.id), { status: "active", pct: "0.00", completed_at: null }, "a failed attempt starts the campaign");
    await lesson(db, EMPLOYEE, m.lessons[0]);
    assert.equal((await participant(db, c.id)).pct, "25.00");
    await lesson(db, EMPLOYEE, m.lessons[1]);
    await scenario(db, EMPLOYEE, m.scenario, scenarioResponses(c));
    assert.equal((await participant(db, c.id)).status, "active");
    const last = await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c));
    assert.equal(last.participantStatus, "completed"); assert.equal(Number(last.completionPercentage), 100);
    const done = await participant(db, c.id);
    assert.equal(done.status, "completed"); assert.equal(done.pct, "100.00"); assert.ok(done.completed_at);
    await lesson(db, EMPLOYEE, m.lessons[0]);
    await assert.rejects(quiz(db, EMPLOYEE, m.quiz, quizAnswers(c)), /mission_already_completed/);
    assert.deepEqual(await participant(db, c.id), done, "completed_at stable");
    // Invariant for a fresh employee: total_xp = sum of xp_reward of completed missions.
    assert.equal((await xp(db)).total_xp, 70);
    assert.equal(await count(db, `SELECT sum(xp_reward) FROM public.daily_missions WHERE employee_id = $1 AND status = 'completed'`, [EMPLOYEE]), 70);
    assert.equal(await count(db, `SELECT count(*) FROM public.certificates`), 0, "no certificate is issued");
  });

  it("is atomic: a failure at the audit or XP step leaves answers, progress, mission, XP and participant unchanged", async () => {
    for (const seam of [
      `CREATE FUNCTION public.t5_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 't5_seam'; END $$;
       CREATE TRIGGER t5_fail BEFORE INSERT ON public.audit_logs FOR EACH ROW WHEN (NEW.entity_type = 'training_submission') EXECUTE FUNCTION public.t5_fail();`,
      `CREATE FUNCTION public.t5_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 't5_seam'; END $$;
       CREATE TRIGGER t5_fail BEFORE INSERT OR UPDATE ON public.employee_xp FOR EACH ROW EXECUTE FUNCTION public.t5_fail();`,
    ]) {
      const db = await createDatabase();
      const c = await campaign(db);
      const m = await missions(db, c.id);
      await db.query(`INSERT INTO public.employee_xp (employee_id, total_xp) VALUES ($1, 5)`, [EMPLOYEE]);
      await db.exec(seam);
      const before = await snapshot(db, { data: true });
      await assert.rejects(lesson(db, EMPLOYEE, m.lessons[0]), /t5_seam/);
      await assert.rejects(quiz(db, EMPLOYEE, m.quiz, quizAnswers(c)), /t5_seam/);
      await assert.rejects(scenario(db, EMPLOYEE, m.scenario, scenarioResponses(c)), /t5_seam/);
      assert.deepEqual(await snapshot(db, { data: true }), before);
      await db.exec(`DROP TRIGGER t5_fail ON ${seam.includes("employee_xp FOR") ? "public.employee_xp" : "public.audit_logs"}; DROP FUNCTION public.t5_fail();`);
      assert.equal((await lesson(db, EMPLOYEE, m.lessons[0])).xpAwarded, 10, "works once the seam is removed");
      assert.deepEqual(await xp(db), { total_xp: 15, current_level: 1 });
    }
  });

  it("adds to existing XP without touching current_level, other employees, other campaigns or historical missions", async () => {
    const db = await createDatabase();
    const c = await campaign(db, { participants: [EMPLOYEE, EMPLOYEE2] });
    const other = await campaign(db, { participants: [EMPLOYEE] });
    const m = await missions(db, c.id);
    await db.query(`INSERT INTO public.employee_xp (employee_id, total_xp, current_level) VALUES ($1, 50, 3), ($2, 70, 2)`, [EMPLOYEE, EMPLOYEE2]);
    // A historical completed mission with a legacy xp_reward stays exactly as it was.
    await db.query(`UPDATE public.daily_missions SET status = 'completed', completed_at = '2026-01-01T00:00:00Z', xp_reward = 99 WHERE campaign_id = $1 AND employee_id = $2 AND type = 'scenario'`, [other.id, EMPLOYEE]);
    const untouched = async () => [
      (await db.query(`SELECT to_jsonb(m)::text AS x FROM public.daily_missions m WHERE campaign_id = $1 OR employee_id = $2 ORDER BY id`, [other.id, EMPLOYEE2])).rows,
      (await db.query(`SELECT to_jsonb(p)::text AS x FROM public.campaign_participants p WHERE campaign_id = $1 OR employee_id = $2 ORDER BY id`, [other.id, EMPLOYEE2])).rows,
      await xp(db, EMPLOYEE2),
    ];
    const before = await untouched();
    await lesson(db, EMPLOYEE, m.lessons[0]);
    await quiz(db, EMPLOYEE, m.quiz, quizAnswers(c));
    assert.deepEqual(await xp(db), { total_xp: 90, current_level: 3 }, "50 + 10 + 30; level unchanged");
    assert.deepEqual(await untouched(), before);
  });
});

describe("migration 046: rollback", () => {
  it("drops exactly the 046 objects, keeps the evidence rows, and 046 applies again", async () => {
    const db = await createDatabase("045");
    const c = await campaign(db);
    const pre = await snapshot(db);
    await db.exec(migration046());
    const m = await missions(db, c.id);
    await lesson(db, EMPLOYEE, m.lessons[0]);
    const evidence = await snapshot(db, { data: true });
    await db.exec(rollback046());
    const after = await snapshot(db, { data: true });
    for (const key of Object.keys(pre)) assert.deepEqual(after[key], pre[key], `${key}: catalog as before 046`);
    for (const key of Object.keys(evidence).filter((k) => k.startsWith("data_"))) assert.deepEqual(after[key], evidence[key], `${key}: rows kept`);
    await db.exec(migration046());
    assert.equal((await lesson(db, EMPLOYEE, m.lessons[1])).xpAwarded, 10);
  });

  it("refuses when 046 is not installed", async () => {
    const db = await createDatabase("045");
    await assert.rejects(db.exec(rollback046()), /rollback_046_refused: migration 046 is not installed/);
  });
});
