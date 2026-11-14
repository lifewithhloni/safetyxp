// Tests for migration 024 (training-evidence write lockdown, security finding S1) and its rollback.
// Applies the real migration files 001-024 and the real 024/023 rollbacks to an in-process Postgres
// (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never connects
// to a Supabase project or any other database, and writes nothing to disk.
// Run: npm run test:migrations
//
// What PGlite cannot prove: Supabase's real default grants (this stub grants ALL, as Supabase does);
// MAINTAIN handling (PGlite is PostgreSQL 16; MAINTAIN exists from 17); and what PostgREST and
// supabase-js actually send. Assignment is exercised here as the SQL PostgREST generates for
// upsert(..., { ignoreDuplicates: true }): INSERT (campaign_id, employee_id) ... ON CONFLICT DO NOTHING
// RETURNING. auth.uid()/auth.role() read the request.jwt.claim.* settings the way PostgREST sets them.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const rollbackNamed = (prefix) => readdirSync(ROLLBACKS_DIR).find((name) => name.startsWith(`${prefix}_`));

const EVIDENCE_TABLES = [
  "campaign_participants",
  "certificates",
  "daily_missions",
  "employee_xp",
  "mission_progress",
  "quiz_answers",
  "scenario_answers",
];
const CLIENT_WRITE_PRIVILEGES = ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
const PERMISSION_DENIED = /permission denied/;
const RLS_VIOLATION = /row-level security/;

const COMPANY_A = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN_A = "a0000000-0000-4000-8000-00000000000a";
const ADMIN_A2 = "a0000000-0000-4000-8000-0000000000a2";
const SUPER_A = "a0000000-0000-4000-8000-0000000000f1";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000b";
const EMPLOYEE_A = "a0000000-0000-4000-8000-0000000000e1";
const EMPLOYEE_A2 = "a0000000-0000-4000-8000-0000000000e2";
const EMPLOYEE_B = "a0000000-0000-4000-8000-0000000000e3";
const CAMPAIGN_A = "f0000000-0000-4000-8000-00000000000a";
const CAMPAIGN_B = "f0000000-0000-4000-8000-00000000000b";
const MISSION_A = "f1000000-0000-4000-8000-00000000000a";
const MISSION_A2 = "f1000000-0000-4000-8000-0000000000a2";
const MISSION_B = "f1000000-0000-4000-8000-00000000000b";
const QUESTION_A = "f2000000-0000-4000-8000-00000000000a";
const QUESTION_B = "f2000000-0000-4000-8000-00000000000b";
const SCENARIO_A = "f3000000-0000-4000-8000-00000000000a";
const SCENARIO_B = "f3000000-0000-4000-8000-00000000000b";
const CERTIFICATE_A = "f4000000-0000-4000-8000-00000000000a";

const SUPABASE_STUB = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN BYPASSRLS;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  -- Supabase's default grants: API roles get every privilege on new objects; RLS does the gating.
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
  CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid);
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  GRANT ALL ON storage.objects TO anon, authenticated, service_role;
`;

function migrationSql(name) {
  const sql = readFileSync(new URL(name, MIGRATIONS_DIR), "utf8");
  return name.startsWith("001_")
    ? sql.replace(/create extension if not exists pgcrypto;/i, "-- pgcrypto is not available in PGlite; 001 only uses core gen_random_uuid()")
    : sql;
}

/** Applies migrations 001..through (inclusive) and seeds the same rows every time. */
async function createDatabase(through = "024") {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) {
    await db.exec(migrationSql(name));
  }
  await seed(db);
  return db;
}

async function applyMigration(db, prefix) {
  await db.exec(migrationSql(MIGRATIONS.find((name) => name.startsWith(`${prefix}_`))));
}

async function runRollback(db, prefix) {
  try {
    await db.exec(readFileSync(new URL(rollbackNamed(prefix), ROLLBACKS_DIR), "utf8"));
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
}

/** Runs a query as an API role, the way PostgREST does, then restores the superuser session. */
async function runAs(db, role, userId, sql, params = []) {
  await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', $2, false)`, [userId ?? "", role]);
  await db.exec(`SET ROLE ${role}`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("RESET ROLE");
    await db.query(`SELECT set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claim.role', '', false)`);
  }
}

