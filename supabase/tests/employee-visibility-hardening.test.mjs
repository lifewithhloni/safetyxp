// Tests for migration 040 (employee visibility hardening, Stage R10.3-1B) and its rollback.
// Applies the real migration files 001-040 and the real 040 rollback to an in-process Postgres
// (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never connects
// to a Supabase project or any other database. Reads are made as the API roles do: SET ROLE
// authenticated (or anon) with the caller's id in request.jwt.claim.sub, inside a rolled-back
// transaction. Storage is modelled by the storage.objects policies only (no Storage API).
// Run: node --test supabase/tests/employee-visibility-hardening.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_040 = "040_employee_visibility_hardening.sql";
const ROLLBACK_040 = "040_employee_visibility_hardening.rollback.sql";
const migration040 = () => readFileSync(new URL(MIGRATION_040, MIGRATIONS_DIR), "utf8");
const rollback040 = () => readFileSync(new URL(ROLLBACK_040, ROLLBACKS_DIR), "utf8");
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const TEXT = "Section 1. Workers must wear protective equipment in every marked area of the site at all times.";
const CONTENT_TYPES = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];

const COMPANY_A = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const U = {
  adminA: "a0000000-0000-4000-8000-0000000000a1",
  superA: "a0000000-0000-4000-8000-0000000000a2",
  emp: "a0000000-0000-4000-8000-0000000000a3", // the participant
  unassigned: "a0000000-0000-4000-8000-0000000000a4",
  removed: "a0000000-0000-4000-8000-0000000000a5",
  inactive: "a0000000-0000-4000-8000-0000000000a6",
  overdue: "a0000000-0000-4000-8000-0000000000a7",
  adminB: "b0000000-0000-4000-8000-0000000000b1",
  empB: "b0000000-0000-4000-8000-0000000000b2",
};
const POLICY_A = "d0000000-0000-4000-8000-0000000000d1";
const POLICY_B = "d0000000-0000-4000-8000-0000000000d2";
const CAMPAIGN = {
  published: "e0000000-0000-4000-8000-0000000000e1",
  active: "e0000000-0000-4000-8000-0000000000e2",
  completed: "e0000000-0000-4000-8000-0000000000e3",
  archived: "e0000000-0000-4000-8000-0000000000e4",
  draft: "e0000000-0000-4000-8000-0000000000e5",
  unassigned: "e0000000-0000-4000-8000-0000000000e6",
  b: "e0000000-0000-4000-8000-0000000000e7",
};
const PARTICIPANT_CAMPAIGNS = ["published", "active", "completed", "archived"];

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
  GRANT EXECUTE ON FUNCTION auth.uid(), auth.role() TO anon, authenticated, service_role;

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

async function createDatabase(through) {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) await db.exec(migrationSql(name));
  return db;
}

/** Runs `sql` as `role` with the given user id as auth.uid(), inside a rolled-back transaction. */
async function asUser(db, userId, sql, params = [], role = "authenticated") {
  await db.exec("BEGIN");
  try {
    await db.exec(`SET LOCAL ROLE ${role}`);
    if (userId) await db.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId]);
    return await db.query(sql, params);
  } finally {
    await db.exec("ROLLBACK");
  }
}
const countAs = async (db, userId, sql, params = [], role = "authenticated") => Number(Object.values((await asUser(db, userId, sql, params, role)).rows[0])[0]);

