// Tests for migration 042 (approved AI package materialisation into a draft campaign, Stage R10.3-2D.3)
// and its rollback. Applies the real migration files 001-042 and the real 042 rollback to an in-process
// Postgres (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never
// connects to a Supabase project or any other database, and writes nothing to disk.
//
// Packages are produced by the real worker completion function (complete_ai_generation_job) and
// approved by the real migration 038 function (review_ai_generation_package); no provider runs.
//
// Test-only seams (each in its own throwaway database, never in a migration): session_replication_role
// = replica edits that only a broken or historical writer could make (missing rows, a row back in
// review, a removed pin, changed content), a trigger that injects a failure into one insert, and a
// replaced function body for the prerequisite checks.
//
// Limitation: PGlite is a single connection, so two sessions racing for the job, content or campaign
// locks cannot be exercised here. The one-package-per-campaign rule is enforced by the record's
// primary key (tested directly below); real two-session concurrency needs a local PostgreSQL.
//
// Run: node --test supabase/tests/ai-package-materialization.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_042 = "042_ai_package_campaign_materialization.sql";
const ROLLBACK_042 = "042_ai_package_campaign_materialization.rollback.sql";
const FN = "public.materialize_ai_generation_package(uuid, uuid, uuid, uuid)";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN = "a0000000-0000-4000-8000-00000000000a";
const ADMIN2 = "a0000000-0000-4000-8000-00000000000b";
const EMPLOYEE = "a0000000-0000-4000-8000-00000000000c";
const SUPER_A = "a0000000-0000-4000-8000-00000000000d";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000e";
const POLICY = "b0000000-0000-4000-8000-00000000000a";
const POLICY_B = "b0000000-0000-4000-8000-00000000000b";

const CONTENT_TYPES = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];
const EMPLOYEE_TYPES = ["lessons", "quiz_questions", "scenarios", "flashcards"];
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
const migration042 = () => readFileSync(new URL(MIGRATION_042, MIGRATIONS_DIR), "utf8");
const rollback042 = () => readFileSync(new URL(ROLLBACK_042, ROLLBACKS_DIR), "utf8");

/** Applies migrations 001..through to a fresh in-process database with two companies and their profiles. */
async function createDatabase(through = "042") {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) {
    await db.exec(migrationSql(name));
    if (name.startsWith("001_")) {
      await db.exec(`
        INSERT INTO auth.users (id, email) VALUES
          ('${ADMIN}', 'admin@a.test'), ('${ADMIN2}', 'admin2@a.test'), ('${EMPLOYEE}', 'employee@a.test'),
          ('${SUPER_A}', 'super@a.test'), ('${ADMIN_B}', 'admin@b.test');
        INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A'), ('${COMPANY_B}', 'B');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN}', '${COMPANY}', 'admin@a.test', 'A', 'Admin', 'admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES
          ('${ADMIN2}', '${COMPANY}', 'admin2@a.test', 'A', 'Admin2', 'admin'),
          ('${EMPLOYEE}', '${COMPANY}', 'employee@a.test', 'A', 'Employee', 'employee'),
          ('${SUPER_A}', '${COMPANY}', 'super@a.test', 'A', 'Super', 'super_admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN_B}', '${COMPANY_B}', 'admin@b.test', 'B', 'Admin', 'admin');
        INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY}', '${COMPANY}', 'Policy'), ('${POLICY_B}', '${COMPANY_B}', 'Policy B');
      `);
    }
  }
  return db;
}

/** Runs a statement as `role` (service_role by default), then restores the superuser session. */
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

// --- Package fixtures ----------------------------------------------------------------------------

const ref = (documentId, n = 1) => ({ sourceDocumentId: documentId, sourceSection: `Section ${n}`, sourcePage: 1, sourceExcerpt: "Workers must wear protective equipment", sourceReference: `S${n}` });

/** The four employee-facing payloads, shaped exactly as ai-schemas.ts (lessonSchema, ...). */
function employeeData(documentId) {
  return {
    lessons: [
      { id: "lesson-1", title: "Protective equipment basics", description: "Why PPE matters", content: "Wear PPE in marked areas.", estimatedMinutes: 8, learningObjectives: ["Explain PPE"], order: 1, sourceReferences: [ref(documentId, 1), ref(documentId, 2)], status: "AI_GENERATED" },
      { id: "lesson-2", title: "Marked areas", description: "Recognising marked areas", content: "Marked areas are signposted.", estimatedMinutes: 6, learningObjectives: ["Spot signs"], order: 2, sourceReferences: [ref(documentId, 3)], status: "AI_GENERATED" },
    ],
    quiz_questions: [
      { id: "quiz-1", question: "When is PPE required?", options: ["Never", "In every marked area"], correctAnswer: "In every marked area", explanation: "Section 1.", difficulty: "Easy", xpReward: 10, sourceReference: ref(documentId, 1), status: "AI_GENERATED" },
      { id: "quiz-2", question: "Who must wear PPE?", options: ["Visitors only", "Workers", "Nobody"], correctAnswer: "Workers", explanation: "Section 1.", difficulty: "Medium", xpReward: 15, sourceReference: ref(documentId, 1), status: "AI_GENERATED" },
    ],
    scenarios: [
      { id: "scenario-1", title: "Missing helmet", situation: "A colleague enters a marked area without a helmet.", options: ["Ignore it", "Stop and remind them"], correctResponse: "Stop and remind them", explanation: "Section 1.", learningObjective: "Apply the PPE rule", sourceReference: ref(documentId, 1), xpReward: 20, status: "AI_GENERATED" },
    ],
    flashcards: [
      { id: "card-1", front: "PPE?", back: "Protective equipment", category: "PPE", difficulty: "Easy", sourceReference: ref(documentId, 1), status: "AI_GENERATED" },
      { id: "card-2", front: "Where?", back: "Every marked area", category: "PPE", difficulty: "Hard", sourceReference: ref(documentId, 2), status: "AI_GENERATED" },
    ],
  };
}

const INTERNAL_MARKERS = {
  summary: { shortSummary: "INTERNAL-SUMMARY-MARKER", keyTakeaways: ["x"], importantWarnings: [] },
  analysis: { title: "INTERNAL-ANALYSIS-MARKER", summary: "s", topics: ["t"], learningObjectives: ["o"], keyRules: ["k"] },
  learning_objectives: ["INTERNAL-OBJECTIVE-MARKER"],
  key_rules: [{ id: "k1", rule: "INTERNAL-KEY-RULE-MARKER", category: "c", sourceReference: { sourceDocumentId: "d", sourceSection: "s", sourceExcerpt: "e", sourceReference: "r" }, status: "AI_GENERATED" }],
};

