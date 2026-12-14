// Tests for migration 043 (campaign lifecycle, publication and mission creation, Stage R10.3-2D.4) and
// its rollback. Applies the real migration files 001-043 and the real 043 rollback to an in-process
// Postgres (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never
// connects to a Supabase project or any other database, and writes nothing to disk.
//
// AI content comes from the real worker completion (034), approval (038) and materialisation (042)
// functions; no provider runs.
//
// Test-only seams (each in its own throwaway database, never in a migration): a trigger that injects a
// failure into mission inserts, session_replication_role = replica inserts of legacy campaign states
// that 043 no longer allows (active, completed), and replaced function bodies for prerequisite checks.
//
// Limitation: PGlite is a single connection, so a publication racing a concurrent assignment (the
// campaign FOR UPDATE / FOR SHARE serialisation) cannot be exercised here; that needs a local
// PostgreSQL with two sessions.
//
// Run: node --test supabase/tests/campaign-lifecycle.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_043 = "043_campaign_lifecycle.sql";
const ROLLBACK_043 = "043_campaign_lifecycle.rollback.sql";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN = "a0000000-0000-4000-8000-00000000000a";
const ADMIN2 = "a0000000-0000-4000-8000-00000000000b";
const EMPLOYEE = "a0000000-0000-4000-8000-00000000000c";
const SUPER_A = "a0000000-0000-4000-8000-00000000000d";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000e";
const EMPLOYEE2 = "a0000000-0000-4000-8000-000000000010";
const EMPLOYEE3 = "a0000000-0000-4000-8000-000000000011";
const EMPLOYEE_B = "a0000000-0000-4000-8000-000000000012";
const POLICY = "b0000000-0000-4000-8000-00000000000a";

const CONTENT_TYPES = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];
const TEXT = "Section 1. Workers must wear protective equipment in every marked area of the site at all times.";
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const jsDigest = (jobId, hashByType) =>
  sha(`${jobId.toLowerCase()}\n${CONTENT_TYPES.map((type) => `${type}:${hashByType[type]}\n`).join("")}`);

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
const migration043 = () => readFileSync(new URL(MIGRATION_043, MIGRATIONS_DIR), "utf8");
const rollback043 = () => readFileSync(new URL(ROLLBACK_043, ROLLBACKS_DIR), "utf8");