const asService = (db, sql, params) => runAs(db, "service_role", null, sql, params);
const asUser = (db, userId, sql, params) => runAs(db, "authenticated", userId, sql, params);

async function seed(db) {
  await db.exec(`
    INSERT INTO public.companies (id, name) VALUES ('${COMPANY_A}', 'A'), ('${COMPANY_B}', 'B');
    INSERT INTO auth.users (id) VALUES ('${ADMIN_A}'), ('${ADMIN_A2}'), ('${SUPER_A}'), ('${ADMIN_B}'),
      ('${EMPLOYEE_A}'), ('${EMPLOYEE_A2}'), ('${EMPLOYEE_B}');
  `);
  // Profile inserts go through the service role, which the 023 identity rules expect.
  await asService(db, `
    INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES
      ('${ADMIN_A}', '${COMPANY_A}', 'a@a.test', 'A', 'Admin', 'admin'),
      ('${ADMIN_A2}', '${COMPANY_A}', 'a2@a.test', 'A2', 'Admin', 'admin'),
      ('${SUPER_A}', '${COMPANY_A}', 's@a.test', 'S', 'Super', 'super_admin'),
      ('${ADMIN_B}', '${COMPANY_B}', 'b@b.test', 'B', 'Admin', 'admin'),
      ('${EMPLOYEE_A}', '${COMPANY_A}', 'e@a.test', 'E', 'Employee', 'employee'),
      ('${EMPLOYEE_A2}', '${COMPANY_A}', 'e2@a.test', 'E2', 'Employee', 'employee'),
      ('${EMPLOYEE_B}', '${COMPANY_B}', 'e3@b.test', 'E3', 'Employee', 'employee')`);
  await db.exec(`
    INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline) VALUES
      ('${CAMPAIGN_A}', '${COMPANY_A}', 'A', now() + interval '30 days', now() + interval '28 days'),
      ('${CAMPAIGN_B}', '${COMPANY_B}', 'B', now() + interval '30 days', now() + interval '28 days');
    INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES
      ('${CAMPAIGN_A}', '${EMPLOYEE_A}'), ('${CAMPAIGN_B}', '${EMPLOYEE_B}');
    INSERT INTO public.daily_missions (id, campaign_id, employee_id, scheduled_date, type, title) VALUES
      ('${MISSION_A}', '${CAMPAIGN_A}', '${EMPLOYEE_A}', current_date, 'quiz', 'A'),
      ('${MISSION_A2}', '${CAMPAIGN_A}', '${EMPLOYEE_A2}', current_date, 'quiz', 'A2'),
      ('${MISSION_B}', '${CAMPAIGN_B}', '${EMPLOYEE_B}', current_date, 'quiz', 'B');
    INSERT INTO public.mission_progress (mission_id, employee_id) VALUES
      ('${MISSION_A}', '${EMPLOYEE_A}'), ('${MISSION_A2}', '${EMPLOYEE_A2}'), ('${MISSION_B}', '${EMPLOYEE_B}');
    INSERT INTO public.employee_xp (employee_id, total_xp) VALUES
      ('${EMPLOYEE_A}', 10), ('${EMPLOYEE_A2}', 20), ('${EMPLOYEE_B}', 30);
    INSERT INTO public.quiz_questions (id, campaign_id, question, options, correct_answer) VALUES
      ('${QUESTION_A}', '${CAMPAIGN_A}', 'q', '[]', 'a'), ('${QUESTION_B}', '${CAMPAIGN_B}', 'q', '[]', 'a');
    INSERT INTO public.scenarios (id, campaign_id, title, situation, options, correct_response) VALUES
      ('${SCENARIO_A}', '${CAMPAIGN_A}', 's', 's', '[]', 'a'), ('${SCENARIO_B}', '${CAMPAIGN_B}', 's', 's', '[]', 'a');
    INSERT INTO public.quiz_answers (company_id, employee_id, campaign_id, quiz_question_id, selected_answer) VALUES
      ('${COMPANY_A}', '${EMPLOYEE_A}', '${CAMPAIGN_A}', '${QUESTION_A}', 'x'),
      ('${COMPANY_A}', '${EMPLOYEE_A2}', '${CAMPAIGN_A}', '${QUESTION_A}', 'x'),
      ('${COMPANY_B}', '${EMPLOYEE_B}', '${CAMPAIGN_B}', '${QUESTION_B}', 'x');
    INSERT INTO public.scenario_answers (company_id, employee_id, campaign_id, scenario_id, selected_response) VALUES
      ('${COMPANY_A}', '${EMPLOYEE_A}', '${CAMPAIGN_A}', '${SCENARIO_A}', 'x'),
      ('${COMPANY_A}', '${EMPLOYEE_A2}', '${CAMPAIGN_A}', '${SCENARIO_A}', 'x'),
      ('${COMPANY_B}', '${EMPLOYEE_B}', '${CAMPAIGN_B}', '${SCENARIO_B}', 'x');
    INSERT INTO public.certificates (id, company_id, employee_id, campaign_id, certificate_number, verification_code, status) VALUES
      ('${CERTIFICATE_A}', '${COMPANY_A}', '${EMPLOYEE_A}', '${CAMPAIGN_A}', 'CERT-A', 'VC-A', 'issued'),
      (gen_random_uuid(), '${COMPANY_A}', '${EMPLOYEE_A2}', '${CAMPAIGN_A}', 'CERT-A2', 'VC-A2', 'issued'),
      (gen_random_uuid(), '${COMPANY_B}', '${EMPLOYEE_B}', '${CAMPAIGN_B}', 'CERT-B', 'VC-B', 'issued');
  `);
}