const validGrounding = (documentId) => ({
  grounded: true, confidence: 0.92, issues: [],
  sourceReferences: [ref(documentId, 1)],
});

const envelope = (data, pin = sha(TEXT)) => ({
  version: 1, generated_at: "2026-11-22T08:00:00.000Z", prompt_version: "1.3",
  source_text_sha256: pin, source_extraction_version: 2, data,
});

async function insertDocument(db, { policyId = POLICY, company = COMPANY } = {}) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, processing_status, extracted_text, extraction_version, text_sha256, parser_versions)
     VALUES ($1, $2, $3, 'policy.pdf', $4, 'ready', $5, 2, $6, '{"test-parser":"1.0.0"}'::jsonb)`,
    [id, policyId, company, `${company}/${policyId}/${id}.pdf`, TEXT, sha(TEXT)],
  );
  return id;
}

/**
 * A generated package through the real worker completion path. `mutate(data)` may change the
 * employee payloads before completion (malformed-content cases).
 */
async function completedPackage(db, { policyId = POLICY, company = COMPANY, createdBy = ADMIN, mutate } = {}) {
  const documentId = await insertDocument(db, { policyId, company });
  const token = randomUUID();
  const jobId = (await db.query(
    `INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status, attempt_count, worker_token,
       claimed_at, lease_expires_at, generation_requested_at, source_text_sha256, source_extraction_version)
     VALUES ($1, $2, $3, $4, 'GENERATING', 1, $5, now(), now() + interval '10 minutes', now(), $6, 2) RETURNING id`,
    [company, policyId, documentId, createdBy, token, sha(TEXT)],
  )).rows[0].id;
  const data = { ...INTERNAL_MARKERS, ...employeeData(documentId), grounding: validGrounding(documentId) };
  if (mutate) mutate(data);
  const contents = CONTENT_TYPES.map((type) => ({ content_type: type, content: envelope(data[type]) }));
  const result = await as(db, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [jobId, token, JSON.stringify(contents)]);
  assert.equal(result.rows[0].r, "completed");
  return { jobId, documentId, policyId, data };
}

async function decide(db, jobId, action, actor = ADMIN) {
  const rows = (await db.query(`SELECT content_type, content_sha256 FROM public.generated_content WHERE job_id = $1`, [jobId])).rows;
  const digest = jsDigest(jobId, Object.fromEntries(rows.map((row) => [row.content_type, row.content_sha256])));
  const reason = action === "reject" ? "The quiz questions do not match the policy text." : null;
  const result = await as(db, `SELECT public.review_ai_generation_package($1, $2, $3, $4, NULL, NULL, $5, $6) AS r`,
    [jobId, actor, action, digest, reason, randomUUID()]);
  return result.rows[0].r;
}

async function approvedPackage(db, options = {}) {
  const pkg = await completedPackage(db, options);
  const outcome = await decide(db, pkg.jobId, "approve", options.company === COMPANY_B ? ADMIN_B : ADMIN);
  assert.equal(outcome.decision, "approved");
  return pkg;
}

async function newCampaign(db, { company = COMPANY, status = "draft", policyId = null, name = "Campaign" } = {}) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO public.campaigns (id, company_id, policy_id, name, official_deadline, learning_deadline, status)
     VALUES ($1, $2, $3, $4, now() + interval '30 days', now() + interval '28 days', $5)`,
    [id, company, policyId, name, status],
  );
  return id;
}

/** Calls the function as the application would (service_role). */
async function materialize(db, { actor = ADMIN, company = COMPANY, jobId, campaignId, role = "service_role" }) {
  const result = await as(db, `SELECT ${FN.split("(")[0]}($1, $2, $3, $4) AS r`, [actor, company, jobId, campaignId], role);
  return result.rows[0].r;
}

const TABLES = ["learning_modules", "quiz_questions", "scenarios", "flashcards"];

const snapshot = async (db) => {
  const out = {};
  for (const table of [...TABLES, "campaign_ai_packages", "generated_content", "content_reviews", "audit_logs", "campaigns", "ai_generation_jobs"]) {
    out[table] = (await db.query(`SELECT to_jsonb(t) AS r FROM public.${table} t ORDER BY 1`)).rows.map((row) => JSON.stringify(row.r)).sort();
  }
  return out;
};

/** Asserts the call is refused with exactly `code` and changes nothing at all. */
async function refused(db, factory, code) {
  const before = await snapshot(db);
  await assert.rejects(factory(), (error) => {
    assert.equal(String(error.message), code);
    return true;
  });
  assert.deepEqual(await snapshot(db), before);
}

const count = async (db, sql, params = []) => Number(Object.values((await db.query(sql, params)).rows[0])[0]);
const aiRows = (db, table, campaignId) => db.query(`SELECT * FROM public.${table} WHERE campaign_id = $1 AND source_generated_content_id IS NOT NULL ORDER BY source_item_id`, [campaignId]);

/** Test-only: runs SQL with every trigger (and FK action) disabled, as only a broken writer could. */
async function replica(db, sql, params = []) {
  await db.exec("SET session_replication_role = replica");
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("SET session_replication_role = origin");
  }
}

async function deactivate(db, profileId) {
  await db.exec(`BEGIN;
    SELECT set_config('safetyxp.profile_state', '${profileId}:deactivate', true);
    UPDATE public.profiles SET deactivated_at = now(), deactivated_by = '${ADMIN2}', deactivation_reason = 'other' WHERE id = '${profileId}';
    COMMIT;`);
}

const functionInfo = async (db, signature = FN) => (await db.query(`
  SELECT p.prosecdef AS security_definer, p.proconfig::text AS config, p.prorettype::regtype::text AS returns,
         (SELECT string_agg(CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type, ',' ORDER BY 1)
            FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS grants
  FROM pg_proc p WHERE p.oid = to_regprocedure($1)`, [signature])).rows[0];

// -------------------------------------------------------------------------------------------------