async function createDatabase(through = "043") {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) {
    await db.exec(migrationSql(name));
    if (name.startsWith("001_")) {
      await db.exec(`
        INSERT INTO auth.users (id, email) SELECT u, u || '@example.test' FROM unnest(ARRAY['${[ADMIN, ADMIN2, EMPLOYEE, SUPER_A, ADMIN_B, EMPLOYEE2, EMPLOYEE3, EMPLOYEE_B].join("','")}']::uuid[]) u;
        INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A'), ('${COMPANY_B}', 'B');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN}', '${COMPANY}', 'admin@a.test', 'A', 'Admin', 'admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES
          ('${ADMIN2}', '${COMPANY}', 'admin2@a.test', 'A', 'Admin2', 'admin'),
          ('${SUPER_A}', '${COMPANY}', 'super@a.test', 'A', 'Super', 'super_admin'),
          ('${EMPLOYEE}', '${COMPANY}', 'e1@a.test', 'A', 'Employee', 'employee'),
          ('${EMPLOYEE2}', '${COMPANY}', 'e2@a.test', 'A', 'Employee2', 'employee'),
          ('${EMPLOYEE3}', '${COMPANY}', 'e3@a.test', 'A', 'Employee3', 'employee');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN_B}', '${COMPANY_B}', 'admin@b.test', 'B', 'Admin', 'admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${EMPLOYEE_B}', '${COMPANY_B}', 'e@b.test', 'B', 'Employee', 'employee');
        INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY}', '${COMPANY}', 'Policy');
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

/** Runs `sql` as `role` with `userId` as auth.uid(), in a transaction committed on success. */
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
    UPDATE public.profiles SET deactivated_at = now(), deactivated_by = '${ADMIN2}', deactivation_reason = 'other' WHERE id = '${profileId}';
    COMMIT;`);
}

const count = async (db, sql, params = []) => Number(Object.values((await db.query(sql, params)).rows[0])[0]);
const statusOf = async (db, campaignId) => (await db.query(`SELECT status, published_at FROM public.campaigns WHERE id = $1`, [campaignId])).rows[0];

// --- Campaign fixtures ---------------------------------------------------------------------------

/** A draft campaign (the only status a campaign can be created in). */
async function newCampaign(db, { company = COMPANY, policyId = null, patch = {} } = {}) {
  const id = randomUUID();
  const columns = { id, company_id: company, policy_id: policyId, name: "Campaign",
    official_deadline: "2027-01-31T00:00:00Z", learning_deadline: "2027-01-29T00:00:00Z", ...patch };
  const names = Object.keys(columns);
  await db.query(`INSERT INTO public.campaigns (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(columns));
  return id;
}

/** Manual content of every type (as an administrator would create it). */
async function addManualContent(db, campaignId, { modules = 2, quiz = 1, scenarios = 1, flashcards = 1 } = {}) {
  for (let i = 1; i <= modules; i += 1) {
    await db.query(`INSERT INTO public.learning_modules (campaign_id, title, content, estimated_minutes, order_index) VALUES ($1, $2, 'Lesson text', 5, $3)`, [campaignId, `Module ${i}`, i]);
  }
  for (let i = 1; i <= quiz; i += 1) {
    await db.query(`INSERT INTO public.quiz_questions (campaign_id, question, options, correct_answer) VALUES ($1, $2, '["Yes","No"]', 'Yes')`, [campaignId, `Question ${i}?`]);
  }
  for (let i = 1; i <= scenarios; i += 1) {
    await db.query(`INSERT INTO public.scenarios (campaign_id, title, situation, options, correct_response) VALUES ($1, $2, 'Situation', '["Act","Wait"]', 'Act')`, [campaignId, `Scenario ${i}`]);
  }
  for (let i = 1; i <= flashcards; i += 1) {
    await db.query(`INSERT INTO public.flashcards (campaign_id, front, back) VALUES ($1, 'Front', 'Back')`, [campaignId]);
  }
}

const assign = (db, campaignId, employeeId, actor = ADMIN) =>
  asUser(db, actor, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2) ON CONFLICT (campaign_id, employee_id) DO NOTHING`, [campaignId, employeeId]);

const call = async (db, fn, { actor = ADMIN, company = COMPANY, campaignId, role = "service_role" }) =>
  (await as(db, `SELECT public.${fn}($1, $2, $3) AS r`, [actor, company, campaignId], role)).rows[0].r;
const publish = (db, campaignId, options = {}) => call(db, "publish_campaign", { ...options, campaignId });
const archive = (db, campaignId, options = {}) => call(db, "archive_campaign", { ...options, campaignId });
const check = (db, campaignId, options = {}) => call(db, "check_campaign_publication", { ...options, campaignId });

const missionsOf = async (db, campaignId, employeeId) => (await db.query(
  `SELECT type, module_id, title, scheduled_date::text AS date, status, xp_reward FROM public.daily_missions WHERE campaign_id = $1 AND employee_id = $2 ORDER BY order_index, type`,
  [campaignId, employeeId])).rows;

const snapshot = async (db) => {
  const out = {};
  for (const table of ["campaigns", "learning_modules", "quiz_questions", "scenarios", "flashcards", "campaign_participants", "daily_missions", "audit_logs", "campaign_ai_packages"]) {
    out[table] = (await db.query(`SELECT to_jsonb(t) AS r FROM public.${table} t`)).rows.map((row) => JSON.stringify(row.r)).sort();
  }
  return out;
};

async function refused(db, factory, code) {
  const before = await snapshot(db);
  await assert.rejects(factory(), (error) => {
    assert.match(String(error.message), new RegExp(`^${code}$`));
    return true;
  });
  assert.deepEqual(await snapshot(db), before);
}

/** A draft campaign with valid manual content and two assigned employees (one later deactivated). */
async function readyCampaign(db, options = {}) {
  const campaignId = await newCampaign(db, options);
  await addManualContent(db, campaignId, options.content);
  await assign(db, campaignId, EMPLOYEE);
  await assign(db, campaignId, EMPLOYEE2);
  return campaignId;
}

// --- AI fixtures (real 034 completion, 038 approval, 042 materialisation) --------------------------

const ref = (documentId) => ({ sourceDocumentId: documentId, sourceSection: "Section 1", sourcePage: 1, sourceExcerpt: "Workers must wear protective equipment", sourceReference: "S1" });
async function approvedPackage(db) {
  const documentId = randomUUID();
  await db.query(`INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, processing_status, extracted_text, extraction_version, text_sha256, parser_versions)
    VALUES ($1, $2, $3, 'p.pdf', $4, 'ready', $5, 2, $6, '{"p":"1"}'::jsonb)`, [documentId, POLICY, COMPANY, `${COMPANY}/${POLICY}/${documentId}.pdf`, TEXT, sha(TEXT)]);
  const token = randomUUID();
  const jobId = (await db.query(`INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status, attempt_count, worker_token,
       claimed_at, lease_expires_at, generation_requested_at, source_text_sha256, source_extraction_version)
     VALUES ($1, $2, $3, $4, 'GENERATING', 1, $5, now(), now() + interval '10 minutes', now(), $6, 2) RETURNING id`, [COMPANY, POLICY, documentId, ADMIN, token, sha(TEXT)])).rows[0].id;
  const r = ref(documentId);
  const data = {
    summary: { shortSummary: "s", keyTakeaways: ["k"], importantWarnings: [] },
    analysis: { title: "a", summary: "s", topics: ["t"], learningObjectives: ["o"], keyRules: ["k"] },
    learning_objectives: ["o"],
    lessons: [{ id: "l1", title: "AI lesson", description: "d", content: "AI lesson text", estimatedMinutes: 8, learningObjectives: ["o"], order: 1, sourceReferences: [r], status: "AI_GENERATED" }],
    quiz_questions: [{ id: "q1", question: "AI question?", options: ["A", "B"], correctAnswer: "B", explanation: "e", difficulty: "Easy", xpReward: 10, sourceReference: r, status: "AI_GENERATED" }],
    scenarios: [{ id: "s1", title: "AI scenario", situation: "x", options: ["A", "B"], correctResponse: "A", explanation: "e", learningObjective: "o", sourceReference: r, xpReward: 20, status: "AI_GENERATED" }],
    flashcards: [{ id: "f1", front: "AI-FLASHCARD-FRONT", back: "AI back", category: "c", difficulty: "Easy", sourceReference: r, status: "AI_GENERATED" }],
    key_rules: [{ id: "k1", rule: "r", category: "c", sourceReference: r, status: "AI_GENERATED" }],
    grounding: { grounded: true, confidence: 0.92, issues: [], sourceReferences: [r] },
  };
  const contents = CONTENT_TYPES.map((type) => ({ content_type: type, content: { version: 1, generated_at: "2026-11-22T08:00:00.000Z", prompt_version: "1.3", source_text_sha256: sha(TEXT), source_extraction_version: 2, data: data[type] } }));
  await as(db, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb)`, [jobId, token, JSON.stringify(contents)]);
  const rows = (await db.query(`SELECT content_type, content_sha256 FROM public.generated_content WHERE job_id = $1`, [jobId])).rows;
  const digest = jsDigest(jobId, Object.fromEntries(rows.map((row) => [row.content_type, row.content_sha256])));
  await as(db, `SELECT public.review_ai_generation_package($1, $2, 'approve', $3, NULL, NULL, NULL, $4)`, [jobId, ADMIN, digest, randomUUID()]);
  return jobId;
}
async function aiCampaign(db) {
  const jobId = await approvedPackage(db);
  const campaignId = await newCampaign(db);
  await as(db, `SELECT public.materialize_ai_generation_package($1, $2, $3, $4)`, [ADMIN, COMPANY, jobId, campaignId]);
  return { campaignId, jobId };
}

const readAs = async (db, userId, sql, params = []) => (await asUser(db, userId, sql, params)).rows;

// -------------------------------------------------------------------------------------------------

describe("migration 043: files, prerequisites and privileges", () => {
  it("follows migration 042, with a rollback", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.equal(prefixes.indexOf("043"), prefixes.indexOf("042") + 1);
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_043));
  });

  it("refuses without migration 042, or with an altered 042 guard", async () => {
    const without = await createDatabase("041");
    await assert.rejects(without.exec(migration043()), /migration_043_refused: migration 042 is missing or is not the accepted implementation/);

    const altered = await createDatabase("042");
    await altered.exec(`CREATE OR REPLACE FUNCTION public.guard_ai_materialized_content() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$ BEGIN RETURN new; END; $$`);
    await assert.rejects(altered.exec(migration043()), /migration_043_refused: migration 042 is missing or is not the accepted implementation/);
  });

  it("refuses when the 024 boundary is weakened or duplicate activities exist", async () => {
    const weakened = await createDatabase("042");
    await weakened.exec(`GRANT INSERT ON public.daily_missions TO authenticated`);
    await assert.rejects(weakened.exec(migration043()), /migration_043_refused: the migration 024 evidence write boundary is not installed/);

    const duplicates = await createDatabase("042");
    const campaignId = randomUUID();
    await duplicates.query(`INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline) VALUES ($1, $2, 'c', now(), now())`, [campaignId, COMPANY]);
    await duplicates.query(`INSERT INTO public.daily_missions (campaign_id, employee_id, scheduled_date, type, title) VALUES ($1, $2, '2026-01-01', 'quiz', 'q'), ($1, $2, '2026-01-02', 'quiz', 'q')`, [campaignId, EMPLOYEE]);
    await assert.rejects(duplicates.exec(migration043()), /migration_043_refused: duplicate daily missions exist for one activity/);
    assert.equal(await count(duplicates, `SELECT count(*) FROM public.daily_missions`), 2);
  });

  it("cannot be applied twice", async () => {
    const db = await createDatabase();
    await assert.rejects(db.exec(migration043()), /migration_043_refused: an object of migration 043 already exists/);
  });

  it("the lifecycle functions are SECURITY DEFINER, service_role only; the rest is internal", async () => {
    const db = await createDatabase();
    const grants = async (signature) => (await db.query(`SELECT p.prosecdef AS d,
        (SELECT string_agg(CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type, ',' ORDER BY 1)
           FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS g FROM pg_proc p WHERE p.oid = to_regprocedure($1)`, [signature])).rows[0];
    for (const fn of ["publish_campaign", "archive_campaign", "check_campaign_publication"]) {
      assert.deepEqual(await grants(`public.${fn}(uuid, uuid, uuid)`), { d: true, g: "service_role:EXECUTE" }, fn);
    }
    for (const fn of ["campaign_publication_issues(uuid)", "campaign_company_local_date(uuid)", "create_campaign_participant_missions(uuid, uuid)",
      "guard_campaign_lifecycle()", "guard_campaign_delete()", "guard_campaign_content_evidence()", "guard_campaign_participant_insert()", "create_missions_for_new_participant()"]) {
      assert.equal((await grants(`public.${fn}`)).g, null, fn);
    }
    const campaignId = await readyCampaign(db);
    for (const role of ["anon", "authenticated"]) {
      await assert.rejects(publish(db, campaignId, { role }), /permission denied for function publish_campaign/);
      await assert.rejects(archive(db, campaignId, { role }), /permission denied for function archive_campaign/);
    }
  });

  it("leaves migrations 038-042 byte-identical", async () => {
    const db = await createDatabase();
    const md5 = async (signature) => (await db.query(`SELECT md5(replace(prosrc, chr(13), '')) AS m FROM pg_proc WHERE oid = to_regprocedure($1)`, [signature])).rows[0].m;
    assert.equal(await md5("public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)"), "46d83941f48ec3780c440bc24ee0194b");
    assert.equal(await md5("public.is_campaign_participant(uuid)"), "cfb462b07dee8c3362609fb99d41e272");
    assert.equal(await md5("public.admit_ai_generation_job(uuid, uuid, uuid, uuid, uuid, boolean, text, smallint)"), "ee682d7a07ac0431c38b832a5edac2ea");
    assert.equal(await md5("public.materialize_ai_generation_package(uuid, uuid, uuid, uuid)"), "9c1d9e4273a599b34170019e84b2993d");
  });
});

describe("publication", () => {
  it("1/16/17. a valid draft publishes atomically: modules published, missions for active participants only, one audit event", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await assign(db, campaignId, EMPLOYEE3);
    await deactivate(db, EMPLOYEE3);
    const result = await publish(db, campaignId);
    assert.equal(result.status, "published");
    assert.equal(result.alreadyPublished, false);
    assert.equal(result.missionsCreated, 8);
    assert.equal(result.participantsWithMissions, 2);
    assert.equal(result.participantsSkipped, 1);

    const campaign = await statusOf(db, campaignId);
    assert.equal(campaign.status, "published");
    assert.ok(campaign.published_at instanceof Date);
    assert.equal(await count(db, `SELECT count(*) FROM public.learning_modules WHERE campaign_id = $1 AND status = 'published'`, [campaignId]), 2);

    const today = (await db.query(`SELECT (now() AT TIME ZONE 'UTC')::date::text AS d`)).rows[0].d;
    const missions = await missionsOf(db, campaignId, EMPLOYEE);
    assert.deepEqual(missions.map((m) => [m.type, m.title, m.date, m.status, m.xp_reward, m.module_id === null]), [
      ["lesson", "Module 1", today, "scheduled", 0, false],
      ["lesson", "Module 2", today, "scheduled", 0, false],
      ["quiz", "Knowledge check", today, "scheduled", 0, true],
      ["scenario", "Scenario practice", today, "scheduled", 0, true],
    ]);
    assert.equal((await missionsOf(db, campaignId, EMPLOYEE3)).length, 0);
    const events = (await db.query(`SELECT action, user_id, metadata FROM public.audit_logs WHERE entity_type = 'campaign' AND entity_id = $1`, [campaignId])).rows;
    assert.deepEqual(events, [{ action: "Campaign Published", user_id: ADMIN, metadata: { participantsWithMissions: 2, participantsSkipped: 1, missionsCreated: 8 } }]);
  });

  it("the start date is company-local (companies.timezone), falling back to UTC", async () => {
    const db = await createDatabase();
    await db.query(`UPDATE public.companies SET timezone = 'Pacific/Kiritimati' WHERE id = $1`, [COMPANY]);
    const campaignId = await readyCampaign(db);
    await publish(db, campaignId);
    const expected = (await db.query(`SELECT (now() AT TIME ZONE 'Pacific/Kiritimati')::date::text AS d`)).rows[0].d;
    assert.ok((await missionsOf(db, campaignId, EMPLOYEE)).every((m) => m.date === expected));

    await db.query(`UPDATE public.companies SET timezone = 'Not/AZone' WHERE id = $1`, [COMPANY]);
    const other = await readyCampaign(db);
    await publish(db, other);
    const utc = (await db.query(`SELECT (now() AT TIME ZONE 'UTC')::date::text AS d`)).rows[0].d;
    assert.ok((await missionsOf(db, other, EMPLOYEE)).every((m) => m.date === utc));
  });

  it("2-4. only an active administrator of the campaign's company may publish", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await refused(db, () => publish(db, campaignId, { actor: EMPLOYEE }), "forbidden");
    await refused(db, () => publish(db, campaignId, { actor: ADMIN_B }), "forbidden");
    await refused(db, () => publish(db, campaignId, { actor: ADMIN_B, company: COMPANY_B }), "campaign_not_found");
    await refused(db, () => publish(db, randomUUID()), "campaign_not_found");
    await deactivate(db, ADMIN2);
    await refused(db, () => publish(db, campaignId, { actor: ADMIN2 }), "forbidden");
    assert.equal((await publish(db, campaignId, { actor: SUPER_A })).status, "published");
  });

  it("5/18. publishing again answers alreadyPublished and writes nothing; missions are never duplicated", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await publish(db, campaignId);
    const before = await snapshot(db);
    const again = await publish(db, campaignId);
    assert.equal(again.alreadyPublished, true);
    assert.equal(again.missionsCreated, 0);
    assert.deepEqual(await snapshot(db), before);
    // The internal creation is idempotent, and the activity index refuses a second copy (NULL module too).
    assert.equal((await db.query(`SELECT public.create_campaign_participant_missions($1, $2) AS n`, [campaignId, EMPLOYEE])).rows[0].n, 0);
    await assert.rejects(db.query(`INSERT INTO public.daily_missions (campaign_id, employee_id, scheduled_date, type, title) VALUES ($1, $2, '2030-01-01', 'quiz', 'Another quiz')`, [campaignId, EMPLOYEE]), /idx_daily_missions_activity/);
  });

  it("6/22. an archived campaign can never be published again", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await publish(db, campaignId);
    await archive(db, campaignId);
    await refused(db, () => publish(db, campaignId), "campaign_archived");
  });

  it("legacy active and completed campaigns cannot be published", async () => {
    const db = await createDatabase();
    for (const status of ["active", "completed"]) {
      const campaignId = randomUUID();
      await db.exec("SET session_replication_role = replica");
      await db.query(`INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline, status) VALUES ($1, $2, 'legacy', now(), now(), $3)`, [campaignId, COMPANY, status]);
      await db.exec("SET session_replication_role = origin");
      await refused(db, () => publish(db, campaignId), "campaign_not_draft");
      await refused(db, () => archive(db, campaignId), "campaign_not_published");
    }
  });

  it("19. a failure while creating missions rolls the whole publication back", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await db.exec(`CREATE FUNCTION public.test_fail_mission() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF new.type = 'scenario' THEN RAISE EXCEPTION 'injected_failure'; END IF; RETURN new; END; $$;
      CREATE TRIGGER test_fail_mission BEFORE INSERT ON public.daily_missions FOR EACH ROW EXECUTE FUNCTION public.test_fail_mission();`);
    await refused(db, () => publish(db, campaignId), "injected_failure");
    assert.equal((await statusOf(db, campaignId)).status, "draft");
    assert.equal(await count(db, `SELECT count(*) FROM public.learning_modules WHERE campaign_id = $1 AND status = 'draft'`, [campaignId]), 2);
    assert.equal(await count(db, `SELECT count(*) FROM public.daily_missions`), 0);
  });
});

describe("publication validation (each refusal changes nothing)", () => {
  async function draftWith(db, content, patch = {}) {
    const campaignId = await newCampaign(db, { patch });
    await addManualContent(db, campaignId, content);
    return campaignId;
  }

  it("10-12. required lessons, quiz questions and scenarios must exist (the quiz requirement defaults to true)", async () => {
    const db = await createDatabase();
    const noLessons = await draftWith(db, { modules: 0 });
    await refused(db, () => publish(db, noLessons), "lessons_missing");
    const noQuiz = await draftWith(db, { quiz: 0 });
    await refused(db, () => publish(db, noQuiz), "quiz_questions_missing");
    const noScenarios = await draftWith(db, { scenarios: 0 });
    await refused(db, () => publish(db, noScenarios), "scenarios_missing");
    const empty = await newCampaign(db);
    await refused(db, () => publish(db, empty), "campaign_content_missing");
  });

  it("13. a content type the campaign does not require does not block publication (and gets no mission)", async () => {
    const db = await createDatabase();
    const campaignId = await draftWith(db, { scenarios: 0, flashcards: 0 }, { required_scenario_completion: false });
    await assign(db, campaignId, EMPLOYEE);
    assert.equal((await publish(db, campaignId)).missionsCreated, 3);
    assert.deepEqual((await missionsOf(db, campaignId, EMPLOYEE)).map((m) => m.type), ["lesson", "lesson", "quiz"]);

    const quizOptional = await draftWith(db, { quiz: 1 }, { required_quiz_completion: false });
    await assign(db, quizOptional, EMPLOYEE);
    await publish(db, quizOptional);
    assert.deepEqual((await missionsOf(db, quizOptional, EMPLOYEE)).map((m) => m.type), ["lesson", "lesson", "scenario"]);
  });

  it("content employees would receive must be valid: lessons, quiz answers, scenario responses, flashcards", async () => {
    const db = await createDatabase();
    const noContent = await draftWith(db, {});
    await db.query(`INSERT INTO public.learning_modules (campaign_id, title) VALUES ($1, 'Empty module')`, [noContent]);
    await refused(db, () => publish(db, noContent), "lesson_invalid");

    const badQuiz = await draftWith(db, {});
    await db.query(`INSERT INTO public.quiz_questions (campaign_id, question, options, correct_answer) VALUES ($1, 'Q?', '["A","B"]', 'C')`, [badQuiz]);
    await refused(db, () => publish(db, badQuiz), "quiz_question_invalid");

    const badScenario = await draftWith(db, {});
    await db.query(`INSERT INTO public.scenarios (campaign_id, title, situation, options, correct_response) VALUES ($1, 'S', 'x', '["Only one"]', 'Only one')`, [badScenario]);
    await refused(db, () => publish(db, badScenario), "scenario_invalid");

    const badCard = await draftWith(db, {});
    await db.query(`INSERT INTO public.flashcards (campaign_id, front, back) VALUES ($1, '  ', 'b')`, [badCard]);
    await refused(db, () => publish(db, badCard), "flashcard_invalid");

    // Archived and inactive rows are not delivered, so they do not block.
    const archivedBad = await draftWith(db, {});
    await db.query(`INSERT INTO public.quiz_questions (campaign_id, question, options, correct_answer, status) VALUES ($1, 'Q?', '["A","B"]', 'C', 'archived')`, [archivedBad]);
    assert.equal((await publish(db, archivedBad)).status, "published");
  });

  it("14. requirements that cannot be satisfied or are out of range are refused", async () => {
    const db = await createDatabase();
    const finalAssessment = await draftWith(db, {}, { requires_final_assessment: true });
    await refused(db, () => publish(db, finalAssessment), "final_assessment_unsupported");
    const badScore = await draftWith(db, {}, { minimum_quiz_score: 120 });
    await refused(db, () => publish(db, badScore), "requirements_invalid");
    const badExpiry = await draftWith(db, {}, { certificate_expiry_days: 0 });
    await refused(db, () => publish(db, badExpiry), "requirements_invalid");
  });

  it("15. deadlines must be internally consistent (no new deadline rule)", async () => {
    const db = await createDatabase();
    const inverted = await draftWith(db, {}, { learning_deadline: "2027-02-05T00:00:00Z" });
    await refused(db, () => publish(db, inverted), "deadline_invalid");
    // A past deadline is not a new rule here: it publishes.
    const past = await draftWith(db, {}, { official_deadline: "2020-01-31T00:00:00Z", learning_deadline: "2020-01-29T00:00:00Z" });
    assert.equal((await publish(db, past)).status, "published");
  });

  it("the campaign's policy must be the company's own and not archived", async () => {
    const db = await createDatabase();
    const archivedPolicy = randomUUID();
    await db.query(`INSERT INTO public.policies (id, company_id, title, status) VALUES ($1, $2, 'Old', 'archived')`, [archivedPolicy, COMPANY]);
    const campaignId = await draftWith(db, {});
    await db.query(`UPDATE public.campaigns SET policy_id = $2 WHERE id = $1`, [campaignId, archivedPolicy]);
    await refused(db, () => publish(db, campaignId), "policy_archived");
  });

  it("check_campaign_publication reports every issue without writing, for the company's administrators only", async () => {
    const db = await createDatabase();
    const campaignId = await draftWith(db, { modules: 0, quiz: 0 }, { requires_final_assessment: true });
    const before = await snapshot(db);
    const result = await check(db, campaignId);
    assert.equal(result.publishable, false);
    assert.equal(result.archivable, false);
    assert.deepEqual(result.issues, ["lessons_missing", "quiz_questions_missing", "final_assessment_unsupported"]);
    assert.deepEqual(await snapshot(db), before);
    await assert.rejects(check(db, campaignId, { actor: EMPLOYEE }), /forbidden/);
    await assert.rejects(check(db, campaignId, { actor: ADMIN_B, company: COMPANY_B }), /campaign_not_found/);

    const ready = await readyCampaign(db);
    assert.deepEqual((await check(db, ready)), { campaignId: ready, status: "draft", publishedAt: null, publishable: true, archivable: false, issues: [] });
    await publish(db, ready);
    const published = await check(db, ready);
    assert.equal(published.status, "published");
    assert.equal(published.archivable, true);
    assert.equal(published.publishable, false);
  });
});

describe("status-transition guard", () => {
  it("7-8. direct status updates cannot publish or archive, for administrators, service_role or the owner", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.campaigns SET status = 'published', published_at = now() WHERE id = $1`, [campaignId]), /campaign_status_transition_forbidden/);
    await assert.rejects(as(db, `UPDATE public.campaigns SET status = 'published', published_at = now() WHERE id = $1`, [campaignId]), /campaign_status_transition_forbidden/);
    await assert.rejects(db.query(`UPDATE public.campaigns SET status = 'published' WHERE id = $1`, [campaignId]), /campaign_status_transition_forbidden/);
    await publish(db, campaignId);
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.campaigns SET status = 'archived' WHERE id = $1`, [campaignId]), /campaign_status_transition_forbidden/);
    await assert.rejects(db.query(`UPDATE public.campaigns SET published_at = now() - interval '1 day' WHERE id = $1`, [campaignId]), /campaign_status_transition_forbidden/);
    assert.equal((await statusOf(db, campaignId)).status, "published");
  });

  it("9. unsupported transitions are refused even with the lifecycle marker", async () => {
    const db = await createDatabase();
    const draft = await readyCampaign(db);
    const published = await readyCampaign(db);
    await publish(db, published);
    const archived = await readyCampaign(db);
    await publish(db, archived);
    await archive(db, archived);
    const attempt = (id, set) => db.exec(`BEGIN; SELECT set_config('safetyxp.campaign_lifecycle', '${id}', true); UPDATE public.campaigns SET ${set} WHERE id = '${id}'; COMMIT;`);
    for (const [id, set] of [
      [draft, "status = 'active'"], [draft, "status = 'completed'"], [draft, "status = 'archived'"],
      [published, "status = 'draft'"], [published, "status = 'completed'"],
      [archived, "status = 'published'"], [archived, "status = 'draft'"],
      // A permitted transition plus an unrelated field change is refused too.
      [draft, "status = 'published', published_at = now(), name = 'Renamed'"],
      [draft, "status = 'published', published_at = now(), required_quiz_completion = false"],
    ]) {
      await assert.rejects(attempt(id, set), /campaign_status_transition_forbidden|ai_campaign_locked/, set);
      await db.exec("ROLLBACK");
    }
    // The marker of another campaign does not authorise this one.
    await assert.rejects(db.exec(`BEGIN; SELECT set_config('safetyxp.campaign_lifecycle', '${published}', true); UPDATE public.campaigns SET status = 'published', published_at = now() WHERE id = '${draft}'; COMMIT;`), /campaign_status_transition_forbidden/);
    await db.exec("ROLLBACK");
    assert.deepEqual([(await statusOf(db, draft)).status, (await statusOf(db, published)).status, (await statusOf(db, archived)).status], ["draft", "published", "archived"]);
  });

  it("a campaign can only be created as draft", async () => {
    const db = await createDatabase();
    for (const status of ["published", "active", "completed", "archived"]) {
      await assert.rejects(asUser(db, ADMIN, `INSERT INTO public.campaigns (company_id, name, official_deadline, learning_deadline, status) VALUES ($1, 'x', now(), now(), $2)`, [COMPANY, status]), /campaign_status_transition_forbidden/);
    }
    await assert.rejects(db.query(`INSERT INTO public.campaigns (company_id, name, official_deadline, learning_deadline, published_at) VALUES ($1, 'x', now(), now(), now())`, [COMPANY]), /campaign_status_transition_forbidden/);
  });

  it("other campaign fields stay editable by administrators, in draft and after publication", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await asUser(db, ADMIN, `UPDATE public.campaigns SET name = 'Draft rename' WHERE id = $1`, [campaignId]);
    await publish(db, campaignId);
    await asUser(db, ADMIN, `UPDATE public.campaigns SET name = 'Live rename', description = 'd' WHERE id = $1`, [campaignId]);
    assert.equal((await db.query(`SELECT name FROM public.campaigns WHERE id = $1`, [campaignId])).rows[0].name, "Live rename");
  });
});

describe("archive and evidence protection", () => {
  it("20. archiving a published campaign preserves participants, missions, content, answers and certificates", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await publish(db, campaignId);
    const quizId = (await db.query(`SELECT id FROM public.quiz_questions WHERE campaign_id = $1`, [campaignId])).rows[0].id;
    await as(db, `INSERT INTO public.quiz_answers (company_id, employee_id, campaign_id, quiz_question_id, selected_answer) VALUES ($1, $2, $3, $4, 'Yes')`, [COMPANY, EMPLOYEE, campaignId, quizId]);
    await as(db, `INSERT INTO public.certificates (company_id, employee_id, campaign_id, certificate_number, verification_code, status) VALUES ($1, $2, $3, 'N-1', 'V-1', 'issued')`, [COMPANY, EMPLOYEE, campaignId]);
    const evidence = async () => [
      await count(db, `SELECT count(*) FROM public.campaign_participants WHERE campaign_id = $1`, [campaignId]),
      await count(db, `SELECT count(*) FROM public.daily_missions WHERE campaign_id = $1`, [campaignId]),
      await count(db, `SELECT count(*) FROM public.quiz_answers WHERE campaign_id = $1`, [campaignId]),
      await count(db, `SELECT count(*) FROM public.certificates WHERE campaign_id = $1`, [campaignId]),
      await count(db, `SELECT count(*) FROM public.learning_modules WHERE campaign_id = $1`, [campaignId]),
    ];
    const before = await evidence();
    const result = await archive(db, campaignId);
    assert.deepEqual(result, { campaignId, status: "archived", alreadyArchived: false });
    assert.deepEqual(await evidence(), before);
    const campaign = await statusOf(db, campaignId);
    assert.equal(campaign.status, "archived");
    assert.ok(campaign.published_at instanceof Date);
    assert.equal((await archive(db, campaignId)).alreadyArchived, true);
    assert.equal(await count(db, `SELECT count(*) FROM public.audit_logs WHERE entity_id = $1 AND action = 'Campaign Archived'`, [campaignId]), 1);
  });

  it("21. a draft campaign cannot be archived; archiving needs an active administrator of the company", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await refused(db, () => archive(db, campaignId), "campaign_not_published");
    await publish(db, campaignId);
    await refused(db, () => archive(db, campaignId, { actor: EMPLOYEE }), "forbidden");
    await refused(db, () => archive(db, campaignId, { actor: ADMIN_B, company: COMPANY_B }), "campaign_not_found");
  });

  it("23. published and archived campaigns cannot be deleted, by anyone", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await publish(db, campaignId);
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.campaigns WHERE id = $1`, [campaignId]), /campaign_delete_forbidden/);
    await assert.rejects(as(db, `DELETE FROM public.campaigns WHERE id = $1`, [campaignId]), /campaign_delete_forbidden/);
    await archive(db, campaignId);
    await assert.rejects(db.query(`DELETE FROM public.campaigns WHERE id = $1`, [campaignId]), /campaign_delete_forbidden/);
    assert.equal(await count(db, `SELECT count(*) FROM public.daily_missions WHERE campaign_id = $1`, [campaignId]), 8);
  });

  it("24. a draft campaign with any training evidence cannot be deleted", async () => {
    const db = await createDatabase();
    const withCertificate = await newCampaign(db);
    await as(db, `INSERT INTO public.certificates (company_id, employee_id, campaign_id, certificate_number, verification_code, status) VALUES ($1, $2, $3, 'N-2', 'V-2', 'issued')`, [COMPANY, EMPLOYEE, withCertificate]);
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.campaigns WHERE id = $1`, [withCertificate]), /campaign_delete_forbidden/);

    const withMission = await newCampaign(db);
    await as(db, `INSERT INTO public.daily_missions (campaign_id, employee_id, scheduled_date, type, title) VALUES ($1, $2, '2026-01-01', 'lesson', 'm')`, [withMission, EMPLOYEE]);
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.campaigns WHERE id = $1`, [withMission]), /campaign_delete_forbidden/);
  });

  it("25. a campaign holding an AI package cannot be deleted, even as a draft", async () => {
    const db = await createDatabase();
    const { campaignId } = await aiCampaign(db);
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.campaigns WHERE id = $1`, [campaignId]), /campaign_delete_forbidden/);
    await assert.rejects(as(db, `DELETE FROM public.campaigns WHERE id = $1`, [campaignId]), /campaign_delete_forbidden/);
    assert.equal(await count(db, `SELECT count(*) FROM public.campaign_ai_packages WHERE campaign_id = $1`, [campaignId]), 1);
  });

  it("26. manual workflows keep working; only evidence-bearing content is protected from deletion", async () => {
    const db = await createDatabase();
    // A draft manual campaign without evidence can still be deleted, with its content and assignments.
    const disposable = await readyCampaign(db);
    await asUser(db, ADMIN, `DELETE FROM public.campaigns WHERE id = $1`, [disposable]);
    assert.equal(await count(db, `SELECT count(*) FROM public.campaigns WHERE id = $1`, [disposable]), 0);

    const campaignId = await readyCampaign(db);
    await publish(db, campaignId);
    // Manual content of a published campaign stays editable; new manual content can be added.
    const moduleId = (await db.query(`SELECT id FROM public.learning_modules WHERE campaign_id = $1 ORDER BY order_index LIMIT 1`, [campaignId])).rows[0].id;
    await asUser(db, ADMIN, `UPDATE public.learning_modules SET title = 'Edited manual' WHERE id = $1`, [moduleId]);
    await asUser(db, ADMIN, `INSERT INTO public.flashcards (campaign_id, front, back) VALUES ($1, 'New', 'Card')`, [campaignId]);
    const extra = (await asUser(db, ADMIN, `INSERT INTO public.learning_modules (campaign_id, title, content) VALUES ($1, 'Extra', 'x') RETURNING id`, [campaignId])).rows[0].id;
    await asUser(db, ADMIN, `DELETE FROM public.learning_modules WHERE id = $1`, [extra]);
    // ...but a module with missions, a question with answers and a scenario with answers cannot be deleted.
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.learning_modules WHERE id = $1`, [moduleId]), /content_has_evidence/);
    const quizId = (await db.query(`SELECT id FROM public.quiz_questions WHERE campaign_id = $1`, [campaignId])).rows[0].id;
    const scenarioId = (await db.query(`SELECT id FROM public.scenarios WHERE campaign_id = $1`, [campaignId])).rows[0].id;
    await as(db, `INSERT INTO public.quiz_answers (company_id, employee_id, campaign_id, quiz_question_id, selected_answer) VALUES ($1, $2, $3, $4, 'Yes')`, [COMPANY, EMPLOYEE, campaignId, quizId]);
    await as(db, `INSERT INTO public.scenario_answers (company_id, employee_id, campaign_id, scenario_id, selected_response) VALUES ($1, $2, $3, $4, 'Act')`, [COMPANY, EMPLOYEE, campaignId, scenarioId]);
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.quiz_questions WHERE id = $1`, [quizId]), /content_has_evidence/);
    await assert.rejects(as(db, `DELETE FROM public.scenarios WHERE id = $1`, [scenarioId]), /content_has_evidence/);
    assert.equal(await count(db, `SELECT count(*) FROM public.quiz_answers WHERE quiz_question_id = $1`, [quizId]), 1);
  });

  it("27. AI content becomes immutable at publication; its modules are published through the lifecycle marker", async () => {
    const db = await createDatabase();
    const { campaignId } = await aiCampaign(db);
    await assign(db, campaignId, EMPLOYEE);
    await publish(db, campaignId);
    const aiModule = (await db.query(`SELECT id, status FROM public.learning_modules WHERE campaign_id = $1 AND source_generated_content_id IS NOT NULL`, [campaignId])).rows[0];
    assert.equal(aiModule.status, "published");
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.learning_modules SET title = 'Edited' WHERE id = $1`, [aiModule.id]), /ai_content_locked/);
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.flashcards WHERE campaign_id = $1`, [campaignId]), /ai_content_locked/);
    assert.deepEqual((await missionsOf(db, campaignId, EMPLOYEE)).map((m) => m.type), ["lesson", "quiz", "scenario"]);
  });
});

describe("assignment after publication", () => {
  it("assignment to a draft creates the participant only; publication then creates the missions", async () => {
    const db = await createDatabase();
    const campaignId = await newCampaign(db);
    await addManualContent(db, campaignId);
    await assign(db, campaignId, EMPLOYEE);
    assert.equal(await count(db, `SELECT count(*) FROM public.daily_missions`), 0);
    await publish(db, campaignId);
    assert.equal((await missionsOf(db, campaignId, EMPLOYEE)).length, 4);
  });

  it("assignment to a published campaign creates the missions in the same statement", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await publish(db, campaignId);
    await assign(db, campaignId, EMPLOYEE3);
    assert.deepEqual((await missionsOf(db, campaignId, EMPLOYEE3)).map((m) => m.type), ["lesson", "lesson", "quiz", "scenario"]);
  });

  it("repeated assignment is a no-op: no second participant and no duplicate missions", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await publish(db, campaignId);
    const before = await snapshot(db);
    await assign(db, campaignId, EMPLOYEE);
    await assign(db, campaignId, EMPLOYEE);
    assert.deepEqual(await snapshot(db), before);
  });

  it("deactivated, foreign-company and non-employee profiles are refused, for every role", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await publish(db, campaignId);
    await deactivate(db, EMPLOYEE3);
    await refused(db, () => assign(db, campaignId, EMPLOYEE3), "participant_ineligible");
    await refused(db, () => as(db, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [campaignId, EMPLOYEE3]), "participant_ineligible");
    await refused(db, () => as(db, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [campaignId, EMPLOYEE_B]), "participant_ineligible");
    await refused(db, () => as(db, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [campaignId, ADMIN2]), "participant_ineligible");
    // For an administrator's RLS session the 024 policy refuses a foreign employee before the trigger.
    await assert.rejects(assign(db, campaignId, EMPLOYEE_B), /row-level security|participant_ineligible/);
  });

  it("an archived campaign accepts no new participants", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await publish(db, campaignId);
    await archive(db, campaignId);
    await refused(db, () => assign(db, campaignId, EMPLOYEE3), "campaign_not_assignable");
  });

  it("a failure while creating the new participant's missions rolls the assignment back", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await publish(db, campaignId);
    await db.exec(`CREATE FUNCTION public.test_fail_mission() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected_failure'; END; $$;
      CREATE TRIGGER test_fail_mission BEFORE INSERT ON public.daily_missions FOR EACH ROW EXECUTE FUNCTION public.test_fail_mission();`);
    await refused(db, () => assign(db, campaignId, EMPLOYEE3), "injected_failure");
    assert.equal(await count(db, `SELECT count(*) FROM public.campaign_participants WHERE employee_id = $1`, [EMPLOYEE3]), 0);
  });
});

describe("employee visibility and flashcard safety (28-30)", () => {
  it("28. a draft campaign's active AI flashcards and published-status modules are invisible to an assigned employee", async () => {
    const db = await createDatabase();
    const { campaignId } = await aiCampaign(db);
    await assign(db, campaignId, EMPLOYEE);
    await db.query(`UPDATE public.learning_modules SET status = 'published' WHERE campaign_id = $1`, [campaignId]);
    assert.equal(await count(db, `SELECT count(*) FROM public.flashcards WHERE campaign_id = $1 AND status = 'active'`, [campaignId]), 1);
    for (const table of ["flashcards", "learning_modules", "quiz_questions", "scenarios", "daily_missions"]) {
      assert.equal((await readAs(db, EMPLOYEE, `SELECT 1 FROM public.${table} WHERE campaign_id = $1`, [campaignId])).length, 0, table);
    }
    assert.equal((await readAs(db, EMPLOYEE, `SELECT 1 FROM public.campaigns WHERE id = $1`, [campaignId])).length, 0);
  });

  it("29. after publication only an active participant of the company reads the campaign's modules, flashcards and own missions", async () => {
    const db = await createDatabase();
    const { campaignId } = await aiCampaign(db);
    await assign(db, campaignId, EMPLOYEE);
    await assign(db, campaignId, EMPLOYEE2);
    await publish(db, campaignId);
    await deactivate(db, EMPLOYEE2);

    assert.equal((await readAs(db, EMPLOYEE, `SELECT front FROM public.flashcards WHERE campaign_id = $1`, [campaignId]))[0].front, "AI-FLASHCARD-FRONT");
    assert.equal((await readAs(db, EMPLOYEE, `SELECT 1 FROM public.learning_modules WHERE campaign_id = $1`, [campaignId])).length, 1);
    assert.equal((await readAs(db, EMPLOYEE, `SELECT 1 FROM public.daily_missions WHERE campaign_id = $1`, [campaignId])).length, 3);
    // Assessment items and their answers stay unreadable to employees (040: a server-side projection, later).
    assert.equal((await readAs(db, EMPLOYEE, `SELECT 1 FROM public.quiz_questions WHERE campaign_id = $1`, [campaignId])).length, 0);
    assert.equal((await readAs(db, EMPLOYEE, `SELECT 1 FROM public.scenarios WHERE campaign_id = $1`, [campaignId])).length, 0);
    for (const outsider of [EMPLOYEE3, EMPLOYEE_B, EMPLOYEE2]) {
      assert.equal((await readAs(db, outsider, `SELECT 1 FROM public.flashcards WHERE campaign_id = $1`, [campaignId])).length, 0, outsider);
      assert.equal((await readAs(db, outsider, `SELECT 1 FROM public.daily_missions WHERE campaign_id = $1`, [campaignId])).length, 0, outsider);
    }
    // Another participant's missions are not readable.
    await assign(db, campaignId, EMPLOYEE3);
    assert.equal((await readAs(db, EMPLOYEE, `SELECT 1 FROM public.daily_missions WHERE employee_id = $1`, [EMPLOYEE3])).length, 0);
    // An archived campaign stays readable to its participants (040 includes archived).
    await archive(db, campaignId);
    assert.equal((await readAs(db, EMPLOYEE, `SELECT 1 FROM public.flashcards WHERE campaign_id = $1`, [campaignId])).length, 1);
  });

  it("30. the 024 evidence boundary is intact: no client writes to missions, progress, answers or participants", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await publish(db, campaignId);
    const missionId = (await db.query(`SELECT id FROM public.daily_missions WHERE employee_id = $1 LIMIT 1`, [EMPLOYEE])).rows[0].id;
    for (const user of [EMPLOYEE, ADMIN]) {
      await assert.rejects(asUser(db, user, `UPDATE public.daily_missions SET status = 'completed' WHERE id = $1`, [missionId]), /permission denied/);
      await assert.rejects(asUser(db, user, `INSERT INTO public.daily_missions (campaign_id, employee_id, scheduled_date, type, title) VALUES ($1, $2, now(), 'review', 'x')`, [campaignId, EMPLOYEE]), /permission denied/);
      await assert.rejects(asUser(db, user, `INSERT INTO public.mission_progress (mission_id, employee_id, status) VALUES ($1, $2, 'completed')`, [missionId, EMPLOYEE]), /permission denied/);
      await assert.rejects(asUser(db, user, `UPDATE public.campaign_participants SET status = 'completed' WHERE campaign_id = $1`, [campaignId]), /permission denied/);
      await assert.rejects(asUser(db, user, `DELETE FROM public.campaign_participants WHERE campaign_id = $1`, [campaignId]), /permission denied/);
    }
  });
});

describe("rollback 043", () => {
  it("removes every 043 object, changes no row, and 043 re-applies", async () => {
    const db = await createDatabase();
    const campaignId = await readyCampaign(db);
    await publish(db, campaignId);
    const before = await snapshot(db);
    await db.exec(rollback043());
    assert.deepEqual(await snapshot(db), before);
    assert.equal(await count(db, `SELECT count(*) FROM pg_proc WHERE proname IN ('publish_campaign', 'archive_campaign', 'check_campaign_publication')`), 0);
    assert.equal(await count(db, `SELECT count(*) FROM pg_trigger WHERE tgname IN ('guard_campaign_lifecycle', 'guard_campaign_delete', 'guard_campaign_content_evidence', 'guard_campaign_participant_insert', 'create_missions_for_new_participant')`), 0);
    await assert.rejects(db.exec(rollback043()), /rollback_043_refused: migration 043 is not installed/);
    await db.exec(migration043());
    assert.equal(await count(db, `SELECT count(*) FROM pg_proc WHERE proname = 'publish_campaign'`), 1);
  });
});