/** Grants and policies on the evidence tables, as the catalog reports them. */
async function catalogState(db) {
  const tables = EVIDENCE_TABLES.map((table) => `'${table}'`).join(", ");
  const grants = await db.query(`
    SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
    WHERE table_schema = 'public' AND table_name IN (${tables}) AND grantee IN ('anon', 'authenticated', 'service_role')
    ORDER BY 1, 2, 3`);
  const columnGrants = await db.query(`
    SELECT table_name, column_name, grantee, privilege_type FROM information_schema.column_privileges
    WHERE table_schema = 'public' AND table_name IN (${tables}) AND grantee IN ('anon', 'authenticated', 'service_role')
    ORDER BY 1, 2, 3, 4`);
  const policies = await db.query(`
    SELECT tablename, policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies
    WHERE schemaname = 'public' AND tablename IN (${tables})
    ORDER BY 1, 2`);
  return { grants: grants.rows, columnGrants: columnGrants.rows, policies: policies.rows };
}

const VIEWERS = [
  ["anon", null],
  ["employee A", EMPLOYEE_A],
  ["employee A2", EMPLOYEE_A2],
  ["admin A", ADMIN_A],
  ["super admin A", SUPER_A],
  ["admin B", ADMIN_B],
  ["employee B", EMPLOYEE_B],
];

/** Which seeded rows each viewer can read, per table, keyed by stable business columns. */
async function visibility(db) {
  const keys = {
    campaign_participants: "campaign_id || '/' || employee_id",
    certificates: "certificate_number",
    daily_missions: "id::text",
    employee_xp: "employee_id::text",
    mission_progress: "mission_id || '/' || employee_id",
    quiz_answers: "employee_id || '/' || quiz_question_id",
    scenario_answers: "employee_id || '/' || scenario_id",
  };
  const result = {};
  for (const [label, userId] of VIEWERS) {
    for (const table of EVIDENCE_TABLES) {
      const rows = await runAs(db, userId ? "authenticated" : "anon", userId, `SELECT ${keys[table]} AS k FROM public.${table} ORDER BY 1`);
      result[`${label} -> ${table}`] = rows.rows.map((row) => row.k);
    }
  }
  return result;
}