describe("migration 042: files and prerequisites", () => {
  it("follows migration 041, with a rollback", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.equal(prefixes.indexOf("042"), prefixes.indexOf("041") + 1);
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_042));
  });

  it("refuses without migration 041", async () => {
    const db = await createDatabase("040");
    await assert.rejects(db.exec(migration042()), /migration_042_refused: admit_ai_generation_job is missing or is not the migration 041 implementation/);
    assert.equal(await functionInfo(db), undefined);
  });

  it("refuses when migration 038, 040 or 041 differs from the accepted implementation", async () => {
    const altered038 = await createDatabase("041");
    await altered038.exec(`CREATE OR REPLACE FUNCTION public.review_ai_generation_package(p_job_id uuid, p_actor_id uuid, p_action text, p_package_digest text, p_grounding_sha256 text, p_grounding_warning_count integer, p_rejection_reason text, p_request_id uuid)
      RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$ BEGIN RETURN NULL; END; $$`);
    await assert.rejects(altered038.exec(migration042()), /migration_042_refused: review_ai_generation_package is missing or is not the migration 038 implementation/);

    const altered040 = await createDatabase("041");
    await altered040.exec(`CREATE OR REPLACE FUNCTION public.is_campaign_participant(p_campaign_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT true $$`);
    await assert.rejects(altered040.exec(migration042()), /migration_042_refused: is_campaign_participant is missing or is not the migration 040 implementation/);

    const altered041 = await createDatabase("041");
    await altered041.exec(`CREATE OR REPLACE FUNCTION public.admit_ai_generation_job(p_actor_id uuid, p_company_id uuid, p_policy_id uuid, p_policy_document_id uuid, p_campaign_id uuid, p_request_generation boolean, p_source_text_sha256 text, p_source_extraction_version smallint)
      RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$ BEGIN RETURN NULL; END; $$`);
    await assert.rejects(altered041.exec(migration042()), /migration_042_refused: admit_ai_generation_job is missing or is not the migration 041 implementation/);
  });

  it("refuses when a generated_content guard is disabled or a 040 policy is missing", async () => {
    const disabled = await createDatabase("041");
    await disabled.exec(`ALTER TABLE public.generated_content DISABLE TRIGGER guard_generated_content_delete`);
    await assert.rejects(disabled.exec(migration042()), /migration_042_refused: a generated_content immutability or delete guard is missing or disabled/);

    const policy = await createDatabase("041");
    await policy.exec(`DROP POLICY "Participants can read active campaign flashcards" ON public.flashcards`);
    await assert.rejects(policy.exec(migration042()), /migration_042_refused: the migration 040 employee visibility policies are not installed/);
  });

  it("is SECURITY DEFINER with an empty search_path, executable by service_role only", async () => {
    const db = await createDatabase();
    assert.deepEqual(await functionInfo(db), { security_definer: true, config: '{"search_path=\\"\\""}', returns: "jsonb", grants: "service_role:EXECUTE" });
    for (const internal of ["public.guard_ai_materialized_content()", "public.guard_ai_package_campaign()", "public.guard_ai_materialized_truncate()",
      "public.ai_package_item_text_ok(jsonb)", "public.ai_package_item_int_ok(jsonb, integer, integer)",
      "public.ai_package_item_reference_ok(jsonb)", "public.ai_package_item_options_ok(jsonb, jsonb)"]) {
      assert.equal((await functionInfo(db, internal)).grants, null, internal);
    }
  });

  it("cannot be applied twice", async () => {
    const db = await createDatabase();
    await assert.rejects(db.exec(migration042()), /migration_042_refused: an object of migration 042 already exists/);
  });

  it("leaves migrations 038 and 041 byte-identical", async () => {
    const db = await createDatabase();
    const md5 = async (signature) => (await db.query(`SELECT md5(replace(prosrc, chr(13), '')) AS m FROM pg_proc WHERE oid = to_regprocedure($1)`, [signature])).rows[0].m;
    assert.equal(await md5("public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)"), "46d83941f48ec3780c440bc24ee0194b");
    assert.equal(await md5("public.admit_ai_generation_job(uuid, uuid, uuid, uuid, uuid, boolean, text, smallint)"), "ee682d7a07ac0431c38b832a5edac2ea");
  });
});