/** Synthetic world: two companies, every campaign status, assigned/unassigned/removed/inactive/overdue employees. */
async function seed(db) {
  await db.exec(`
    INSERT INTO auth.users (id, email) SELECT u, u || '@example.test' FROM unnest(ARRAY['${Object.values(U).join("','")}']::uuid[]) u;
    INSERT INTO public.companies (id, name) VALUES ('${COMPANY_A}', 'A'), ('${COMPANY_B}', 'B');
    INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${U.adminA}', '${COMPANY_A}', 'a@a.test', 'A', 'Admin', 'admin');
    INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES
      ('${U.superA}', '${COMPANY_A}', 's@a.test', 'A', 'Super', 'super_admin'),
      ('${U.emp}', '${COMPANY_A}', 'e@a.test', 'A', 'Employee', 'employee'),
      ('${U.unassigned}', '${COMPANY_A}', 'u@a.test', 'A', 'Unassigned', 'employee'),
      ('${U.removed}', '${COMPANY_A}', 'r@a.test', 'A', 'Removed', 'employee'),
      ('${U.inactive}', '${COMPANY_A}', 'i@a.test', 'A', 'Inactive', 'employee'),
      ('${U.overdue}', '${COMPANY_A}', 'o@a.test', 'A', 'Overdue', 'employee');
    INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${U.adminB}', '${COMPANY_B}', 'a@b.test', 'B', 'Admin', 'admin');
    INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${U.empB}', '${COMPANY_B}', 'e@b.test', 'B', 'Employee', 'employee');
    INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY_A}', '${COMPANY_A}', 'Policy A'), ('${POLICY_B}', '${COMPANY_B}', 'Policy B');
  `);
  const status = { published: "published", active: "active", completed: "completed", archived: "archived", draft: "draft", unassigned: "published", b: "published" };
  for (const [key, id] of Object.entries(CAMPAIGN)) {
    const company = key === "b" ? COMPANY_B : COMPANY_A;
    await db.query(`INSERT INTO public.campaigns (id, company_id, policy_id, name, official_deadline, learning_deadline, status)
      VALUES ($1, $2, $3, $4, now() + interval '30 days', now() + interval '28 days', $5)`, [id, company, company === COMPANY_A ? POLICY_A : POLICY_B, `Campaign ${key}`, status[key]]);
    for (const [moduleStatus, cardStatus] of [["published", "active"], ["draft", "archived"]]) {
      const moduleId = (await db.query(`INSERT INTO public.learning_modules (campaign_id, title, content, status) VALUES ($1, $2, 'Lesson body', $3) RETURNING id`, [id, `${key} ${moduleStatus}`, moduleStatus])).rows[0].id;
      await db.query(`INSERT INTO public.flashcards (campaign_id, module_id, front, back, status) VALUES ($1, $2, 'Front', 'Back', $3)`, [id, moduleId, cardStatus]);
      await db.query(`INSERT INTO public.quiz_questions (campaign_id, module_id, question, options, correct_answer, explanation) VALUES ($1, $2, 'Q?', '["A","B"]', 'SECRET-ANSWER', 'Because')`, [id, moduleId]);
      await db.query(`INSERT INTO public.scenarios (campaign_id, module_id, title, situation, options, correct_response) VALUES ($1, $2, 'S', 'Situation', '["A","B"]', 'SECRET-RESPONSE')`, [id, moduleId]);
    }
  }
  const participants = [
    ...PARTICIPANT_CAMPAIGNS.map((key) => [CAMPAIGN[key], U.emp, key === "completed" ? "completed" : "active"]),
    [CAMPAIGN.draft, U.emp, "assigned"],
    [CAMPAIGN.published, U.inactive, "active"],
    [CAMPAIGN.active, U.overdue, "overdue"],
    [CAMPAIGN.published, U.removed, "active"],
    [CAMPAIGN.b, U.empB, "active"],
  ];
  for (const [campaign, employee, participantStatus] of participants) {
    await db.query(`INSERT INTO public.campaign_participants (campaign_id, employee_id, status) VALUES ($1, $2, $3)`, [campaign, employee, participantStatus]);
  }
  // The removed participant's row is removed (as an administrator removal would), and one account is deactivated.
  await db.query(`DELETE FROM public.campaign_participants WHERE employee_id = $1`, [U.removed]);
  await db.exec(`BEGIN;
    SELECT set_config('safetyxp.profile_state', '${U.inactive}:deactivate', true);
    UPDATE public.profiles SET deactivated_at = now(), deactivated_by = '${U.adminA}', deactivation_reason = 'other' WHERE id = '${U.inactive}';
    COMMIT;`);
  // Policy documents with their Storage objects, and a generated package per company.
  for (const [company, policy] of [[COMPANY_A, POLICY_A], [COMPANY_B, POLICY_B]]) {
    const documentId = randomUUID();
    const path = `${company}/${policy}/${documentId}.pdf`;
    await db.query(`INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, processing_status, extracted_text, extraction_version, text_sha256, parser_versions)
      VALUES ($1, $2, $3, 'policy.pdf', $4, 'ready', $5, 2, $6, '{"p":"1"}'::jsonb)`, [documentId, policy, company, path, TEXT, sha(TEXT)]);
    await db.query(`INSERT INTO storage.objects (bucket_id, name) VALUES ('policy-documents', $1)`, [path]);
    await generatedPackage(db, company, policy, documentId, company === COMPANY_A ? U.adminA : U.adminB);
  }
}