/** Direct writes on company A evidence that a client must not be able to make. */
const FORGED_WRITES = [
  ["certificates INSERT", `INSERT INTO public.certificates (company_id, employee_id, campaign_id, certificate_number, verification_code, status, issued_at) VALUES ('${COMPANY_A}', '${EMPLOYEE_A2}', '${CAMPAIGN_A}', 'FORGED-1', 'FORGED-VC-1', 'issued', now())`],
  ["certificates UPDATE", `UPDATE public.certificates SET status = 'issued', expires_at = now() + interval '10 years' WHERE id = '${CERTIFICATE_A}'`],
  ["certificates DELETE", `DELETE FROM public.certificates WHERE id = '${CERTIFICATE_A}'`],
  ["employee_xp INSERT", `INSERT INTO public.employee_xp (employee_id, total_xp) VALUES ('${ADMIN_A2}', 99999)`],
  ["employee_xp UPDATE", `UPDATE public.employee_xp SET total_xp = 99999 WHERE employee_id = '${EMPLOYEE_A}'`],
  ["employee_xp DELETE", `DELETE FROM public.employee_xp WHERE employee_id = '${EMPLOYEE_A}'`],
  ["mission_progress INSERT", `INSERT INTO public.mission_progress (mission_id, employee_id, status, score) VALUES ('${MISSION_A2}', '${EMPLOYEE_A}', 'completed', 100)`],
  ["mission_progress UPDATE", `UPDATE public.mission_progress SET status = 'completed', score = 100, completed_at = now() WHERE mission_id = '${MISSION_A}'`],
  ["mission_progress DELETE", `DELETE FROM public.mission_progress WHERE mission_id = '${MISSION_A}'`],
  ["daily_missions INSERT", `INSERT INTO public.daily_missions (campaign_id, employee_id, scheduled_date, type, title, status) VALUES ('${CAMPAIGN_A}', '${EMPLOYEE_A}', current_date + 1, 'quiz', 'forged', 'completed')`],
  ["daily_missions UPDATE", `UPDATE public.daily_missions SET status = 'completed', completed_at = now() WHERE id = '${MISSION_A}'`],
  ["daily_missions DELETE", `DELETE FROM public.daily_missions WHERE id = '${MISSION_A}'`],
  ["quiz_answers INSERT", `INSERT INTO public.quiz_answers (company_id, employee_id, campaign_id, quiz_question_id, selected_answer, is_correct, score, attempt) VALUES ('${COMPANY_A}', '${EMPLOYEE_A}', '${CAMPAIGN_A}', '${QUESTION_A}', 'a', true, 100, 2)`],
  ["quiz_answers UPDATE", `UPDATE public.quiz_answers SET is_correct = true, score = 100 WHERE company_id = '${COMPANY_A}'`],
  ["quiz_answers DELETE", `DELETE FROM public.quiz_answers WHERE company_id = '${COMPANY_A}'`],
  ["scenario_answers INSERT", `INSERT INTO public.scenario_answers (company_id, employee_id, campaign_id, scenario_id, selected_response, is_correct, score, attempt) VALUES ('${COMPANY_A}', '${EMPLOYEE_A}', '${CAMPAIGN_A}', '${SCENARIO_A}', 'a', true, 100, 2)`],
  ["scenario_answers UPDATE", `UPDATE public.scenario_answers SET is_correct = true, score = 100 WHERE company_id = '${COMPANY_A}'`],
  ["scenario_answers DELETE", `DELETE FROM public.scenario_answers WHERE company_id = '${COMPANY_A}'`],
  ["campaign_participants INSERT with status", `INSERT INTO public.campaign_participants (campaign_id, employee_id, status, completion_percentage, completed_at) VALUES ('${CAMPAIGN_A}', '${EMPLOYEE_A2}', 'completed', 100, now())`],
  ["campaign_participants UPDATE", `UPDATE public.campaign_participants SET status = 'completed', completion_percentage = 100, completed_at = now() WHERE employee_id = '${EMPLOYEE_A}'`],
  ["campaign_participants DELETE", `DELETE FROM public.campaign_participants WHERE employee_id = '${EMPLOYEE_A}'`],
];

const ASSIGN = `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)
  ON CONFLICT (campaign_id, employee_id) DO NOTHING RETURNING employee_id`;

const evidenceDump = async (db) => {
  const dump = {};
  for (const table of EVIDENCE_TABLES) {
    dump[table] = (await db.query(`SELECT to_jsonb(t) - 'updated_at' AS r FROM public.${table} t ORDER BY (to_jsonb(t) - 'updated_at')::text`)).rows;
  }
  return dump;
};

// ---------------------------------------------------------------------------
// Migration 024 applied
// ---------------------------------------------------------------------------