describe("materialisation: success", () => {
  it("18. copies exactly the four employee-facing types with provenance, into a draft campaign", async () => {
    const db = await createDatabase();
    const { jobId, documentId, data } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    const result = await materialize(db, { jobId, campaignId });
    assert.deepEqual(result, { campaignId, jobId, created: true, lessons: 2, quizQuestions: 2, scenarios: 1, flashcards: 2 });

    const sourceIds = Object.fromEntries((await db.query(`SELECT content_type, id FROM public.generated_content WHERE job_id = $1`, [jobId])).rows.map((r) => [r.content_type, r.id]));

    const lessons = (await aiRows(db, "learning_modules", campaignId)).rows;
    assert.deepEqual(lessons.map((l) => ({ title: l.title, description: l.description, content: l.content, minutes: l.estimated_minutes, order: l.order_index, status: l.status, doc: l.source_document_id, ref: l.source_reference, src: l.source_generated_content_id, item: l.source_item_id })), [
      { title: data.lessons[0].title, description: data.lessons[0].description, content: data.lessons[0].content, minutes: 8, order: 1, status: "draft", doc: documentId, ref: "S1", src: sourceIds.lessons, item: "lesson-1" },
      { title: data.lessons[1].title, description: data.lessons[1].description, content: data.lessons[1].content, minutes: 6, order: 2, status: "draft", doc: documentId, ref: "S3", src: sourceIds.lessons, item: "lesson-2" },
    ]);

    const quiz = (await aiRows(db, "quiz_questions", campaignId)).rows;
    assert.deepEqual(quiz.map((q) => ({ question: q.question, options: q.options, correct: q.correct_answer, explanation: q.explanation, difficulty: q.difficulty, xp: q.xp_reward, status: q.status, module: q.module_id, src: q.source_generated_content_id, item: q.source_item_id })), [
      { question: "When is PPE required?", options: ["Never", "In every marked area"], correct: "In every marked area", explanation: "Section 1.", difficulty: "Easy", xp: 10, status: "active", module: null, src: sourceIds.quiz_questions, item: "quiz-1" },
      { question: "Who must wear PPE?", options: ["Visitors only", "Workers", "Nobody"], correct: "Workers", explanation: "Section 1.", difficulty: "Medium", xp: 15, status: "active", module: null, src: sourceIds.quiz_questions, item: "quiz-2" },
    ]);

    const scenarios = (await aiRows(db, "scenarios", campaignId)).rows;
    assert.deepEqual(scenarios.map((s) => ({ title: s.title, situation: s.situation, options: s.options, correct: s.correct_response, explanation: s.explanation, objective: s.learning_objective, xp: s.xp_reward, src: s.source_generated_content_id, item: s.source_item_id })), [
      { title: "Missing helmet", situation: data.scenarios[0].situation, options: ["Ignore it", "Stop and remind them"], correct: "Stop and remind them", explanation: "Section 1.", objective: "Apply the PPE rule", xp: 20, src: sourceIds.scenarios, item: "scenario-1" },
    ]);

    const cards = (await aiRows(db, "flashcards", campaignId)).rows;
    assert.deepEqual(cards.map((f) => ({ front: f.front, back: f.back, category: f.category, difficulty: f.difficulty, status: f.status, ref: f.source_reference, src: f.source_generated_content_id, item: f.source_item_id })), [
      { front: "PPE?", back: "Protective equipment", category: "PPE", difficulty: "Easy", status: "active", ref: "S1", src: sourceIds.flashcards, item: "card-1" },
      { front: "Where?", back: "Every marked area", category: "PPE", difficulty: "Hard", status: "active", ref: "S2", src: sourceIds.flashcards, item: "card-2" },
    ]);

    // The record, the campaign's policy link and one audit event (identifiers and counts only).
    const record = (await db.query(`SELECT * FROM public.campaign_ai_packages WHERE campaign_id = $1`, [campaignId])).rows[0];
    assert.equal(record.ai_generation_job_id, jobId);
    assert.equal(record.company_id, COMPANY);
    assert.equal(record.materialized_by, ADMIN);
    assert.deepEqual([record.lesson_count, record.quiz_question_count, record.scenario_count, record.flashcard_count], [2, 2, 1, 2]);
    assert.equal((await db.query(`SELECT policy_id, status FROM public.campaigns WHERE id = $1`, [campaignId])).rows[0].policy_id, POLICY);
    assert.equal((await db.query(`SELECT status FROM public.campaigns WHERE id = $1`, [campaignId])).rows[0].status, "draft");
    const events = (await db.query(`SELECT * FROM public.audit_logs WHERE entity_type = 'campaign' AND entity_id = $1`, [campaignId])).rows;
    assert.equal(events.length, 1);
    assert.equal(events[0].action, "AI Package Materialised");
    assert.deepEqual(events[0].metadata, { jobId, policyId: POLICY, sourceDocumentId: documentId, lessons: 2, quizQuestions: 2, scenarios: 1, flashcards: 2 });
  });

  it("19. never copies internal content (summary, analysis, objectives, key rules, grounding)", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    await materialize(db, { jobId, campaignId });
    const all = JSON.stringify(await snapshot(db).then((s) => TABLES.map((t) => s[t])));
    for (const marker of ["INTERNAL-SUMMARY-MARKER", "INTERNAL-ANALYSIS-MARKER", "INTERNAL-OBJECTIVE-MARKER", "INTERNAL-KEY-RULE-MARKER", "0.92"]) {
      assert.equal(all.includes(marker), false, marker);
    }
    const internalIds = (await db.query(`SELECT id FROM public.generated_content WHERE job_id = $1 AND content_type <> ALL ($2)`, [jobId, EMPLOYEE_TYPES])).rows.map((r) => r.id);
    for (const table of TABLES) {
      assert.equal(await count(db, `SELECT count(*) FROM public.${table} WHERE source_generated_content_id = ANY ($1)`, [internalIds]), 0, table);
    }
  });

  it("20. leaves the approved package, its reviews and its job byte-identical", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    const before = await snapshot(db);
    await materialize(db, { jobId, campaignId });
    const after = await snapshot(db);
    for (const table of ["generated_content", "content_reviews", "ai_generation_jobs"]) assert.deepEqual(after[table], before[table], table);
  });

  it("a super_admin of the company may materialise", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    assert.equal((await materialize(db, { actor: SUPER_A, jobId, campaignId })).created, true);
  });

  it("one package may be materialised into several campaigns", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const first = await newCampaign(db);
    const second = await newCampaign(db, { policyId: POLICY });
    assert.equal((await materialize(db, { jobId, campaignId: first })).created, true);
    assert.equal((await materialize(db, { jobId, campaignId: second })).created, true);
    assert.equal(await count(db, `SELECT count(*) FROM public.learning_modules WHERE source_generated_content_id IS NOT NULL`), 4);
  });
});

describe("materialisation: idempotency and one package per campaign", () => {
  it("21. repeating the same materialisation returns the original result and writes nothing", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    await materialize(db, { jobId, campaignId });
    const before = await snapshot(db);
    const replay = await materialize(db, { jobId, campaignId });
    assert.deepEqual(replay, { campaignId, jobId, created: false, lessons: 2, quizQuestions: 2, scenarios: 1, flashcards: 2 });
    assert.deepEqual(await snapshot(db), before);
  });

  it("a replay still answers after the campaign left draft (a retry after a committed request)", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    await materialize(db, { jobId, campaignId });
    await db.query(`UPDATE public.campaigns SET status = 'published' WHERE id = $1`, [campaignId]);
    assert.equal((await materialize(db, { jobId, campaignId })).created, false);
  });

  it("22. a second, different package cannot be attached to the campaign", async () => {
    const db = await createDatabase();
    const first = await approvedPackage(db);
    const second = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    await materialize(db, { jobId: first.jobId, campaignId });
    await refused(db, () => materialize(db, { jobId: second.jobId, campaignId }), "campaign_has_ai_package");
  });

  it("the record's primary key is the database backstop (a second record cannot exist)", async () => {
    const db = await createDatabase();
    const first = await approvedPackage(db);
    const second = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    await materialize(db, { jobId: first.jobId, campaignId });
    await assert.rejects(db.query(
      `INSERT INTO public.campaign_ai_packages (campaign_id, company_id, ai_generation_job_id, lesson_count, quiz_question_count, scenario_count, flashcard_count)
       VALUES ($1, $2, $3, 1, 1, 1, 1)`, [campaignId, COMPANY, second.jobId]), /duplicate key value violates unique constraint "campaign_ai_packages_pkey"/);
  });

  it("an item can be copied into a campaign only once (unique index backstop)", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    await materialize(db, { jobId, campaignId });
    const source = (await aiRows(db, "flashcards", campaignId)).rows[0];
    await assert.rejects(db.exec(`BEGIN;
      SELECT set_config('safetyxp.ai_materialization', '${campaignId}', true);
      INSERT INTO public.flashcards (campaign_id, front, back, source_generated_content_id, source_item_id) VALUES ('${campaignId}', 'f', 'b', '${source.source_generated_content_id}', '${source.source_item_id}');
      COMMIT;`), /duplicate key value violates unique constraint "idx_flashcards_ai_item"/);
    await db.exec("ROLLBACK");
  });
});