async function generatedPackage(db, company, policy, documentId, creator) {
  const token = randomUUID();
  const job = (await db.query(`INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status, attempt_count, worker_token,
      claimed_at, lease_expires_at, generation_requested_at, source_text_sha256, source_extraction_version)
    VALUES ($1, $2, $3, $4, 'GENERATING', 1, $5, now(), now() + interval '10 minutes', now(), $6, 2) RETURNING id`, [company, policy, documentId, creator, token, sha(TEXT)])).rows[0].id;
  const contents = CONTENT_TYPES.map((type) => ({ content_type: type, content: { version: 1, generated_at: "2026-11-20T08:00:00.000Z", prompt_version: "1.3",
    source_text_sha256: sha(TEXT), source_extraction_version: 2,
    data: type === "grounding" ? { grounded: true, confidence: 0.9, issues: [], sourceReferences: [{ sourceDocumentId: documentId, sourceSection: "S", sourcePage: 1, sourceExcerpt: "Workers must", sourceReference: "S" }] } : { type } } }));
  await db.exec("SET ROLE service_role");
  try {
    assert.equal((await db.query(`SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [job, token, JSON.stringify(contents)])).rows[0].r, "completed");
  } finally {
    await db.exec("RESET ROLE");
  }
  // Two rows of each package are made PUBLISHED as a pre-037 legacy per-row publish could have done:
  // one internal type (summary) and one employee-facing type (lessons).
  for (const type of ["summary", "lessons"]) {
    await db.exec(`BEGIN;
      SELECT set_config('safetyxp.review_transition', 'UNDER_REVIEW>APPROVED', true);
      UPDATE public.generated_content SET status = 'APPROVED' WHERE job_id = '${job}' AND content_type = '${type}';
      SELECT set_config('safetyxp.review_transition', 'APPROVED>PUBLISHED', true);
      UPDATE public.generated_content SET status = 'PUBLISHED' WHERE job_id = '${job}' AND content_type = '${type}';
      COMMIT;`);
  }
  return job;
}

/** What each role can read, as counts of rows (and of secret values) per table. */
async function visibility(db, userId, role = "authenticated") {
  const q = (sql) => countAs(db, userId, sql, [], role);
  const campaignIds = (await asUser(db, userId, `SELECT id FROM public.campaigns ORDER BY id`, [], role)).rows.map((r) => r.id);
  return {
    generatedContent: await q(`SELECT count(*) FROM public.generated_content`),
    publishedInternal: await q(`SELECT count(*) FROM public.generated_content WHERE status = 'PUBLISHED' AND content_type = 'summary'`),
    otherCompanyContent: await q(`SELECT count(*) FROM public.generated_content WHERE company_id <> (SELECT company_id FROM public.profiles WHERE id = '${userId ?? U.adminA}')`),
    campaigns: Object.entries(CAMPAIGN).filter(([, id]) => campaignIds.includes(id)).map(([key]) => key).sort(),
    participantRows: await q(`SELECT count(*) FROM public.campaign_participants`),
    otherEmployeesParticipation: await q(`SELECT count(*) FROM public.campaign_participants WHERE employee_id <> '${userId ?? U.adminA}'`),
    modules: await q(`SELECT count(*) FROM public.learning_modules`),
    draftModules: await q(`SELECT count(*) FROM public.learning_modules WHERE status <> 'published'`),
    flashcards: await q(`SELECT count(*) FROM public.flashcards`),
    archivedFlashcards: await q(`SELECT count(*) FROM public.flashcards WHERE status <> 'active'`),
    quizAnswers: await q(`SELECT count(*) FROM public.quiz_questions WHERE correct_answer = 'SECRET-ANSWER'`),
    scenarioResponses: await q(`SELECT count(*) FROM public.scenarios WHERE correct_response = 'SECRET-RESPONSE'`),
    documents: await q(`SELECT count(*) FROM public.policy_documents`),
    documentSecrets: await q(`SELECT count(*) FROM public.policy_documents WHERE extracted_text IS NOT NULL OR text_sha256 IS NOT NULL OR storage_path IS NOT NULL`),
    storageObjects: await q(`SELECT count(*) FROM storage.objects WHERE bucket_id = 'policy-documents'`),
  };
}

const NOTHING = {
  generatedContent: 0, publishedInternal: 0, otherCompanyContent: 0, campaigns: [], participantRows: 0, otherEmployeesParticipation: 0,
  modules: 0, draftModules: 0, flashcards: 0, archivedFlashcards: 0, quizAnswers: 0, scenarioResponses: 0, documents: 0, documentSecrets: 0, storageObjects: 0,
};

// ---------------------------------------------------------------------------------------------

describe("migration 040: files", () => {
  it("follows migration 039, with a rollback", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.equal(prefixes.indexOf("040"), prefixes.indexOf("039") + 1);
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_040));
  });
});

describe("migration 040: employee visibility", () => {
  let db;
  let before040;
  before(async () => {
    db = await createDatabase("039");
    await seed(db);
    before040 = {
      emp: await visibility(db, U.emp),
      unassigned: await visibility(db, U.unassigned),
      empB: await visibility(db, U.empB),
    };
    await db.exec(migration040());
  });

  it("baseline: before 040 an employee could read every exposure S1-S4 (company-wide)", () => {
    const e = before040.unassigned;
    assert.equal(e.generatedContent, 2, "PUBLISHED summary + lessons of the own company");
    assert.equal(e.publishedInternal, 1);
    assert.deepEqual(e.campaigns, ["active", "archived", "completed", "draft", "published", "unassigned"]);
    // Already prevented before 040 (correcting the R10.3-0/1A audits): the 013 policy joins profiles under the
    // caller's own RLS, and employees can read only their own profile, so only their own rows ever matched.
    assert.equal(e.otherEmployeesParticipation, 0);
    assert.equal(before040.emp.otherEmployeesParticipation, 0);
    assert.equal(before040.emp.participantRows, 5, "own rows, including the draft campaign's");
    assert.equal(e.modules, 12);
    assert.equal(e.quizAnswers, 12);
    assert.equal(e.scenarioResponses, 12);
    assert.equal(e.documents, 1);
    assert.equal(e.documentSecrets, 1);
    assert.equal(e.storageObjects, 1, "the original document object, through Storage policy 027");
  });

  it("S1: employees read no generated_content, PUBLISHED internal or employee-facing, own or other company", async () => {
    for (const user of [U.emp, U.unassigned, U.overdue, U.empB]) {
      const v = await visibility(db, user);
      assert.equal(v.generatedContent, 0, user);
      assert.equal(v.publishedInternal, 0, user);
    }
  });

  it("S1: administrators read their own company's generated content only", async () => {
    for (const admin of [U.adminA, U.superA]) {
      assert.equal(await countAs(db, admin, `SELECT count(*) FROM public.generated_content`), 9, admin);
      assert.equal(await countAs(db, admin, `SELECT count(*) FROM public.generated_content WHERE company_id = '${COMPANY_B}'`), 0, admin);
    }
    assert.equal(await countAs(db, U.adminB, `SELECT count(*) FROM public.generated_content WHERE company_id = '${COMPANY_B}'`), 9);
    assert.equal(await countAs(db, U.adminB, `SELECT count(*) FROM public.generated_content WHERE company_id = '${COMPANY_A}'`), 0);
  });

  it("S2: a participant reads exactly their published, active, completed and archived campaigns (never draft or unassigned)", async () => {
    const v = await visibility(db, U.emp);
    assert.deepEqual(v.campaigns, ["active", "archived", "completed", "published"]);
    assert.equal(v.participantRows, 4, "own rows of the four visible campaigns (the draft participation is hidden)");
    assert.equal(v.otherEmployeesParticipation, 0);
    assert.equal(v.modules, 4, "the published module of each visible campaign");
    assert.equal(v.draftModules, 0);
    assert.equal(v.flashcards, 4, "the active flashcard of each visible campaign");
    assert.equal(v.archivedFlashcards, 0);
  });

  it("S2: archived and completed campaigns stay readable by their existing participants, with their published modules and active flashcards", async () => {
    for (const key of ["archived", "completed"]) {
      const id = CAMPAIGN[key];
      assert.equal(await countAs(db, U.emp, `SELECT count(*) FROM public.campaigns WHERE id = $1`, [id]), 1, key);
      assert.equal(await countAs(db, U.emp, `SELECT count(*) FROM public.learning_modules WHERE campaign_id = $1`, [id]), 1, key);
      assert.equal(await countAs(db, U.emp, `SELECT count(*) FROM public.flashcards WHERE campaign_id = $1`, [id]), 1, key);
      assert.equal(await countAs(db, U.emp, `SELECT count(*) FROM public.campaign_participants WHERE campaign_id = $1`, [id]), 1, key);
    }
    // Archival does not create access: the unassigned employee still sees nothing of the archived campaign.
    assert.equal(await countAs(db, U.unassigned, `SELECT count(*) FROM public.campaigns WHERE id = $1`, [CAMPAIGN.archived]), 0);
  });

  it("S2: overdue and completed participant rows remain readable to their own employee", async () => {
    assert.equal(await countAs(db, U.overdue, `SELECT count(*) FROM public.campaign_participants WHERE status = 'overdue'`), 1);
    assert.equal(await countAs(db, U.emp, `SELECT count(*) FROM public.campaign_participants WHERE status = 'completed'`), 1);
    assert.deepEqual((await visibility(db, U.overdue)).campaigns, ["active"]);
  });

  it("S2: unassigned, removed, inactive, other-company and anonymous callers read no campaign or content", async () => {
    for (const user of [U.unassigned, U.removed, U.inactive]) assert.deepEqual(await visibility(db, user), NOTHING, user);
    const b = await visibility(db, U.empB);
    assert.deepEqual(b.campaigns, ["b"], "company B's participant sees only their own company's campaign");
    assert.equal(await countAs(db, U.empB, `SELECT count(*) FROM public.campaigns WHERE company_id = '${COMPANY_A}'`), 0);
    assert.deepEqual(await visibility(db, null, "anon"), NOTHING);
    assert.deepEqual(await visibility(db, null), NOTHING, "authenticated without a user id");
  });

  it("S2: administrators keep company-scoped access to campaigns, participants, modules and flashcards", async () => {
    for (const admin of [U.adminA, U.superA]) {
      assert.equal(await countAs(db, admin, `SELECT count(*) FROM public.campaigns`), 6, admin);
      assert.equal(await countAs(db, admin, `SELECT count(*) FROM public.campaign_participants`), 7, admin);
      assert.equal(await countAs(db, admin, `SELECT count(*) FROM public.learning_modules`), 12, admin);
      assert.equal(await countAs(db, admin, `SELECT count(*) FROM public.flashcards`), 12, admin);
      assert.equal(await countAs(db, admin, `SELECT count(*) FROM public.campaigns WHERE company_id = '${COMPANY_B}'`), 0, admin);
    }
    assert.equal(await countAs(db, U.adminB, `SELECT count(*) FROM public.campaign_participants`), 1);
  });

  it("S3: no employee reads quiz questions or scenarios (and so no correct answer or response); administrators and service_role do", async () => {
    for (const user of [U.emp, U.overdue, U.unassigned, U.empB]) {
      assert.equal(await countAs(db, user, `SELECT count(*) FROM public.quiz_questions`), 0, user);
      assert.equal(await countAs(db, user, `SELECT count(*) FROM public.scenarios`), 0, user);
    }
    assert.equal(await countAs(db, U.adminA, `SELECT count(*) FROM public.quiz_questions WHERE correct_answer = 'SECRET-ANSWER'`), 12);
    assert.equal(await countAs(db, U.superA, `SELECT count(*) FROM public.scenarios WHERE correct_response = 'SECRET-RESPONSE'`), 12);
    assert.equal(await countAs(db, null, `SELECT count(*) FROM public.quiz_questions`, [], "service_role"), 14);
  });

  it("S3: migration 024's answer-table write lockdown is intact (employees cannot write answers; service_role can)", async () => {
    const question = (await db.query(`SELECT id FROM public.quiz_questions WHERE campaign_id = $1 LIMIT 1`, [CAMPAIGN.published])).rows[0].id;
    await assert.rejects(asUser(db, U.emp, `INSERT INTO public.quiz_answers (company_id, employee_id, campaign_id, quiz_question_id, selected_answer) VALUES ($1, $2, $3, $4, 'A')`,
      [COMPANY_A, U.emp, CAMPAIGN.published, question]), /permission denied/);
    const inserted = await asUser(db, null, `INSERT INTO public.quiz_answers (company_id, employee_id, campaign_id, quiz_question_id, selected_answer) VALUES ($1, $2, $3, $4, 'A') RETURNING id`,
      [COMPANY_A, U.emp, CAMPAIGN.published, question], "service_role");
    assert.equal(inserted.rows.length, 1);
  });

  it("S4: employees read no policy document row, text, hash or storage path, and no policy-documents Storage object", async () => {
    for (const user of [U.emp, U.unassigned, U.overdue, U.empB, U.inactive]) {
      const v = await visibility(db, user);
      assert.equal(v.documents, 0, user);
      assert.equal(v.documentSecrets, 0, user);
      assert.equal(v.storageObjects, 0, user);
    }
  });

  it("S4: administrators read their own company's documents (with extracted text) and Storage objects only; service_role reads all", async () => {
    for (const admin of [U.adminA, U.superA]) {
      assert.equal(await countAs(db, admin, `SELECT count(*) FROM public.policy_documents WHERE extracted_text IS NOT NULL AND text_sha256 IS NOT NULL`), 1, admin);
      assert.equal(await countAs(db, admin, `SELECT count(*) FROM storage.objects WHERE bucket_id = 'policy-documents'`), 1, admin);
      assert.equal(await countAs(db, admin, `SELECT count(*) FROM public.policy_documents WHERE company_id = '${COMPANY_B}'`), 0, admin);
    }
    assert.equal(await countAs(db, U.adminB, `SELECT count(*) FROM public.policy_documents WHERE company_id = '${COMPANY_A}'`), 0);
    assert.equal(await countAs(db, null, `SELECT count(*) FROM public.policy_documents WHERE extracted_text IS NOT NULL`, [], "service_role"), 2);
  });

  it("the helper: SECURITY DEFINER, empty search_path, executable by authenticated only, boolean about the caller only", async () => {
    const fn = (await db.query(`SELECT p.prosecdef, p.provolatile, p.proconfig::text AS config, p.prorettype::regtype::text AS returns,
      (SELECT string_agg(CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type, ',') FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS grants
      FROM pg_proc p WHERE p.oid = 'public.is_campaign_participant(uuid)'::regprocedure`)).rows[0];
    assert.deepEqual(fn, { prosecdef: true, provolatile: "s", config: '{"search_path=\\"\\""}', returns: "boolean", grants: "authenticated:EXECUTE" });
    await assert.rejects(asUser(db, null, `SELECT public.is_campaign_participant($1)`, [CAMPAIGN.published], "anon"), /permission denied/);
    await assert.rejects(asUser(db, null, `SELECT public.is_campaign_participant($1)`, [CAMPAIGN.published], "service_role"), /permission denied/);
    const ask = async (user, campaign) => (await asUser(db, user, `SELECT public.is_campaign_participant($1) AS v`, [campaign])).rows[0].v;
    assert.equal(await ask(U.emp, CAMPAIGN.archived), true);
    assert.equal(await ask(U.emp, CAMPAIGN.draft), false);
    assert.equal(await ask(U.unassigned, CAMPAIGN.published), false);
    assert.equal(await ask(U.inactive, CAMPAIGN.published), false);
    assert.equal(await ask(U.adminA, CAMPAIGN.published), false, "administrators are not participants");
    assert.equal(await ask(U.emp, randomUUID()), false);
  });

  it("regression: worker completion and the administrator's package read (job, rows, policy document with text) still work", async () => {
    const documentId = (await db.query(`SELECT id FROM public.policy_documents WHERE company_id = $1`, [COMPANY_A])).rows[0].id;
    // One active job per document (migration 015): retire the seeded job first, then generate again.
    await db.exec(`UPDATE public.ai_generation_jobs SET status = 'FAILED' WHERE company_id = '${COMPANY_A}' AND policy_document_id = '${documentId}'`);
    const job = await generatedPackage(db, COMPANY_A, POLICY_A, documentId, U.adminA);
    assert.equal(await countAs(db, U.adminA, `SELECT count(*) FROM public.generated_content WHERE job_id = $1`, [job]), 9);
    assert.equal(await countAs(db, U.adminA, `SELECT count(*) FROM public.policy_documents WHERE id = $1 AND extracted_text IS NOT NULL AND text_sha256 IS NOT NULL`, [documentId]), 1);
    assert.equal(await countAs(db, U.adminA, `SELECT count(*) FROM public.ai_generation_jobs WHERE id = $1`, [job]), 1);
    assert.equal(await countAs(db, U.emp, `SELECT count(*) FROM public.generated_content WHERE job_id = $1`, [job]), 0);
  });

  it("regression: a fully reviewable package is approved and another rejected through migration 038 as service_role", async () => {
    const make = async () => {
      const documentId = randomUUID();
      await db.query(`INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, processing_status, extracted_text, extraction_version, text_sha256, parser_versions)
        VALUES ($1, $2, $3, 'p.pdf', $4, 'ready', $5, 2, $6, '{"p":"1"}'::jsonb)`, [documentId, POLICY_A, COMPANY_A, `${COMPANY_A}/${POLICY_A}/${documentId}.pdf`, TEXT, sha(TEXT)]);
      const token = randomUUID();
      const job = (await db.query(`INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status, attempt_count, worker_token,
          claimed_at, lease_expires_at, generation_requested_at, source_text_sha256, source_extraction_version)
        VALUES ($1, $2, $3, $4, 'GENERATING', 1, $5, now(), now() + interval '10 minutes', now(), $6, 2) RETURNING id`, [COMPANY_A, POLICY_A, documentId, U.adminA, token, sha(TEXT)])).rows[0].id;
      const contents = CONTENT_TYPES.map((type) => ({ content_type: type, content: { version: 1, generated_at: "2026-11-20T08:00:00.000Z", prompt_version: "1.3", source_text_sha256: sha(TEXT), source_extraction_version: 2,
        data: type === "grounding" ? { grounded: true, confidence: 0.9, issues: [], sourceReferences: [{ sourceDocumentId: documentId, sourceSection: "S", sourcePage: 1, sourceExcerpt: "W", sourceReference: "S" }] } : { type, job: randomUUID() } } }));
      await db.exec("SET ROLE service_role");
      try { await db.query(`SELECT public.complete_ai_generation_job($1, $2, $3::jsonb)`, [job, token, JSON.stringify(contents)]); } finally { await db.exec("RESET ROLE"); }
      const rows = (await db.query(`SELECT content_type, content_sha256 FROM public.generated_content WHERE job_id = $1`, [job])).rows;
      const byType = Object.fromEntries(rows.map((r) => [r.content_type, r.content_sha256]));
      return { job, digest: sha(`${job}\n${CONTENT_TYPES.map((t) => `${t}:${byType[t]}\n`).join("")}`) };
    };
    const a = await make();
    await db.exec("SET ROLE service_role");
    try {
      assert.equal((await db.query(`SELECT public.review_ai_generation_package($1, $2, 'approve', $3, NULL, NULL, NULL, $4) AS r`, [a.job, U.adminA, a.digest, randomUUID()])).rows[0].r.status, "APPROVED");
    } finally { await db.exec("RESET ROLE"); }
    const b = await make();
    await db.exec("SET ROLE service_role");
    try {
      assert.equal((await db.query(`SELECT public.review_ai_generation_package($1, $2, 'reject', $3, NULL, NULL, 'Not usable for training.', $4) AS r`, [b.job, U.adminA, b.digest, randomUUID()])).rows[0].r.status, "REJECTED");
    } finally { await db.exec("RESET ROLE"); }
    // Employees still see none of it.
    assert.equal(await countAs(db, U.emp, `SELECT count(*) FROM public.generated_content`), 0);
  });

  it("regression: administrators still manage campaigns, modules and assignments through their own session", async () => {
    await db.exec("BEGIN");
    try {
      await db.exec("SET LOCAL ROLE authenticated");
      await db.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [U.adminA]);
      const campaign = (await db.query(`INSERT INTO public.campaigns (company_id, policy_id, name, official_deadline, learning_deadline) VALUES ($1, $2, 'New', now() + interval '9 days', now() + interval '8 days') RETURNING id`, [COMPANY_A, POLICY_A])).rows[0].id;
      await db.query(`INSERT INTO public.learning_modules (campaign_id, title) VALUES ($1, 'Module')`, [campaign]);
      await db.query(`INSERT INTO public.campaign_participants (campaign_id, employee_id) VALUES ($1, $2)`, [campaign, U.unassigned]);
      assert.equal(Number((await db.query(`SELECT count(*) AS n FROM public.campaign_participants WHERE campaign_id = $1`, [campaign])).rows[0].n), 1);
      await db.query(`UPDATE public.campaigns SET status = 'published' WHERE id = $1`, [campaign]);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("the restrictive Active users only policies and every administrator FOR ALL policy are unchanged", async () => {
    const rows = (await db.query(`SELECT tablename || ':' || policyname AS p FROM pg_policies WHERE schemaname = 'public'
      AND tablename IN ('campaign_participants','campaigns','flashcards','generated_content','learning_modules','policy_documents','quiz_questions','scenarios')
      AND (policyname = 'Active users only' OR cmd = 'ALL' OR cmd = 'INSERT') ORDER BY 1`)).rows.map((r) => r.p);
    assert.deepEqual(rows, [
      "campaign_participants:Active users only", "campaign_participants:Admins can assign campaign participants",
      "campaigns:Active users only", "campaigns:Admins can manage company campaigns",
      "flashcards:Active users only", "flashcards:Admins can manage flashcards",
      "generated_content:Active users only",
      "learning_modules:Active users only", "learning_modules:Admins can manage learning modules",
      "policy_documents:Active users only",
      "quiz_questions:Active users only", "quiz_questions:Admins can manage quiz questions",
      "scenarios:Active users only", "scenarios:Admins can manage scenarios",
    ]);
  });
});

describe("migration 040: preconditions", () => {
  const drifts = [
    ["an extra policy on an affected table", `CREATE POLICY "extra" ON public.flashcards FOR SELECT USING (true)`],
    ["a changed original policy", `DROP POLICY "Users can read company scenarios" ON public.scenarios; CREATE POLICY "Users can read company scenarios" ON public.scenarios FOR SELECT USING (true)`],
    ["a missing original policy", `DROP POLICY "Users can read company campaigns" ON public.campaigns`],
    ["a changed administrator policy", `DROP POLICY "Admins can manage learning modules" ON public.learning_modules`],
    ["an altered is_company_admin", `CREATE OR REPLACE FUNCTION public.is_company_admin(company_id_input uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$ SELECT true $$`],
    ["an existing helper", `CREATE FUNCTION public.is_campaign_participant(p_campaign_id uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$`],
    ["RLS disabled on a table", `ALTER TABLE public.quiz_questions DISABLE ROW LEVEL SECURITY`],
  ];
  for (const [label, sql] of drifts) {
    it(`refuses with ${label}, and changes nothing`, async () => {
      const db = await createDatabase("039");
      await db.exec(sql);
      const before = (await db.query(`SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public'`)).rows[0].n;
      await assert.rejects(db.exec(migration040()), /migration_040_refused/);
      assert.equal((await db.query(`SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public'`)).rows[0].n, before);
    });
  }

  it("refuses to apply twice, and without migration 039", async () => {
    const twice = await createDatabase("040");
    await assert.rejects(twice.exec(migration040()), /migration_040_refused/);
    const early = await createDatabase("038");
    await assert.rejects(early.exec(migration040()), /migration_040_refused: migrations 037, 038 and 039 are not installed/);
  });
});

describe("rollback 040", () => {
  it("restores exactly the original policies, removes the helper, and restores the former (exposed) visibility", async () => {
    const db = await createDatabase("039");
    await seed(db);
    const policies = async () => (await db.query(`SELECT tablename || '|' || policyname || '|' || permissive || '|' || array_to_string(roles, ',') || '|' || cmd
      || '|' || coalesce(md5(qual), '') || '|' || coalesce(md5(with_check), '') AS p FROM pg_policies WHERE schemaname = 'public' ORDER BY 1`)).rows.map((r) => r.p);
    const original = await policies();
    const originalVisibility = { emp: await visibility(db, U.emp), unassigned: await visibility(db, U.unassigned), adminA: await visibility(db, U.adminA) };
    await db.exec(migration040());
    await db.exec(rollback040());
    assert.deepEqual(await policies(), original);
    assert.equal((await db.query(`SELECT to_regproc('public.is_campaign_participant') AS f`)).rows[0].f, null);
    assert.deepEqual({ emp: await visibility(db, U.emp), unassigned: await visibility(db, U.unassigned), adminA: await visibility(db, U.adminA) }, originalVisibility);
  });

  it("refuses unless migration 040 is installed exactly (and when run twice), changing nothing", async () => {
    for (const setup of [async () => createDatabase("039"), async () => { const db = await createDatabase("040"); await db.exec(rollback040()); return db; },
      async () => { const db = await createDatabase("040"); await db.exec(`CREATE POLICY "extra" ON public.campaigns FOR SELECT USING (false)`); return db; }]) {
      const db = await setup();
      const before = (await db.query(`SELECT count(*)::int AS n FROM pg_policies`)).rows[0].n;
      await assert.rejects(db.exec(rollback040()), /rollback_040_refused/);
      await db.exec("ROLLBACK");
      assert.equal((await db.query(`SELECT count(*)::int AS n FROM pg_policies`)).rows[0].n, before);
    }
  });

  it("migration 040 can be re-applied after the rollback", async () => {
    const db = await createDatabase("040");
    await db.exec(rollback040());
    await db.exec(migration040());
    assert.notEqual((await db.query(`SELECT to_regprocedure('public.is_campaign_participant(uuid)') AS f`)).rows[0].f, null);
  });
});
