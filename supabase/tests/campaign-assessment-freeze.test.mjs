// Tests for migration 044 (published campaign assessment configuration freeze, Stage R10.3-2D.4.1) and
// its rollback. Applies the real migration files 001-044 and the real 044 rollback to an in-process
// Postgres (PGlite) on top of a minimal stub of the Supabase platform. Never connects to a Supabase
// project or any other database, and writes nothing to disk.
//
// Test-only seams (throwaway databases only): a replaced 043 function body for the prerequisite check.
//
// Run: node --test supabase/tests/campaign-assessment-freeze.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_044 = "044_published_campaign_assessment_freeze.sql";
const ROLLBACK_044 = "044_published_campaign_assessment_freeze.rollback.sql";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN = "a0000000-0000-4000-8000-00000000000a";
const ADMIN2 = "a0000000-0000-4000-8000-00000000000b";
const EMPLOYEE = "a0000000-0000-4000-8000-00000000000c";
const SUPER_A = "a0000000-0000-4000-8000-00000000000d";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000e";
const EMPLOYEE_B = "a0000000-0000-4000-8000-000000000012";

/** The six frozen columns (migration 003) with a changed value for each. */
const FROZEN = {
  required_lesson_completion: false,
  required_quiz_completion: false,
  required_scenario_completion: false,
  requires_final_assessment: true,
  minimum_quiz_score: 50,
  minimum_final_assessment_score: 60,
};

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
const migration044 = () => readFileSync(new URL(MIGRATION_044, MIGRATIONS_DIR), "utf8");
const rollback044 = () => readFileSync(new URL(ROLLBACK_044, ROLLBACKS_DIR), "utf8");