describe("materialisation: refusals (each changes nothing)", () => {
  it("2-5. pending, rejected, failed, cancelled and legacy PUBLISHED packages are refused", async () => {
    const db = await createDatabase();
    const campaignId = await newCampaign(db);

    const pending = await completedPackage(db);
    await refused(db, () => materialize(db, { jobId: pending.jobId, campaignId }), "package_not_approved");

    const rejected = await completedPackage(db);
    assert.equal((await decide(db, rejected.jobId, "reject")).decision, "rejected");
    await refused(db, () => materialize(db, { jobId: rejected.jobId, campaignId }), "package_not_approved");

    for (const status of ["FAILED", "CANCELLED", "QUEUED"]) {
      const documentId = await insertDocument(db);
      const jobId = (await db.query(
        `INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status, source_text_sha256, source_extraction_version)
         VALUES ($1, $2, $3, $4, $5, $6, 2) RETURNING id`, [COMPANY, POLICY, documentId, ADMIN, status, sha(TEXT)])).rows[0].id;
      await refused(db, () => materialize(db, { jobId, campaignId }), "package_not_approved");
    }

    const published = await approvedPackage(db);
    await replica(db, `UPDATE public.ai_generation_jobs SET status = 'PUBLISHED' WHERE id = $1`, [published.jobId]);
    await refused(db, () => materialize(db, { jobId: published.jobId, campaignId }), "package_not_approved");
  });

  it("6. another company's package is not found (indistinguishable from a missing one)", async () => {
    const db = await createDatabase();
    const foreign = await approvedPackage(db, { company: COMPANY_B, policyId: POLICY_B, createdBy: ADMIN_B });
    const campaignId = await newCampaign(db);
    await refused(db, () => materialize(db, { jobId: foreign.jobId, campaignId }), "not_found");
    await refused(db, () => materialize(db, { jobId: randomUUID(), campaignId }), "not_found");
  });

  it("7. another company's campaign is not found", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const foreignCampaign = await newCampaign(db, { company: COMPANY_B });
    await refused(db, () => materialize(db, { jobId, campaignId: foreignCampaign }), "campaign_not_found");
    await refused(db, () => materialize(db, { jobId, campaignId: randomUUID() }), "campaign_not_found");
  });

  it("8-9. a non-admin, a deactivated admin, an admin of another company and a company mismatch are forbidden", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    await refused(db, () => materialize(db, { actor: EMPLOYEE, jobId, campaignId }), "forbidden");
    await refused(db, () => materialize(db, { actor: ADMIN_B, jobId, campaignId }), "forbidden");
    await refused(db, () => materialize(db, { actor: ADMIN_B, company: COMPANY_B, jobId, campaignId }), "not_found");
    await refused(db, () => materialize(db, { actor: randomUUID(), jobId, campaignId }), "forbidden");
    await deactivate(db, ADMIN);
    await refused(db, () => materialize(db, { actor: ADMIN, jobId, campaignId }), "forbidden");
  });

  it("refuses missing arguments before reading anything", async () => {
    const db = await createDatabase();
    await refused(db, () => materialize(db, { jobId: null, campaignId: randomUUID() }), "invalid_request");
    await refused(db, () => materialize(db, { jobId: randomUUID(), campaignId: null }), "invalid_request");
  });

  it("10. a campaign that is not draft is refused", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    for (const status of ["published", "active", "completed", "archived"]) {
      const campaignId = await newCampaign(db, { status });
      await refused(db, () => materialize(db, { jobId, campaignId }), "campaign_not_draft");
    }
  });

  it("a campaign linked to another policy is refused", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const otherPolicy = randomUUID();
    await db.query(`INSERT INTO public.policies (id, company_id, title) VALUES ($1, $2, 'Other')`, [otherPolicy, COMPANY]);
    const campaignId = await newCampaign(db, { policyId: otherPolicy });
    await refused(db, () => materialize(db, { jobId, campaignId }), "campaign_policy_mismatch");
  });

  it("11. an archived policy is refused", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    await db.query(`UPDATE public.policies SET status = 'archived' WHERE id = $1`, [POLICY]);
    await refused(db, () => materialize(db, { jobId, campaignId }), "policy_archived");
  });

  it("12-13. a package with a missing or an extra row is invalid", async () => {
    const db = await createDatabase();
    const campaignId = await newCampaign(db);

    const missing = await approvedPackage(db);
    await replica(db, `DELETE FROM public.generated_content WHERE job_id = $1 AND content_type = 'flashcards'`, [missing.jobId]);
    await refused(db, () => materialize(db, { jobId: missing.jobId, campaignId }), "package_invalid");

    // A tenth row (one per type is unique, migration 014), so an unexpected type.
    const extra = await approvedPackage(db);
    const content = JSON.stringify(envelope([]));
    await replica(db, `INSERT INTO public.generated_content (company_id, policy_id, job_id, content_type, content, status, source_document_id, created_by, content_sha256)
      VALUES ($1, $2, $3, 'extra_type', $4::jsonb, 'APPROVED', $5, $6, encode(sha256(convert_to($4::jsonb::text, 'UTF8')), 'hex'))`,
      [COMPANY, POLICY, extra.jobId, content, extra.documentId, ADMIN]);
    await refused(db, () => materialize(db, { jobId: extra.jobId, campaignId }), "package_invalid");
  });

  it("14. a package with a row that is not APPROVED is refused", async () => {
    const db = await createDatabase();
    const campaignId = await newCampaign(db);
    const pkg = await approvedPackage(db);
    await replica(db, `UPDATE public.generated_content SET status = 'UNDER_REVIEW' WHERE job_id = $1 AND content_type = 'scenarios'`, [pkg.jobId]);
    await refused(db, () => materialize(db, { jobId: pkg.jobId, campaignId }), "package_not_approved");
  });

  it("15. a missing source pin or a mismatched row provenance is refused; changed content is detected", async () => {
    const db = await createDatabase();
    const campaignId = await newCampaign(db);

    const unpinned = await approvedPackage(db);
    await replica(db, `UPDATE public.ai_generation_jobs SET source_text_sha256 = NULL, source_extraction_version = NULL WHERE id = $1`, [unpinned.jobId]);
    await refused(db, () => materialize(db, { jobId: unpinned.jobId, campaignId }), "source_pin_missing");

    const mismatched = await approvedPackage(db);
    await replica(db, `UPDATE public.generated_content
      SET content = jsonb_set(content, '{source_text_sha256}', to_jsonb(repeat('0', 64))),
          content_sha256 = encode(sha256(convert_to(jsonb_set(content, '{source_text_sha256}', to_jsonb(repeat('0', 64)))::text, 'UTF8')), 'hex')
      WHERE job_id = $1 AND content_type = 'lessons'`, [mismatched.jobId]);
    await refused(db, () => materialize(db, { jobId: mismatched.jobId, campaignId }), "provenance_mismatch");

    const changed = await approvedPackage(db);
    await replica(db, `UPDATE public.generated_content SET content = jsonb_set(content, '{data,0,title}', '"Changed"') WHERE job_id = $1 AND content_type = 'lessons'`, [changed.jobId]);
    await refused(db, () => materialize(db, { jobId: changed.jobId, campaignId }), "content_changed");
  });

  it("16. a quiz answer that is not one of its options is refused", async () => {
    const db = await createDatabase();
    const campaignId = await newCampaign(db);
    const pkg = await approvedPackage(db, { mutate: (d) => { d.quiz_questions[1].correctAnswer = "Everyone"; } });
    await refused(db, () => materialize(db, { jobId: pkg.jobId, campaignId }), "quiz_answer_invalid");
    const single = await approvedPackage(db, { mutate: (d) => { d.quiz_questions[0].options = ["In every marked area"]; } });
    await refused(db, () => materialize(db, { jobId: single.jobId, campaignId }), "quiz_answer_invalid");
  });

  it("17. a scenario response that is not one of its options is refused", async () => {
    const db = await createDatabase();
    const campaignId = await newCampaign(db);
    const pkg = await approvedPackage(db, { mutate: (d) => { d.scenarios[0].correctResponse = "Call a manager"; } });
    await refused(db, () => materialize(db, { jobId: pkg.jobId, campaignId }), "scenario_response_invalid");
  });

  it("malformed items are refused as a whole, never skipped or defaulted", async () => {
    const db = await createDatabase();
    const campaignId = await newCampaign(db);
    const cases = [
      (d) => { delete d.lessons[0].content; },
      (d) => { d.lessons[1].estimatedMinutes = 40; },
      (d) => { d.lessons[0].sourceReferences = []; },
      (d) => { d.quiz_questions[0].difficulty = "Trivial"; },
      (d) => { d.quiz_questions[0].xpReward = 1.5; },
      (d) => { d.scenarios[0].learningObjective = "  "; },
      (d) => { d.flashcards[1].sourceReference = null; },
      (d) => { d.flashcards[1].id = d.flashcards[0].id; },
      (d) => { d.flashcards = []; },
      (d) => { d.lessons = { lessons: d.lessons }; },
    ];
    for (const mutate of cases) {
      const pkg = await approvedPackage(db, { mutate });
      await refused(db, () => materialize(db, { jobId: pkg.jobId, campaignId }), "package_content_invalid");
    }
  });

  it("24. a failure during the copies rolls back everything (no partial campaign)", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    // Test-only failure injection: the last insert (flashcards) fails after every other copy.
    await db.exec(`CREATE FUNCTION public.test_fail_flashcard_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected_failure'; END; $$;
      CREATE TRIGGER test_fail_flashcard_insert BEFORE INSERT ON public.flashcards FOR EACH ROW EXECUTE FUNCTION public.test_fail_flashcard_insert();`);
    await refused(db, () => materialize(db, { jobId, campaignId }), "injected_failure");
    assert.equal(await count(db, `SELECT count(*) FROM public.campaign_ai_packages`), 0);
    assert.equal((await db.query(`SELECT policy_id FROM public.campaigns WHERE id = $1`, [campaignId])).rows[0].policy_id, null);
    await db.exec(`DROP TRIGGER test_fail_flashcard_insert ON public.flashcards`);
    assert.equal((await materialize(db, { jobId, campaignId })).created, true);
  });

  it("anon and authenticated cannot execute the function", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    for (const role of ["anon", "authenticated"]) {
      await assert.rejects(materialize(db, { jobId, campaignId, role }), /permission denied for function materialize_ai_generation_package/);
    }
    assert.equal(await count(db, `SELECT count(*) FROM public.campaign_ai_packages`), 0);
  });
});

