// Database-level tests for R10.3-2D.5 assignment improvements (all active employees, departments).
// No migration was added: the service resolves the employees and inserts them in chunks through the
// administrator's own RLS session, so migration 024's assignment policy and migration 043's participant
// triggers stay the authority. This suite drives exactly that SQL path (multi-row INSERT ... ON CONFLICT
// DO NOTHING as `authenticated`) against the real migrations 001-044 in an in-process Postgres (PGlite).
// Never connects to a Supabase project or any other database, and writes nothing to disk.
//
// Limitation: PGlite is a single connection; concurrent bulk assignment racing publication is not
// exercised here (outstanding real-PostgreSQL validation).
//
// Run: node --test supabase/tests/campaign-bulk-assignment.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN = "a0000000-0000-4000-8000-00000000000a";
const ADMIN2 = "a0000000-0000-4000-8000-00000000000b";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000e";
const DEPT_OPS = "d0000000-0000-4000-8000-00000000000a";
const DEPT_SALES = "d0000000-0000-4000-8000-00000000000b";
const DEPT_EMPTY = "d0000000-0000-4000-8000-00000000000c";
const DEPT_B = "d0000000-0000-4000-8000-00000000000d";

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

/** Migrations 001-044; company A has Operations (3 active + 1 deactivated), Sales (2), an empty department. */
async function createDatabase() {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= "044")) {
    await db.exec(migrationSql(name));
    if (name.startsWith("001_")) {
      await db.exec(`
        INSERT INTO auth.users (id, email) VALUES ('${ADMIN}', 'a@a.test'), ('${ADMIN2}', 'a2@a.test'), ('${ADMIN_B}', 'a@b.test');
        INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A'), ('${COMPANY_B}', 'B');
        INSERT INTO public.departments (id, company_id, name) VALUES ('${DEPT_OPS}', '${COMPANY}', 'Operations'), ('${DEPT_SALES}', '${COMPANY}', 'Sales'),
          ('${DEPT_EMPTY}', '${COMPANY}', 'Empty'), ('${DEPT_B}', '${COMPANY_B}', 'B Operations');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN}', '${COMPANY}', 'a@a.test', 'A', 'Admin', 'admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN2}', '${COMPANY}', 'a2@a.test', 'A', 'Admin2', 'admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN_B}', '${COMPANY_B}', 'a@b.test', 'B', 'Admin', 'admin');
      `);
    }
  }
  return db;
}

async function addEmployees(db, count, { company = COMPANY, department = null, prefix = "e" } = {}) {
  const ids = Array.from({ length: count }, () => randomUUID());
  await db.query(`INSERT INTO auth.users (id, email) SELECT u, u || '@example.test' FROM unnest($1::uuid[]) u`, [ids]);
  await db.query(`INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role, department_id)
    SELECT u, $2, u || '@example.test', $4, 'Employee', 'employee', $3 FROM unnest($1::uuid[]) u`, [ids, company, department, prefix]);
  return ids;
}