describe("migration 024 applied after 001-023", () => {
  let db;

  before(async () => {
    db = await createDatabase("024");
  });

  after(async () => {
    await db?.close();
  });

  it("applies the 001-024 chain in order with no duplicate prefix", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.equal(prefixes[23], "024");
    assert.ok(MIGRATIONS.includes("024_training_evidence_write_lockdown.sql"));
  });

  it("leaves anon and authenticated only SELECT, plus the column-scoped assignment INSERT", async () => {
    for (const table of EVIDENCE_TABLES) {
      for (const role of ["anon", "authenticated"]) {
        const privileges = (await db.query(`
          SELECT privilege_type FROM information_schema.role_table_grants
          WHERE table_schema = 'public' AND table_name = $1 AND grantee = $2 ORDER BY 1`, [table, role])).rows.map((row) => row.privilege_type);
        assert.deepEqual(privileges, ["SELECT"], `${role} on ${table}`);
      }
    }

    const columnInserts = await db.query(`
      SELECT grantee, column_name FROM information_schema.column_privileges
      WHERE table_schema = 'public' AND table_name = 'campaign_participants' AND privilege_type = 'INSERT'
        AND grantee IN ('anon', 'authenticated') ORDER BY 1, 2`);
    assert.deepEqual(columnInserts.rows, [
      { grantee: "authenticated", column_name: "campaign_id" },
      { grantee: "authenticated", column_name: "employee_id" },
    ]);
    for (const column of ["id", "status", "completion_percentage", "completed_at", "assigned_at"]) {
      const allowed = await db.query(`SELECT has_column_privilege('authenticated', 'public.campaign_participants', $1, 'INSERT') AS ok`, [column]);
      assert.equal(allowed.rows[0].ok, false, column);
    }
    const anyUpdate = await db.query(`SELECT has_any_column_privilege('authenticated', 'public.campaign_participants', 'UPDATE') AS ok`);
    assert.equal(anyUpdate.rows[0].ok, false);
  });

  it("keeps every service_role privilege", async () => {
    for (const table of EVIDENCE_TABLES) {
      for (const privilege of ["SELECT", ...CLIENT_WRITE_PRIVILEGES]) {
        const result = await db.query(`SELECT has_table_privilege('service_role', $1, $2) AS ok`, [`public.${table}`, privilege]);
        assert.equal(result.rows[0].ok, true, `service_role ${privilege} on ${table}`);
      }
    }
  });

  it("leaves exactly the read policies, the assignment INSERT policy and the 022 restrictive policies", async () => {
    const policies = await db.query(`
      SELECT tablename || ':' || cmd || ':' || policyname AS p FROM pg_policies
      WHERE schemaname = 'public' AND tablename = ANY($1) ORDER BY 1`, [EVIDENCE_TABLES]);
    assert.deepEqual(policies.rows.map((row) => row.p), [
      "campaign_participants:ALL:Active users only",
      "campaign_participants:INSERT:Admins can assign campaign participants",
      "campaign_participants:SELECT:Users can read their campaign participation",
      "certificates:ALL:Active users only",
      "certificates:SELECT:Users can view their certificates",
      "daily_missions:ALL:Active users only",
      "daily_missions:SELECT:Users can read their own missions",
      "employee_xp:ALL:Active users only",
      "employee_xp:SELECT:Users can read own XP",
      "mission_progress:ALL:Active users only",
      "mission_progress:SELECT:Users can view progress for their own missions",
      "quiz_answers:ALL:Active users only",
      "quiz_answers:SELECT:Admins can read company quiz answers",
      "quiz_answers:SELECT:Employees can read own quiz answers",
      "scenario_answers:ALL:Active users only",
      "scenario_answers:SELECT:Admins can read company scenario answers",
      "scenario_answers:SELECT:Employees can read own scenario answers",
    ]);
  });

  it("refuses every forged evidence write by a same-company admin and super admin, changing nothing", async () => {
    const before = await evidenceDump(db);
    for (const actor of [ADMIN_A, SUPER_A]) {
      for (const [label, sql] of FORGED_WRITES) {
        await assert.rejects(asUser(db, actor, sql), PERMISSION_DENIED, `${actor}: ${label}`);
      }
    }
    assert.deepEqual(await evidenceDump(db), before);
  });

  it("refuses employee tampering with their own and a colleague's evidence, including answer inserts", async () => {
    const before = await evidenceDump(db);
    const employeeWrites = [
      ...FORGED_WRITES,
      ["own quiz answer at score 0", `INSERT INTO public.quiz_answers (company_id, employee_id, campaign_id, quiz_question_id, selected_answer, attempt) VALUES ('${COMPANY_A}', '${EMPLOYEE_A}', '${CAMPAIGN_A}', '${QUESTION_A}', 'x', 3)`],
      ["own scenario answer at score 0", `INSERT INTO public.scenario_answers (company_id, employee_id, campaign_id, scenario_id, selected_response, attempt) VALUES ('${COMPANY_A}', '${EMPLOYEE_A}', '${CAMPAIGN_A}', '${SCENARIO_A}', 'x', 3)`],
      ["own XP update", `UPDATE public.employee_xp SET total_xp = 5 WHERE employee_id = '${EMPLOYEE_A}'`],
    ];
    for (const [label, sql] of employeeWrites) {
      await assert.rejects(asUser(db, EMPLOYEE_A, sql), PERMISSION_DENIED, `employee: ${label}`);
    }
    // The column grant lets an employee attempt an assignment; the INSERT policy refuses it.
    await assert.rejects(asUser(db, EMPLOYEE_A, ASSIGN, [CAMPAIGN_A, EMPLOYEE_A2]), RLS_VIOLATION);
    assert.deepEqual(await evidenceDump(db), before);
  });

  it("refuses cross-company and anonymous writes", async () => {
    const before = await evidenceDump(db);
    for (const [label, sql] of FORGED_WRITES) {
      await assert.rejects(asUser(db, ADMIN_B, sql), PERMISSION_DENIED, `admin B: ${label}`);
      await assert.rejects(runAs(db, "anon", null, sql), PERMISSION_DENIED, `anon: ${label}`);
    }
    await assert.rejects(asUser(db, ADMIN_B, ASSIGN, [CAMPAIGN_A, EMPLOYEE_A2]), RLS_VIOLATION);
    await assert.rejects(asUser(db, ADMIN_B, ASSIGN, [CAMPAIGN_B, EMPLOYEE_A2]), RLS_VIOLATION);
    await assert.rejects(asUser(db, ADMIN_A, ASSIGN, [CAMPAIGN_B, EMPLOYEE_B]), RLS_VIOLATION);
    await assert.rejects(runAs(db, "anon", null, ASSIGN, [CAMPAIGN_A, EMPLOYEE_A2]), PERMISSION_DENIED);
    assert.deepEqual(await evidenceDump(db), before);
  });

  it("lets service_role write every evidence table", async () => {
    await db.exec("BEGIN");
    try {
      for (const table of EVIDENCE_TABLES) {
        const updated = await asService(db, `UPDATE public.${table} SET id = id WHERE true RETURNING id`);
        assert.ok(updated.rows.length > 0, `service_role UPDATE on ${table}`);
      }
      await asService(db, `INSERT INTO public.employee_xp (employee_id, total_xp) VALUES ($1, 1)`, [ADMIN_A2]);
      await asService(db, `UPDATE public.campaign_participants SET status = 'completed', completion_percentage = 100 WHERE employee_id = $1`, [EMPLOYEE_A]);
      await asService(db, `INSERT INTO public.quiz_answers (company_id, employee_id, campaign_id, quiz_question_id, selected_answer, is_correct, score, attempt) VALUES ($1, $2, $3, $4, 'a', true, 100, 9)`, [COMPANY_A, EMPLOYEE_A, CAMPAIGN_A, QUESTION_A]);
      await asService(db, `INSERT INTO public.certificates (company_id, employee_id, campaign_id, certificate_number, verification_code, status) VALUES ($1, $2, $3, 'SVC-1', 'SVC-VC-1', 'generating')`, [COMPANY_A, EMPLOYEE_A2, CAMPAIGN_A]);
      const deleted = await asService(db, `DELETE FROM public.mission_progress WHERE mission_id = $1 RETURNING mission_id`, [MISSION_A2]);
      assert.equal(deleted.rows.length, 1);
    } finally {
      await db.exec("ROLLBACK");
    }
  });
});