describe("AI content protection and manual content", () => {
  async function world() {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    await asUser(db, ADMIN, `INSERT INTO public.learning_modules (campaign_id, title, status) VALUES ($1, 'Manual module', 'draft')`, [campaignId]);
    await asUser(db, ADMIN, `INSERT INTO public.quiz_questions (campaign_id, question, options, correct_answer) VALUES ($1, 'Manual?', '["a","b"]', 'a')`, [campaignId]);
    await materialize(db, { jobId, campaignId });
    const aiModule = (await aiRows(db, "learning_modules", campaignId)).rows[0];
    const manualModule = (await db.query(`SELECT * FROM public.learning_modules WHERE campaign_id = $1 AND source_generated_content_id IS NULL`, [campaignId])).rows[0];
    return { db, jobId, campaignId, aiModule, manualModule };
  }
  const publish = (db, campaignId) => db.query(`UPDATE public.campaigns SET status = 'published', published_at = now() WHERE id = $1`, [campaignId]);

  it("23. manual content coexists, keeps null provenance and is untouched by materialisation", async () => {
    const { db, campaignId, manualModule } = await world();
    assert.equal(manualModule.title, "Manual module");
    assert.equal(manualModule.source_generated_content_id, null);
    assert.equal(manualModule.source_item_id, null);
    assert.equal(await count(db, `SELECT count(*) FROM public.quiz_questions WHERE campaign_id = $1 AND source_generated_content_id IS NULL`, [campaignId]), 1);
  });

  it("25. forged provenance is refused on insert for administrators, service_role and the owner alike", async () => {
    const { db, campaignId, aiModule } = await world();
    const sql = `INSERT INTO public.learning_modules (campaign_id, title, source_generated_content_id, source_item_id) VALUES ($1, 'Forged', $2, 'forged-1')`;
    await assert.rejects(asUser(db, ADMIN, sql, [campaignId, aiModule.source_generated_content_id]), /ai_content_provenance_forbidden/);
    await assert.rejects(as(db, sql, [campaignId, aiModule.source_generated_content_id]), /ai_content_provenance_forbidden/);
    await assert.rejects(db.query(sql, [campaignId, aiModule.source_generated_content_id]), /ai_content_provenance_forbidden/);
    // The marker of another campaign does not authorise this one.
    const other = await newCampaign(db);
    await assert.rejects(db.exec(`BEGIN; SELECT set_config('safetyxp.ai_materialization', '${other}', true);
      INSERT INTO public.flashcards (campaign_id, front, back, source_generated_content_id, source_item_id) VALUES ('${campaignId}', 'f', 'b', '${aiModule.source_generated_content_id}', 'x'); COMMIT;`), /ai_content_provenance_forbidden/);
    await db.exec("ROLLBACK");
  });

  it("provenance can never be removed, changed or added, and AI rows never move campaign", async () => {
    const { db, campaignId, aiModule, manualModule } = await world();
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.learning_modules SET source_generated_content_id = NULL, source_item_id = NULL WHERE id = $1`, [aiModule.id]), /ai_content_provenance_immutable/);
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.learning_modules SET source_item_id = 'other' WHERE id = $1`, [aiModule.id]), /ai_content_provenance_immutable/);
    const other = await newCampaign(db);
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.learning_modules SET campaign_id = $2 WHERE id = $1`, [aiModule.id, other]), /ai_content_provenance_immutable/);
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.learning_modules SET source_generated_content_id = $2, source_item_id = 'x' WHERE id = $1`, [manualModule.id, aiModule.source_generated_content_id]), /ai_content_provenance_forbidden/);
    assert.equal((await db.query(`SELECT source_item_id FROM public.learning_modules WHERE id = $1`, [aiModule.id])).rows[0].source_item_id, aiModule.source_item_id);
    assert.equal(campaignId.length, 36);
  });

  it("26a. while the campaign is draft, AI content may be edited and deleted (owner decision: no restriction before publication)", async () => {
    const { db, campaignId, aiModule } = await world();
    await asUser(db, ADMIN, `UPDATE public.learning_modules SET title = 'Edited in draft' WHERE id = $1`, [aiModule.id]);
    assert.equal((await db.query(`SELECT title FROM public.learning_modules WHERE id = $1`, [aiModule.id])).rows[0].title, "Edited in draft");
    const card = (await aiRows(db, "flashcards", campaignId)).rows[0];
    await asUser(db, ADMIN, `DELETE FROM public.flashcards WHERE id = $1`, [card.id]);
    assert.equal(await count(db, `SELECT count(*) FROM public.flashcards WHERE id = $1`, [card.id]), 0);
  });

  it("26b. once the campaign left draft, AI content cannot be edited by anyone", async () => {
    const { db, campaignId, aiModule } = await world();
    await publish(db, campaignId);
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.learning_modules SET title = 'Edited after publication' WHERE id = $1`, [aiModule.id]), /ai_content_locked/);
    await assert.rejects(as(db, `UPDATE public.learning_modules SET status = 'published' WHERE id = $1`, [aiModule.id]), /ai_content_locked/);
    const quiz = (await aiRows(db, "quiz_questions", campaignId)).rows[0];
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.quiz_questions SET correct_answer = 'Never' WHERE id = $1`, [quiz.id]), /ai_content_locked/);
    const scenario = (await aiRows(db, "scenarios", campaignId)).rows[0];
    await assert.rejects(db.query(`UPDATE public.scenarios SET explanation = 'x' WHERE id = $1`, [scenario.id]), /ai_content_locked/);
  });

  it("26c. the reserved lifecycle marker permits a status-only change and nothing else", async () => {
    const { db, campaignId, aiModule } = await world();
    await publish(db, campaignId);
    await db.exec(`BEGIN; SELECT set_config('safetyxp.campaign_lifecycle', '${campaignId}', true);
      UPDATE public.learning_modules SET status = 'published' WHERE id = '${aiModule.id}'; COMMIT;`);
    assert.equal((await db.query(`SELECT status FROM public.learning_modules WHERE id = $1`, [aiModule.id])).rows[0].status, "published");
    await assert.rejects(db.exec(`BEGIN; SELECT set_config('safetyxp.campaign_lifecycle', '${campaignId}', true);
      UPDATE public.learning_modules SET status = 'archived', title = 'x' WHERE id = '${aiModule.id}'; COMMIT;`), /ai_content_locked/);
    await db.exec("ROLLBACK");
    const other = await newCampaign(db);
    await assert.rejects(db.exec(`BEGIN; SELECT set_config('safetyxp.campaign_lifecycle', '${other}', true);
      UPDATE public.learning_modules SET status = 'archived' WHERE id = '${aiModule.id}'; COMMIT;`), /ai_content_locked/);
    await db.exec("ROLLBACK");
  });

  it("27. AI content of a published campaign cannot be deleted, directly or with its campaign, nor truncated", async () => {
    const { db, campaignId, aiModule } = await world();
    await publish(db, campaignId);
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.learning_modules WHERE id = $1`, [aiModule.id]), /ai_content_locked/);
    await assert.rejects(as(db, `DELETE FROM public.flashcards WHERE campaign_id = $1`, [campaignId]), /ai_content_locked/);
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.campaigns WHERE id = $1`, [campaignId]), /ai_campaign_locked/);
    await assert.rejects(asUser(db, ADMIN, `UPDATE public.campaigns SET status = 'draft' WHERE id = $1`, [campaignId]), /ai_campaign_locked/);
    await assert.rejects(db.exec(`TRUNCATE public.flashcards`), /ai_content_locked/);
    await assert.rejects(db.exec(`TRUNCATE public.campaigns CASCADE`), /ai_content_locked/);
    assert.equal(await count(db, `SELECT count(*) FROM public.learning_modules WHERE campaign_id = $1 AND source_generated_content_id IS NOT NULL`, [campaignId]), 2);
  });

  it("a draft campaign holding an AI package may still be deleted (its copies and record go with it)", async () => {
    const { db, campaignId, jobId } = await world();
    await asUser(db, ADMIN, `DELETE FROM public.campaigns WHERE id = $1`, [campaignId]);
    assert.equal(await count(db, `SELECT count(*) FROM public.campaign_ai_packages`), 0);
    for (const table of TABLES) assert.equal(await count(db, `SELECT count(*) FROM public.${table} WHERE campaign_id = $1`, [campaignId]), 0);
    assert.equal(await count(db, `SELECT count(*) FROM public.generated_content WHERE job_id = $1`, [jobId]), 9);
  });

  it("manual content of a published campaign keeps every existing administrator operation", async () => {
    const { db, campaignId, manualModule } = await world();
    await publish(db, campaignId);
    await asUser(db, ADMIN, `UPDATE public.learning_modules SET title = 'Manual edited', status = 'published' WHERE id = $1`, [manualModule.id]);
    assert.equal((await db.query(`SELECT title FROM public.learning_modules WHERE id = $1`, [manualModule.id])).rows[0].title, "Manual edited");
    await asUser(db, ADMIN, `INSERT INTO public.flashcards (campaign_id, front, back) VALUES ($1, 'Manual front', 'Manual back')`, [campaignId]);
    await asUser(db, ADMIN, `DELETE FROM public.learning_modules WHERE id = $1`, [manualModule.id]);
    assert.equal(await count(db, `SELECT count(*) FROM public.learning_modules WHERE id = $1`, [manualModule.id]), 0);
  });

  it("campaigns without an AI package are unaffected by the campaign guard", async () => {
    const db = await createDatabase();
    const campaignId = await newCampaign(db, { status: "published" });
    await asUser(db, ADMIN, `UPDATE public.campaigns SET status = 'draft' WHERE id = $1`, [campaignId]);
    await asUser(db, ADMIN, `DELETE FROM public.campaigns WHERE id = $1`, [campaignId]);
    assert.equal(await count(db, `SELECT count(*) FROM public.campaigns WHERE id = $1`, [campaignId]), 0);
  });

  it("the generated_content source rows can never be deleted while copies reference them", async () => {
    const { db, jobId } = await world();
    await assert.rejects(db.query(`DELETE FROM public.generated_content WHERE job_id = $1`, [jobId]));
    assert.equal(await count(db, `SELECT count(*) FROM public.generated_content WHERE job_id = $1`, [jobId]), 9);
  });
});