async function createDatabase(through = "044") {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) {
    await db.exec(migrationSql(name));
    if (name.startsWith("001_")) {
      await db.exec(`
        INSERT INTO auth.users (id, email) SELECT u, u || '@example.test' FROM unnest(ARRAY['${[ADMIN, ADMIN2, EMPLOYEE, SUPER_A, ADMIN_B, EMPLOYEE_B].join("','")}']::uuid[]) u;
        INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A'), ('${COMPANY_B}', 'B');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN}', '${COMPANY}', 'admin@a.test', 'A', 'Admin', 'admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES
          ('${ADMIN2}', '${COMPANY}', 'admin2@a.test', 'A', 'Admin2', 'admin'),
          ('${SUPER_A}', '${COMPANY}', 'super@a.test', 'A', 'Super', 'super_admin'),
          ('${EMPLOYEE}', '${COMPANY}', 'e1@a.test', 'A', 'Employee', 'employee');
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

const count = async (db, sql, params = []) => Number(Object.values((await db.query(sql, params)).rows[0])[0]);
const settingsOf = async (db, campaignId) => (await db.query(
  `SELECT ${Object.keys(FROZEN).join(", ")}, certificate_expiry_days, name, description, status FROM public.campaigns WHERE id = $1`, [campaignId])).rows[0];

/** A draft campaign with publishable manual content and one assigned employee. */
async function readyCampaign(db) {
  const id = randomUUID();
  await db.query(`INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline) VALUES ($1, $2, 'Campaign', '2027-01-31T00:00:00Z', '2027-01-29T00:00:00Z')`, [id, COMPANY]);
  await db.query(`INSERT INTO public.learning_modules (campaign_id, title, content, order_index) VALUES ($1, 'Module', 'Lesson text', 1)`, [id]);
  await db.query(`INSERT INTO public.quiz_questions (campaign_id, question, options, correct_answer) VALUES ($1, 'Q?', '["Yes","No"]', 'Yes')`, [id]);
  await db.query(`INSERT INTO public.scenarios (campaign_id, title, situation, options, correct_response) VALUES ($1, 'S', 'x', '["Act","Wait"]', 'Act')`, [id]);
  await db.query(`INSERT INTO public.flashcards (campaign_id, front, back) VALUES ($1, 'F', 'B')`, [id]);
  await asUser(db, ADMIN, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [id, EMPLOYEE]);
  return id;
}
const call = async (db, fn, campaignId) => (await as(db, `SELECT public.${fn}($1, $2, $3) AS r`, [ADMIN, COMPANY, campaignId])).rows[0].r;
const publish = (db, id) => call(db, "publish_campaign", id);
const archive = (db, id) => call(db, "archive_campaign", id);
const setSql = (column, value) => `UPDATE public.campaigns SET ${column} = ${typeof value === "boolean" ? value : Number(value)} WHERE id = $1`;

// -------------------------------------------------------------------------------------------------

describe("migration 044: files, prerequisites and privileges", () => {
  it("follows migration 043, with a rollback", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.equal(prefixes.indexOf("044"), prefixes.indexOf("043") + 1);
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_044));
  });

  it("refuses without migration 043, or with an altered 043 lifecycle guard", async () => {
    const without = await createDatabase("042");
    await assert.rejects(without.exec(migration044()), /migration_044_refused: migration 043 is missing or is not the accepted implementation/);
    const altered = await createDatabase("043");
    await altered.exec(`CREATE OR REPLACE FUNCTION public.guard_campaign_lifecycle() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$ BEGIN RETURN new; END; $$`);
    await assert.rejects(altered.exec(migration044()), /migration_044_refused: migration 043 is missing or is not the accepted implementation/);
  });

  it("cannot be applied twice; the guard function is internal", async () => {
    const db = await createDatabase();
    await assert.rejects(db.exec(migration044()), /migration_044_refused: an object of migration 044 already exists/);
    const grants = (await db.query(`SELECT (SELECT string_agg(a.grantee::regrole::text, ',') FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS g
      FROM pg_proc p WHERE p.oid = 'public.guard_campaign_assessment_freeze()'::regprocedure`)).rows[0].g;
    assert.equal(grants, null);
  });

  it("leaves migrations 038-043 byte-identical", async () => {
    const db = await createDatabase();
    const md5 = async (signature) => (await db.query(`SELECT md5(replace(prosrc, chr(13), '')) AS m FROM pg_proc WHERE oid = to_regprocedure($1)`, [signature])).rows[0].m;
    assert.equal(await md5("public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)"), "46d83941f48ec3780c440bc24ee0194b");
    assert.equal(await md5("public.admit_ai_generation_job(uuid, uuid, uuid, uuid, uuid, boolean, text, smallint)"), "ee682d7a07ac0431c38b832a5edac2ea");
    assert.equal(await md5("public.materialize_ai_generation_package(uuid, uuid, uuid, uuid)"), "9c1d9e4273a599b34170019e84b2993d");
    assert.equal(await md5("public.guard_campaign_lifecycle()"), "7b49166d6091fba9c218c89731f1f433");
    assert.equal(await md5("public.publish_campaign(uuid, uuid, uuid)"), "d0f8b53d4b3d646331ee71eab3227b03");
    assert.equal(await md5("public.archive_campaign(uuid, uuid, uuid)"), "c74dbe97aaa490dfe4756ea767af887c");
  });
});

describe("the freeze", () => {
  it("1. a draft campaign's assessment settings can still be changed", async () => {
    const db = await createDatabase();
    const id = await readyCampaign(db);
    for (const [column, value] of Object.entries(FROZEN)) await asUser(db, ADMIN, setSql(column, value), [id]);
    const settings = await settingsOf(db, id);
    for (const [column, value] of Object.entries(FROZEN)) assert.equal(column.startsWith("minimum") ? Number(settings[column]) : settings[column], value, column);
  });

  it("2-3/7. a published campaign's requirement flags and pass marks cannot be changed by an administrator", async () => {
    const db = await createDatabase();
    const id = await readyCampaign(db);
    await publish(db, id);
    const before = await settingsOf(db, id);
    for (const [column, value] of Object.entries(FROZEN)) {
      await assert.rejects(asUser(db, ADMIN, setSql(column, value), [id]), /campaign_assessment_locked/, column);
      await assert.rejects(asUser(db, SUPER_A, setSql(column, value), [id]), /campaign_assessment_locked/, column);
    }
    assert.deepEqual(await settingsOf(db, id), before);
  });

  it("4. an archived campaign's settings stay frozen (archiving does not unlock them)", async () => {
    const db = await createDatabase();
    const id = await readyCampaign(db);
    await publish(db, id);
    await archive(db, id);
    for (const [column, value] of Object.entries(FROZEN)) {
      await assert.rejects(asUser(db, ADMIN, setSql(column, value), [id]), /campaign_assessment_locked/, column);
    }
  });

  it("8. service_role and the owner cannot bypass it", async () => {
    const db = await createDatabase();
    const id = await readyCampaign(db);
    await publish(db, id);
    await assert.rejects(as(db, setSql("minimum_quiz_score", 10), [id]), /campaign_assessment_locked/);
    await assert.rejects(db.query(setSql("required_quiz_completion", false), [id]), /campaign_assessment_locked/);
  });

  it("9. the lifecycle marker does not bypass it, also alongside a lifecycle transition", async () => {
    const db = await createDatabase();
    const id = await readyCampaign(db);
    await publish(db, id);
    await assert.rejects(db.exec(`BEGIN; SELECT set_config('safetyxp.campaign_lifecycle', '${id}', true);
      UPDATE public.campaigns SET minimum_quiz_score = 10 WHERE id = '${id}'; COMMIT;`), /campaign_assessment_locked/);
    await db.exec("ROLLBACK");
    await assert.rejects(db.exec(`BEGIN; SELECT set_config('safetyxp.campaign_lifecycle', '${id}', true);
      UPDATE public.campaigns SET status = 'archived', required_scenario_completion = false WHERE id = '${id}'; COMMIT;`), /campaign_assessment_locked|campaign_status_transition_forbidden/);
    await db.exec("ROLLBACK");
    assert.equal((await settingsOf(db, id)).status, "published");
  });

  it("5-6. unchanged frozen values never block unrelated edits; name and description stay editable", async () => {
    const db = await createDatabase();
    const id = await readyCampaign(db);
    await publish(db, id);
    // Re-asserting the same values is not a change.
    await asUser(db, ADMIN, `UPDATE public.campaigns SET name = 'Renamed', description = 'New description', required_quiz_completion = true, minimum_quiz_score = 80 WHERE id = $1`, [id]);
    await asUser(db, ADMIN, `UPDATE public.campaigns SET official_deadline = '2027-03-31T00:00:00Z', learning_deadline = '2027-03-29T00:00:00Z' WHERE id = $1`, [id]);
    // certificate_expiry_days is not assessment configuration and stays editable.
    await asUser(db, ADMIN, `UPDATE public.campaigns SET certificate_expiry_days = 365 WHERE id = $1`, [id]);
    const settings = await settingsOf(db, id);
    assert.equal(settings.name, "Renamed");
    assert.equal(settings.description, "New description");
    assert.equal(settings.certificate_expiry_days, 365);
    await archive(db, id);
    await asUser(db, ADMIN, `UPDATE public.campaigns SET description = 'Archived note' WHERE id = $1`, [id]);
    assert.equal((await settingsOf(db, id)).description, "Archived note");
  });

  it("a numerically equal pass mark (80 vs 80.0) is not a change", async () => {
    const db = await createDatabase();
    const id = await readyCampaign(db);
    await publish(db, id);
    await asUser(db, ADMIN, `UPDATE public.campaigns SET minimum_quiz_score = 80.0 WHERE id = $1`, [id]);
    assert.equal(Number((await settingsOf(db, id)).minimum_quiz_score), 80);
  });

  it("legacy active and completed campaigns are outside the owner's freeze (published and archived only)", async () => {
    const db = await createDatabase();
    const id = randomUUID();
    await db.exec("SET session_replication_role = replica");
    await db.query(`INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline, status) VALUES ($1, $2, 'legacy', now(), now(), 'active')`, [id, COMPANY]);
    await db.exec("SET session_replication_role = origin");
    await asUser(db, ADMIN, setSql("minimum_quiz_score", 70), [id]);
    assert.equal(Number((await settingsOf(db, id)).minimum_quiz_score), 70);
  });
});

describe("existing behaviour is preserved", () => {
  it("10-11. creation, publication and archive keep working; publication still validates the draft's settings", async () => {
    const db = await createDatabase();
    const id = await readyCampaign(db);
    await asUser(db, ADMIN, `UPDATE public.campaigns SET required_scenario_completion = false WHERE id = $1`, [id]);
    const published = await publish(db, id);
    assert.equal(published.status, "published");
    assert.equal(published.missionsCreated, 2);
    assert.equal((await archive(db, id)).status, "archived");
    const blocked = await readyCampaign(db);
    await asUser(db, ADMIN, `UPDATE public.campaigns SET requires_final_assessment = true WHERE id = $1`, [blocked]);
    await assert.rejects(publish(db, blocked), /final_assessment_unsupported/);
  });

  it("a campaign can still not return to draft, and status changes stay lifecycle-only", async () => {
    const db = await createDatabase();
    const id = await readyCampaign(db);
    await publish(db, id);
    await archive(db, id);
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.campaigns SET status = 'draft' WHERE id = $1`, [id]), /campaign_status_transition_forbidden/);
  });

  it("12. employee visibility and tenant isolation are unchanged", async () => {
    const db = await createDatabase();
    const id = await readyCampaign(db);
    await publish(db, id);
    const read = async (user, sql) => (await asUser(db, user, sql, [id])).rows.length;
    assert.equal(await read(EMPLOYEE, `SELECT 1 FROM public.campaigns WHERE id = $1`), 1);
    assert.equal(await read(EMPLOYEE, `SELECT 1 FROM public.quiz_questions WHERE campaign_id = $1`), 0);
    assert.equal(await read(EMPLOYEE_B, `SELECT 1 FROM public.campaigns WHERE id = $1`), 0);
    const changed = await asUser(db, ADMIN_B, `UPDATE public.campaigns SET name = 'Hijacked' WHERE id = $1`, [id]);
    assert.equal(changed.affectedRows ?? 0, 0);
    await assert.rejects(asUser(db, EMPLOYEE, `UPDATE public.campaigns SET minimum_quiz_score = 1 WHERE id = $1`, [id]).then((r) => { if ((r.affectedRows ?? 0) === 0) throw new Error("no rows"); }), /no rows/);
  });

  it("13. evidence protections are unchanged", async () => {
    const db = await createDatabase();
    const id = await readyCampaign(db);
    await publish(db, id);
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.campaigns WHERE id = $1`, [id]), /campaign_delete_forbidden/);
    await assert.rejects(asUser(db, EMPLOYEE, `UPDATE public.daily_missions SET status = 'completed' WHERE campaign_id = $1`, [id]), /permission denied/);
    // One module, one quiz, one scenario: three missions (one per required activity).
    assert.equal(await count(db, `SELECT count(*) FROM public.daily_missions WHERE campaign_id = $1`, [id]), 3);
  });
});

describe("rollback 044", () => {
  it("removes only the freeze, changes no row, and 044 re-applies", async () => {
    const db = await createDatabase();
    const id = await readyCampaign(db);
    await publish(db, id);
    const before = await settingsOf(db, id);
    await db.exec(rollback044());
    assert.deepEqual(await settingsOf(db, id), before);
    assert.equal(await count(db, `SELECT count(*) FROM pg_trigger WHERE tgname = 'guard_campaign_assessment_freeze'`), 0);
    assert.equal(await count(db, `SELECT count(*) FROM pg_trigger WHERE tgname = 'guard_campaign_lifecycle'`), 1);
    await assert.rejects(db.exec(rollback044()), /rollback_044_refused: migration 044 is not installed/);
    await db.exec(migration044());
    await assert.rejects(asUser(db, ADMIN, setSql("minimum_quiz_score", 10), [id]), /campaign_assessment_locked/);
  });
});