describe("campaign assignment under 024", () => {
  let db;

  before(async () => {
    db = await createDatabase("024");
  });

  after(async () => {
    await db?.close();
  });

  it("assigns an employee with default progress fields, and a repeated assignment changes nothing", async () => {
    const first = await asUser(db, ADMIN_A, ASSIGN, [CAMPAIGN_A, EMPLOYEE_A2]);
    assert.deepEqual(first.rows, [{ employee_id: EMPLOYEE_A2 }]);
    const row = await db.query(`SELECT status, completion_percentage::text AS pct, completed_at FROM public.campaign_participants WHERE campaign_id = $1 AND employee_id = $2`, [CAMPAIGN_A, EMPLOYEE_A2]);
    assert.deepEqual(row.rows, [{ status: "assigned", pct: "0", completed_at: null }]);

    const repeat = await asUser(db, ADMIN_A, ASSIGN, [CAMPAIGN_A, EMPLOYEE_A2]);
    assert.deepEqual(repeat.rows, []);
    const count = await db.query(`SELECT count(*)::int AS n FROM public.campaign_participants WHERE campaign_id = $1 AND employee_id = $2`, [CAMPAIGN_A, EMPLOYEE_A2]);
    assert.equal(count.rows[0].n, 1);
  });

  it("lets a super admin assign, and lets admins read their company's assignments", async () => {
    await asService(db, `DELETE FROM public.campaign_participants WHERE campaign_id = $1 AND employee_id = $2`, [CAMPAIGN_A, EMPLOYEE_A2]);
    const assigned = await asUser(db, SUPER_A, ASSIGN, [CAMPAIGN_A, EMPLOYEE_A2]);
    assert.deepEqual(assigned.rows, [{ employee_id: EMPLOYEE_A2 }]);
    const seen = await asUser(db, ADMIN_A, `SELECT employee_id FROM public.campaign_participants WHERE campaign_id = $1 ORDER BY 1`, [CAMPAIGN_A]);
    assert.deepEqual(seen.rows.map((r) => r.employee_id), [EMPLOYEE_A, EMPLOYEE_A2].sort());
  });

  it("refuses an assignment that sets any protected field", async () => {
    for (const [column, value] of [["status", "'completed'"], ["completion_percentage", "100"], ["completed_at", "now()"], ["assigned_at", "now() - interval '1 year'"], ["id", "gen_random_uuid()"]]) {
      await assert.rejects(
        asUser(db, ADMIN_A, `INSERT INTO public.campaign_participants (campaign_id, employee_id, ${column}) VALUES ($1, $2, ${value}) ON CONFLICT DO NOTHING`, [CAMPAIGN_A, ADMIN_A2]),
        PERMISSION_DENIED,
        column
      );
    }
  });

  it("refuses assigning a non-employee profile", async () => {
    await assert.rejects(asUser(db, ADMIN_A, ASSIGN, [CAMPAIGN_A, ADMIN_A2]), RLS_VIOLATION);
  });

  it("blocks a deactivated admin from assigning and reading, and restores access on reactivation", async () => {
    await asService(db, `SELECT public.set_profile_active_state($1, $2, 'deactivate', 'left_company', $3)`, [ADMIN_A2, SUPER_A, randomUUID()]);
    await asService(db, `DELETE FROM public.campaign_participants WHERE campaign_id = $1 AND employee_id = $2`, [CAMPAIGN_A, EMPLOYEE_A2]);

    await assert.rejects(asUser(db, ADMIN_A2, ASSIGN, [CAMPAIGN_A, EMPLOYEE_A2]), RLS_VIOLATION);
    for (const table of EVIDENCE_TABLES) {
      const seen = await asUser(db, ADMIN_A2, `SELECT 1 FROM public.${table}`);
      assert.deepEqual(seen.rows, [], table);
    }

    await asService(db, `SELECT public.set_profile_active_state($1, $2, 'reactivate', null, $3)`, [ADMIN_A2, SUPER_A, randomUUID()]);
    const assigned = await asUser(db, ADMIN_A2, ASSIGN, [CAMPAIGN_A, EMPLOYEE_A2]);
    assert.deepEqual(assigned.rows, [{ employee_id: EMPLOYEE_A2 }]);
  });

  it("blocks a deactivated employee from reading their own evidence", async () => {
    await asService(db, `SELECT public.set_profile_active_state($1, $2, 'deactivate', 'left_company', $3)`, [EMPLOYEE_A, SUPER_A, randomUUID()]);
    for (const table of EVIDENCE_TABLES) {
      const seen = await asUser(db, EMPLOYEE_A, `SELECT 1 FROM public.${table}`);
      assert.deepEqual(seen.rows, [], table);
    }
    await asService(db, `SELECT public.set_profile_active_state($1, $2, 'reactivate', null, $3)`, [EMPLOYEE_A, SUPER_A, randomUUID()]);
  });
});