describe("28. visibility: RLS and employee restrictions are intact", () => {
  async function world() {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    await materialize(db, { jobId, campaignId });
    await asUser(db, ADMIN, `INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [campaignId, EMPLOYEE]);
    return { db, jobId, campaignId };
  }
  const read = async (db, userId, sql, params = []) => (await asUser(db, userId, sql, params)).rows;

  it("an assigned employee sees nothing of a draft campaign's AI content", async () => {
    const { db, campaignId } = await world();
    for (const table of [...TABLES, "campaign_ai_packages", "campaigns"]) {
      const column = table === "campaigns" ? "id" : "campaign_id";
      assert.equal((await read(db, EMPLOYEE, `SELECT 1 FROM public.${table} WHERE ${column} = $1`, [campaignId])).length, 0, table);
    }
    assert.equal((await read(db, EMPLOYEE, `SELECT 1 FROM public.generated_content`)).length, 0);
  });

  it("after a publication, employees still cannot read quiz questions, scenarios, the package record or generated content", async () => {
    const { db, campaignId } = await world();
    await db.query(`UPDATE public.campaigns SET status = 'published' WHERE id = $1`, [campaignId]);
    for (const table of ["quiz_questions", "scenarios", "campaign_ai_packages"]) {
      assert.equal((await read(db, EMPLOYEE, `SELECT 1 FROM public.${table} WHERE campaign_id = $1`, [campaignId])).length, 0, table);
    }
    assert.equal((await read(db, EMPLOYEE, `SELECT 1 FROM public.generated_content`)).length, 0);
    // Modules stay draft until the publication stage, so they stay invisible too (040: published only).
    assert.equal((await read(db, EMPLOYEE, `SELECT 1 FROM public.learning_modules WHERE campaign_id = $1`, [campaignId])).length, 0);
  });

  it("the package record is readable by the company's active administrators only", async () => {
    const { db, campaignId } = await world();
    assert.equal((await read(db, ADMIN, `SELECT 1 FROM public.campaign_ai_packages WHERE campaign_id = $1`, [campaignId])).length, 1);
    assert.equal((await read(db, SUPER_A, `SELECT 1 FROM public.campaign_ai_packages WHERE campaign_id = $1`, [campaignId])).length, 1);
    assert.equal((await read(db, ADMIN_B, `SELECT 1 FROM public.campaign_ai_packages`)).length, 0);
    await deactivate(db, ADMIN2);
    assert.equal((await read(db, ADMIN2, `SELECT 1 FROM public.campaign_ai_packages`)).length, 0);
    await assert.rejects(asUser(db, null, `SELECT 1 FROM public.campaign_ai_packages`, [], "anon"), /permission denied for table campaign_ai_packages/);
  });

  it("no client role and not service_role can write the package record directly", async () => {
    const { db, campaignId, jobId } = await world();
    const insert = `INSERT INTO public.campaign_ai_packages (campaign_id, company_id, ai_generation_job_id, lesson_count, quiz_question_count, scenario_count, flashcard_count) VALUES ($1, $2, $3, 1, 1, 1, 1)`;
    const other = await newCampaign(db);
    await assert.rejects(asUser(db, ADMIN, insert, [other, COMPANY, jobId]), /permission denied for table campaign_ai_packages/);
    await assert.rejects(as(db, insert, [other, COMPANY, jobId]), /permission denied for table campaign_ai_packages/);
    await assert.rejects(asUser(db, ADMIN, `DELETE FROM public.campaign_ai_packages WHERE campaign_id = $1`, [campaignId]), /permission denied for table campaign_ai_packages/);
    await assert.rejects(as(db, `UPDATE public.campaign_ai_packages SET lesson_count = 9 WHERE campaign_id = $1`, [campaignId]), /permission denied for table campaign_ai_packages/);
  });

  it("another company's administrator cannot read or change company A's AI content", async () => {
    const { db, campaignId } = await world();
    for (const table of TABLES) {
      assert.equal((await read(db, ADMIN_B, `SELECT 1 FROM public.${table} WHERE campaign_id = $1`, [campaignId])).length, 0, table);
      const changed = await asUser(db, ADMIN_B, `UPDATE public.${table} SET status = status WHERE campaign_id = $1`, [campaignId]);
      assert.equal(changed.affectedRows ?? 0, 0, table);
    }
  });
});

describe("rollback 042", () => {
  it("refuses while AI-materialised content exists and changes nothing", async () => {
    const db = await createDatabase();
    const { jobId } = await approvedPackage(db);
    const campaignId = await newCampaign(db);
    await materialize(db, { jobId, campaignId });
    const before = await snapshot(db);
    await assert.rejects(db.exec(rollback042()), /rollback_042_refused: AI-materialised content exists/);
    assert.deepEqual(await snapshot(db), before);
  });

  it("removes every 042 object when nothing was materialised, keeps manual content, and 042 re-applies", async () => {
    const db = await createDatabase();
    const campaignId = await newCampaign(db);
    await asUser(db, ADMIN, `INSERT INTO public.learning_modules (campaign_id, title) VALUES ($1, 'Manual')`, [campaignId]);
    await db.exec(rollback042());
    assert.equal(await functionInfo(db), undefined);
    assert.equal((await db.query(`SELECT to_regclass('public.campaign_ai_packages') AS r`)).rows[0].r, null);
    assert.equal(await count(db, `SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.learning_modules'::regclass AND attname = 'source_item_id' AND NOT attisdropped`), 0);
    assert.equal(await count(db, `SELECT count(*) FROM pg_trigger WHERE tgname LIKE 'guard_ai_%'`), 0);
    assert.equal(await count(db, `SELECT count(*) FROM public.learning_modules WHERE campaign_id = $1`, [campaignId]), 1);
    await assert.rejects(db.exec(rollback042()), /rollback_042_refused: migration 042 is not installed/);
    await db.exec(migration042());
    assert.equal((await functionInfo(db)).grants, "service_role:EXECUTE");
  });
});