async function deactivate(db, profileId) {
  await db.exec(`BEGIN;
    SELECT set_config('safetyxp.profile_state', '${profileId}:deactivate', true);
    UPDATE public.profiles SET deactivated_at = now(), deactivated_by = '${ADMIN2}', deactivation_reason = 'other' WHERE id = '${profileId}';
    COMMIT;`);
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
async function as(db, sql, params = [], role = "service_role") {
  await db.exec(`SET ROLE ${role}`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("RESET ROLE");
  }
}
const count = async (db, sql, params = []) => Number(Object.values((await db.query(sql, params)).rows[0])[0]);

/** The service's eligibility query, run as the administrator (RLS applies). */
const eligible = async (db, actor, company, departmentIds) => (await asUser(db, actor,
  `SELECT id, department_id FROM public.profiles WHERE company_id = $1 AND role = 'employee' AND deactivated_at IS NULL
     ${departmentIds ? "AND department_id = ANY ($2::uuid[])" : ""} ORDER BY id`,
  departmentIds ? [company, departmentIds] : [company])).rows;

/** The service's chunked insert (upsert ignoreDuplicates), run as the administrator. */
async function insertChunked(db, actor, campaignId, employeeIds, chunk = 500) {
  let created = 0;
  for (let i = 0; i < employeeIds.length; i += chunk) {
    const result = await asUser(db, actor, `INSERT INTO public.campaign_participants (campaign_id, employee_id)
      SELECT $1, e FROM unnest($2::uuid[]) e ON CONFLICT (campaign_id, employee_id) DO NOTHING RETURNING employee_id`, [campaignId, employeeIds.slice(i, i + chunk)]);
    created += result.rows.length;
  }
  return created;
}

async function newCampaign(db, company = COMPANY) {
  const id = randomUUID();
  await db.query(`INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline) VALUES ($1, $2, 'Campaign', '2027-01-31T00:00:00Z', '2027-01-29T00:00:00Z')`, [id, company]);
  await db.query(`INSERT INTO public.learning_modules (campaign_id, title, content, order_index) VALUES ($1, 'Module', 'Lesson text', 1)`, [id]);
  await db.query(`INSERT INTO public.quiz_questions (campaign_id, question, options, correct_answer) VALUES ($1, 'Q?', '["Yes","No"]', 'Yes')`, [id]);
  await db.query(`INSERT INTO public.scenarios (campaign_id, title, situation, options, correct_response) VALUES ($1, 'S', 'x', '["Act","Wait"]', 'Act')`, [id]);
  return id;
}
const lifecycle = async (db, fn, campaignId, actor = ADMIN, company = COMPANY) => (await as(db, `SELECT public.${fn}($1, $2, $3) AS r`, [actor, company, campaignId])).rows[0].r;

/** Company A: Operations 3 active + 1 deactivated, Sales 2, no department 1; company B: 2 in its department. */
async function world() {
  const db = await createDatabase();
  const ops = await addEmployees(db, 4, { department: DEPT_OPS, prefix: "ops" });
  await deactivate(db, ops[3]);
  const sales = await addEmployees(db, 2, { department: DEPT_SALES, prefix: "sales" });
  const none = await addEmployees(db, 1, { prefix: "none" });
  const foreign = await addEmployees(db, 2, { company: COMPANY_B, department: DEPT_B, prefix: "b" });
  return { db, ops, sales, none, foreign, activeA: [...ops.slice(0, 3), ...sales, ...none] };
}

// -------------------------------------------------------------------------------------------------

describe("all active employees", () => {
  it("6-9. the eligibility query returns exactly the company's active employees (no deactivated, foreign or admin profiles)", async () => {
    const { db, activeA } = await world();
    const ids = (await eligible(db, ADMIN, COMPANY)).map((row) => row.id).sort();
    assert.deepEqual(ids, [...activeA].sort());
    // The administrator's RLS session cannot see another company's profiles even if asked.
    assert.equal((await eligible(db, ADMIN, COMPANY_B)).length, 0);
  });

  it("assigning them to a draft creates participants only, and repeating it assigns nobody twice (10/19/24)", async () => {
    const { db, activeA } = await world();
    const campaignId = await newCampaign(db);
    const ids = (await eligible(db, ADMIN, COMPANY)).map((row) => row.id);
    assert.equal(await insertChunked(db, ADMIN, campaignId, ids), activeA.length);
    assert.equal(await count(db, `SELECT count(*) FROM public.daily_missions WHERE campaign_id = $1`, [campaignId]), 0);
    assert.equal(await insertChunked(db, ADMIN, campaignId, ids), 0);
    assert.equal(await count(db, `SELECT count(*) FROM public.campaign_participants WHERE campaign_id = $1`, [campaignId]), activeA.length);
    // Publication then creates the missions for everyone at once (043, unchanged).
    const published = await lifecycle(db, "publish_campaign", campaignId);
    assert.equal(published.missionsCreated, activeA.length * 3);
  });

  it("21/24. assigning them to a published campaign creates each employee's missions through the 043 trigger, never twice", async () => {
    const { db, activeA } = await world();
    const campaignId = await newCampaign(db);
    await lifecycle(db, "publish_campaign", campaignId);
    const ids = (await eligible(db, ADMIN, COMPANY)).map((row) => row.id);
    await insertChunked(db, ADMIN, campaignId, ids, 3);
    assert.equal(await count(db, `SELECT count(*) FROM public.daily_missions WHERE campaign_id = $1`, [campaignId]), activeA.length * 3);
    await insertChunked(db, ADMIN, campaignId, ids, 3);
    assert.equal(await count(db, `SELECT count(*) FROM public.daily_missions WHERE campaign_id = $1`, [campaignId]), activeA.length * 3);
  });

  it("11. a large population (2,500 employees) is assigned in 500-row chunks with missions for every one", async () => {
    const db = await createDatabase();
    await addEmployees(db, 2500);
    const campaignId = await newCampaign(db);
    await lifecycle(db, "publish_campaign", campaignId);
    const ids = (await eligible(db, ADMIN, COMPANY)).map((row) => row.id);
    assert.equal(ids.length, 2500);
    assert.equal(await insertChunked(db, ADMIN, campaignId, ids), 2500);
    assert.equal(await count(db, `SELECT count(*) FROM public.daily_missions WHERE campaign_id = $1`, [campaignId]), 7500);
  });
});

describe("departments", () => {
  it("12-13. one or several selected departments resolve to their active members only", async () => {
    const { db, ops, sales } = await world();
    assert.deepEqual((await eligible(db, ADMIN, COMPANY, [DEPT_OPS])).map((r) => r.id).sort(), ops.slice(0, 3).sort());
    assert.deepEqual((await eligible(db, ADMIN, COMPANY, [DEPT_OPS, DEPT_SALES])).map((r) => r.id).sort(), [...ops.slice(0, 3), ...sales].sort());
  });

  it("14. an employee has one department (profiles.department_id), so selected departments never overlap", async () => {
    const { db } = await world();
    const rows = await eligible(db, ADMIN, COMPANY, [DEPT_OPS, DEPT_SALES, DEPT_EMPTY]);
    assert.equal(new Set(rows.map((r) => r.id)).size, rows.length);
    assert.equal((await db.query(`SELECT data_type FROM information_schema.columns WHERE table_name = 'profiles' AND column_name = 'department_id'`)).rows[0].data_type, "uuid");
  });

  it("17-18. an empty department, or one with only deactivated members, resolves to nobody", async () => {
    const { db, ops } = await world();
    assert.equal((await eligible(db, ADMIN, COMPANY, [DEPT_EMPTY])).length, 0);
    for (const id of ops.slice(0, 3)) await deactivate(db, id);
    assert.equal((await eligible(db, ADMIN, COMPANY, [DEPT_OPS])).length, 0);
  });

  it("16. another company's department is invisible to the administrator, and its members never match", async () => {
    const { db } = await world();
    assert.equal((await asUser(db, ADMIN, `SELECT 1 FROM public.departments WHERE id = $1`, [DEPT_B])).rows.length, 0);
    assert.equal((await eligible(db, ADMIN, COMPANY, [DEPT_B])).length, 0);
  });

  it("a profile linked to another company's department never matches company A's departments", async () => {
    const { db } = await world();
    // Data-integrity gap of migration 001 (the department FK does not check the company).
    const [stray] = await addEmployees(db, 1, { company: COMPANY, department: DEPT_B, prefix: "stray" });
    assert.equal((await eligible(db, ADMIN, COMPANY, [DEPT_OPS, DEPT_SALES, DEPT_EMPTY])).some((r) => r.id === stray), false);
  });
});

describe("authoritative boundary (24/043)", () => {
  it("22. a deactivated employee is refused in a direct insert, and a batch containing one is refused whole", async () => {
    const { db, ops, sales } = await world();
    const campaignId = await newCampaign(db);
    await assert.rejects(insertChunked(db, ADMIN, campaignId, [ops[3]]), /participant_ineligible/);
    await assert.rejects(insertChunked(db, ADMIN, campaignId, [...sales, ops[3]]), /participant_ineligible/);
    assert.equal(await count(db, `SELECT count(*) FROM public.campaign_participants WHERE campaign_id = $1`, [campaignId]), 0);
    await assert.rejects(insertChunked(db, ADMIN, campaignId, [ops[3]]).then(() => null), /participant_ineligible/);
    await assert.rejects(as(db, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [campaignId, ops[3]]), /participant_ineligible/);
  });

  it("23. cross-company assignment is refused for administrators and for service_role", async () => {
    const { db, foreign } = await world();
    const campaignId = await newCampaign(db);
    await assert.rejects(insertChunked(db, ADMIN, campaignId, [foreign[0]]), /row-level security|participant_ineligible/);
    await assert.rejects(as(db, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [campaignId, foreign[0]]), /participant_ineligible/);
    const campaignB = await newCampaign(db, COMPANY_B);
    await assert.rejects(insertChunked(db, ADMIN, campaignB, [foreign[0]]), /row-level security/);
  });

  it("administrators cannot be assigned as participants", async () => {
    const { db } = await world();
    const campaignId = await newCampaign(db);
    await assert.rejects(insertChunked(db, ADMIN, campaignId, [ADMIN2]), /row-level security|participant_ineligible/);
    await assert.rejects(as(db, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [campaignId, ADMIN2]), /participant_ineligible/);
  });

  it("20/27. an archived campaign accepts nobody; publication and archive protections are unchanged", async () => {
    const { db, activeA } = await world();
    const campaignId = await newCampaign(db);
    await lifecycle(db, "publish_campaign", campaignId);
    await lifecycle(db, "archive_campaign", campaignId);
    await assert.rejects(insertChunked(db, ADMIN, campaignId, activeA), /campaign_not_assignable/);
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.campaigns SET status = 'published' WHERE id = $1`, [campaignId]), /campaign_status_transition_forbidden/);
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.campaigns WHERE id = $1`, [campaignId]), /campaign_delete_forbidden/);
  });

  it("26. the 044 assessment freeze is intact", async () => {
    const { db } = await world();
    const campaignId = await newCampaign(db);
    await lifecycle(db, "publish_campaign", campaignId);
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.campaigns SET minimum_quiz_score = 10 WHERE id = $1`, [campaignId]), /campaign_assessment_locked/);
    await asUser(db, ADMIN, `UPDATE public.campaigns SET certificate_expiry_days = 365 WHERE id = $1`, [campaignId]);
  });

  it("25. tenant isolation: company B's administrator reads and assigns nothing of company A", async () => {
    const { db, activeA } = await world();
    const campaignId = await newCampaign(db);
    await insertChunked(db, ADMIN, campaignId, activeA);
    assert.equal((await asUser(db, ADMIN_B, `SELECT 1 FROM public.campaign_participants WHERE campaign_id = $1`, [campaignId])).rows.length, 0);
    assert.equal((await eligible(db, ADMIN_B, COMPANY)).length, 0);
    await assert.rejects(insertChunked(db, ADMIN_B, campaignId, activeA.slice(0, 1)), /row-level security/);
    // Assignments stay insert-only for clients (024).
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.campaign_participants WHERE campaign_id = $1`, [campaignId]), /permission denied/);
  });
});