// ---------------------------------------------------------------------------
// Read access is identical before and after 024
// ---------------------------------------------------------------------------

describe("read access under 024 matches 001-023", () => {
  let before023;
  let after024;

  before(async () => {
    before023 = await createDatabase("023");
    after024 = await createDatabase("024");
  });

  after(async () => {
    await before023?.close();
    await after024?.close();
  });

  it("shows every viewer exactly the same rows in all seven tables", async () => {
    const expected = await visibility(before023);
    const actual = await visibility(after024);
    assert.deepEqual(actual, expected);

    // Spot-check the boundaries the comparison relies on.
    assert.deepEqual(actual["admin A -> quiz_answers"], [`${EMPLOYEE_A}/${QUESTION_A}`, `${EMPLOYEE_A2}/${QUESTION_A}`]);
    assert.deepEqual(actual["admin A -> scenario_answers"], [`${EMPLOYEE_A}/${SCENARIO_A}`, `${EMPLOYEE_A2}/${SCENARIO_A}`]);
    assert.deepEqual(actual["employee A -> certificates"], ["CERT-A"]);
    assert.deepEqual(actual["employee A -> quiz_answers"], [`${EMPLOYEE_A}/${QUESTION_A}`]);
    assert.deepEqual(actual["admin B -> certificates"], ["CERT-B"]);
    for (const table of EVIDENCE_TABLES) {
      assert.deepEqual(actual[`anon -> ${table}`], [], `anon -> ${table}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Rollback and reapplication
// ---------------------------------------------------------------------------

describe("rollback 024, reapplication and rollback order", () => {
  let reference023;
  let reference024;
  let db;

  before(async () => {
    const pre = await createDatabase("023");
    reference023 = await catalogState(pre);
    await pre.close();
    const post = await createDatabase("024");
    reference024 = await catalogState(post);
    await post.close();
    db = await createDatabase("024");
  });

  after(async () => {
    await db?.close();
  });

  it("refuses to run on a database where 024 is not applied, changing nothing", async () => {
    const pre = await createDatabase("023");
    try {
      await assert.rejects(runRollback(pre, "024"), /rollback_024_refused: migration 024 is not applied/);
      assert.deepEqual(await catalogState(pre), reference023);
    } finally {
      await pre.close();
    }
  });

  it("restores exactly the 001-023 grants and policies, reopening the admin write path", async () => {
    assert.notDeepEqual(reference024, reference023);
    await runRollback(db, "024");
    assert.deepEqual(await catalogState(db), reference023);

    const reopened = await asUser(db, ADMIN_A, `UPDATE public.campaign_participants SET status = 'active' WHERE employee_id = $1 RETURNING employee_id`, [EMPLOYEE_A]);
    assert.equal(reopened.rows.length, 1);
    await asService(db, `UPDATE public.campaign_participants SET status = 'assigned' WHERE employee_id = $1`, [EMPLOYEE_A]);
  });

  it("refuses a second rollback", async () => {
    await assert.rejects(runRollback(db, "024"), /rollback_024_refused/);
    assert.deepEqual(await catalogState(db), reference023);
  });

  it("reapplies 024 to the same grants and policies as a fresh 001-024 database", async () => {
    await applyMigration(db, "024");
    assert.deepEqual(await catalogState(db), reference024);
    await assert.rejects(asUser(db, ADMIN_A, FORGED_WRITES[1][1]), PERMISSION_DENIED);
    const assigned = await asUser(db, ADMIN_A, ASSIGN, [CAMPAIGN_A, EMPLOYEE_A2]);
    assert.deepEqual(assigned.rows, [{ employee_id: EMPLOYEE_A2 }]);
  });

  it("rolls back 024 and then 023 in order", async () => {
    await runRollback(db, "024");
    assert.deepEqual(await catalogState(db), reference023);
    await runRollback(db, "023");

    const restoredProfilesPolicy = await db.query(`SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'profiles' AND policyname = 'Admins can manage company profiles'`);
    assert.equal(restoredProfilesPolicy.rows.length, 1);
    // 023's rollback does not touch the evidence tables.
    assert.deepEqual(await catalogState(db), reference023);
  });
});
