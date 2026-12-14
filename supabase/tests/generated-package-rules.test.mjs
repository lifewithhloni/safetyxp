// Phase 8 Task 2: the application's package rules (services/ai/generated-package-rules.ts) against the REAL
// migration 042. The real migration files 001-042 are applied to an in-process Postgres (PGlite) on a minimal
// Supabase stub. Each package goes through the real completion (034), approval (038) and copy (042) functions,
// so "accepted by the rules" is proven to mean "an approved package can be copied into a campaign".
// Never connects to any other database, and writes nothing to disk. No migration file is changed.
//
// Run: node --test supabase/tests/generated-package-rules.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
// Node runs this import-free TypeScript module directly (type stripping).
import { composeLessonContent, composeScenarioExplanation, findCampaignCopyIssues } from "../../services/ai/generated-package-rules.ts";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name) && name.slice(0, 3) <= "042").sort();
const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const ADMIN = "a0000000-0000-4000-8000-00000000000a";
const POLICY = "b0000000-0000-4000-8000-00000000000a";
const TYPES = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];
const TEXT = "Section 1. Workers must wear protective equipment in every marked area of the site at all times.";
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

const SUPABASE_STUB = `
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
  CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.role', true), '') $$;
  CREATE SCHEMA storage; GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
  CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL UNIQUE, owner uuid, created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(), public boolean DEFAULT false, avif_autodetection boolean DEFAULT false,
    file_size_limit bigint, allowed_mime_types text[], type text NOT NULL DEFAULT 'STANDARD');
  ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;
  CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text REFERENCES storage.buckets (id), name text,
    owner uuid, version text, metadata jsonb, UNIQUE (bucket_id, name));
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  GRANT ALL ON storage.objects TO anon, authenticated, service_role;
`;

let db;
before(async () => {
  db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS) {
    const sql = readFileSync(new URL(name, MIGRATIONS_DIR), "utf8");
    await db.exec(name.startsWith("001_") ? sql.replace(/create extension if not exists pgcrypto;/i, "") : sql);
    if (name.startsWith("001_")) {
      await db.exec(`
        INSERT INTO auth.users (id, email) VALUES ('${ADMIN}', 'admin@a.test');
        INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN}', '${COMPANY}', 'admin@a.test', 'A', 'Admin', 'admin');
        INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY}', '${COMPANY}', 'Policy');`);
    }
  }
});

async function service(sql, params) {
  await db.exec("SET ROLE service_role");
  try {
    return (await db.query(sql, params)).rows[0].r;
  } finally {
    await db.exec("RESET ROLE");
  }
}

const ref = { sourceDocumentId: "doc", sourceSection: "Section 1", sourcePage: null, sourceExcerpt: "Workers must wear protective equipment", sourceReference: "Policy - Section 1" };
const consequences = [{ option: "Ignore it", consequence: "Someone could be hurt." }, { option: "Stop and remind them", consequence: "The risk is removed." }];

/** A package as the worker stores it, including the Task 2 details. */
const validContent = () => ({
  lessons: [1, 2].map((n) => ({
    id: `lesson-${n}`, title: "PPE", description: "Why PPE matters", content: composeLessonContent("Wear PPE.", ["A visitor is given a helmet."], ["Wear PPE."], ["Explain PPE"]),
    workplaceExamples: ["A visitor is given a helmet."], keyTakeaways: ["Wear PPE."], estimatedMinutes: 8, learningObjectives: ["Explain PPE"], order: n, sourceReferences: [ref], status: "AI_GENERATED",
  })),
  quizQuestions: [1, 2].map((n) => ({ id: `quiz-${n}`, question: `When is PPE required (${n})?`, options: ["Never", "In every marked area"], correctAnswer: "In every marked area", explanation: "Section 1.", difficulty: "Easy", xpReward: 10, sourceReference: ref, status: "AI_GENERATED" })),
  scenarios: [1, 2].map((n) => ({
    id: `scenario-${n}`, title: "Missing helmet", situation: "A colleague has no helmet.", options: ["Ignore it", "Stop and remind them"], correctResponse: "Stop and remind them",
    explanation: composeScenarioExplanation("Section 1.", consequences), consequences, learningObjective: "Act on missing PPE", xpReward: 20, sourceReference: ref, status: "AI_GENERATED",
  })),
  flashcards: [1, 2].map((n) => ({ id: `flashcard-${n}`, front: "PPE?", back: "Protective equipment", category: "PPE", difficulty: "Hard", sourceReference: ref, status: "AI_GENERATED" })),
});

/** Completion, approval and copy through the real functions. Returns "copied" or migration 042's refusal. */
async function copyThroughDatabase(content) {
  const documentId = randomUUID();
  await db.query(`INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, processing_status, extracted_text, extraction_version, text_sha256, parser_versions)
    VALUES ($1, $2, $3, 'policy.pdf', $4, 'ready', $5, 2, $6, '{"test-parser":"1.0.0"}'::jsonb)`, [documentId, POLICY, COMPANY, `${COMPANY}/${POLICY}/${documentId}.pdf`, TEXT, sha(TEXT)]);
  const token = randomUUID();
  const jobId = (await db.query(`INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status, attempt_count, worker_token,
      claimed_at, lease_expires_at, generation_requested_at, source_text_sha256, source_extraction_version)
    VALUES ($1, $2, $3, $4, 'GENERATING', 1, $5, now(), now() + interval '10 minutes', now(), $6, 2) RETURNING id`, [COMPANY, POLICY, documentId, ADMIN, token, sha(TEXT)])).rows[0].id;
  const data = {
    summary: { shortSummary: "s" }, analysis: { title: "t" }, learning_objectives: ["o"], key_rules: [{ id: "rule-1" }],
    lessons: content.lessons, quiz_questions: content.quizQuestions, scenarios: content.scenarios, flashcards: content.flashcards,
    grounding: { grounded: true, confidence: 0.92, issues: [], sourceReferences: [ref] },
  };
  const entries = TYPES.map((type) => ({ content_type: type, content: { version: 1, prompt_version: "1.4", source_text_sha256: sha(TEXT), source_extraction_version: 2, data: data[type] } }));
  assert.equal(await service(`SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [jobId, token, JSON.stringify(entries)]), "completed");

  const hashes = Object.fromEntries((await db.query(`SELECT content_type, content_sha256 FROM public.generated_content WHERE job_id = $1`, [jobId])).rows.map((row) => [row.content_type, row.content_sha256]));
  const digest = sha(`${jobId.toLowerCase()}\n${TYPES.map((type) => `${type}:${hashes[type]}\n`).join("")}`);
  const decision = await service(`SELECT public.review_ai_generation_package($1, $2, 'approve', $3, NULL, NULL, NULL, $4) AS r`, [jobId, ADMIN, digest, randomUUID()]);
  assert.equal(decision.decision, "approved");

  const campaignId = randomUUID();
  await db.query(`INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline, status)
    VALUES ($1, $2, 'Campaign', now() + interval '30 days', now() + interval '28 days', 'draft')`, [campaignId, COMPANY]);
  try {
    const result = await service(`SELECT public.materialize_ai_generation_package($1, $2, $3, $4) AS r`, [ADMIN, COMPANY, jobId, campaignId]);
    assert.equal(result.created, true);
    return { outcome: "copied", campaignId };
  } catch (error) {
    return { outcome: String(error.message), campaignId };
  }
}

describe("package rules and migration 042", () => {
  it("a package the rules accept is approved and copied, with its examples, takeaways and consequences", async () => {
    const content = validContent();
    assert.deepEqual(findCampaignCopyIssues(content), []);
    const { outcome, campaignId } = await copyThroughDatabase(content);
    assert.equal(outcome, "copied");

    const lesson = (await db.query(`SELECT content, source_item_id, source_document_id IS NOT NULL AS linked FROM public.learning_modules WHERE campaign_id = $1 ORDER BY order_index`, [campaignId])).rows[0];
    assert.equal(lesson.content, "Learning Objective:\n- Explain PPE\n\nWear PPE.\n\nWorkplace examples:\n- A visitor is given a helmet.\n\nKey takeaways:\n- Wear PPE.");
    assert.equal(lesson.source_item_id, "lesson-1");
    assert.equal(lesson.linked, true);
    const scenario = (await db.query(`SELECT explanation FROM public.scenarios WHERE campaign_id = $1 LIMIT 1`, [campaignId])).rows[0];
    assert.match(scenario.explanation, /Possible consequences:\n- Ignore it: Someone could be hurt\./);
  });

  it("accepts the limits migration 042 accepts", async () => {
    const content = validContent();
    content.lessons[0].id = "x".repeat(200);
    Object.assign(content.lessons[0], { estimatedMinutes: 15, order: 2147483647 });
    Object.assign(content.quizQuestions[0], { id: "lesson-2", xpReward: 100 });
    content.scenarios[0].xpReward = 200;
    assert.deepEqual(findCampaignCopyIssues(content), []);
    assert.equal((await copyThroughDatabase(content)).outcome, "copied");
  });

  // Every refusal of migration 042 that depends on the content: without the rules, each of these packages
  // could be approved and then never copied (and its document never generated again).
  const REFUSED = [];
  const add = (label, change) => REFUSED.push([label, change]);
  for (const list of ["lessons", "quizQuestions", "scenarios", "flashcards"]) {
    add(`${list}: duplicate id`, (c) => { c[list][1].id = c[list][0].id; });
    add(`${list}: id of 201 characters`, (c) => { c[list][0].id = "x".repeat(201); });
    add(`${list}: whitespace-only id`, (c) => { c[list][0].id = "  "; });
    add(`${list}: empty list`, (c) => { c[list] = []; });
    add(`${list}: not a list`, (c) => { c[list] = {}; });
    add(`${list}: item is not an object`, (c) => { c[list][0] = "x"; });
  }
  for (const [list, fields] of [["lessons", ["title", "description", "content"]], ["quizQuestions", ["question", "explanation", "correctAnswer"]],
    ["scenarios", ["title", "situation", "explanation", "learningObjective", "correctResponse"]], ["flashcards", ["front", "back", "category"]]]) {
    for (const field of fields) {
      add(`${list}.${field}: whitespace only`, (c) => { c[list][0][field] = "   "; });
      add(`${list}.${field}: missing`, (c) => { delete c[list][0][field]; });
    }
  }
  for (const [list, field, values] of [["lessons", "estimatedMinutes", [4, 16, 7.5, "8"]], ["lessons", "order", [0, 2147483648]], ["quizQuestions", "xpReward", [0, 101]],
    ["scenarios", "xpReward", [0, 201]], ["quizQuestions", "difficulty", ["Trivial"]], ["flashcards", "difficulty", ["easy"]]]) {
    for (const value of values) add(`${list}.${field} = ${JSON.stringify(value)}`, (c) => { c[list][0][field] = value; });
  }
  add("lessons: no source reference", (c) => { c.lessons[0].sourceReferences = []; });
  for (const key of ["sourceDocumentId", "sourceSection", "sourceExcerpt", "sourceReference"]) {
    add(`lessons: blank ${key}`, (c) => { c.lessons[0].sourceReferences = [{ ...ref, [key]: " " }]; });
    add(`flashcards: blank ${key}`, (c) => { c.flashcards[0].sourceReference = { ...ref, [key]: " " }; });
  }
  for (const [list, answer] of [["quizQuestions", "correctAnswer"], ["scenarios", "correctResponse"]]) {
    add(`${list}: one option`, (c) => { c[list][0].options = [c[list][0][answer]]; });
    add(`${list}: blank option`, (c) => { c[list][0].options = [c[list][0][answer], "  "]; });
    add(`${list}: answer not an option`, (c) => { c[list][0][answer] = "Something else"; });
    add(`${list}: answer differs only in case`, (c) => { c[list][0][answer] = c[list][0][answer].toUpperCase(); });
  }

  it(`the rules refuse all ${REFUSED.length} packages that migration 042 refuses after approval`, async () => {
    for (const [label, change] of REFUSED) {
      const content = validContent();
      change(content);
      const { outcome } = await copyThroughDatabase(content);
      assert.notEqual(outcome, "copied", `${label}: expected migration 042 to refuse it`);
      assert.notEqual(findCampaignCopyIssues(content).length, 0, `${label}: migration 042 refuses it (${outcome}) but the rules accept it`);
    }
  });

  it("is deliberately stricter for repeated options and other kinds of whitespace", async () => {
    for (const change of [(c) => { c.quizQuestions[0].options = ["In every marked area", "In every marked area"]; }, (c) => { c.lessons[0].content = "\n\t"; }]) {
      const content = validContent();
      change(content);
      assert.equal((await copyThroughDatabase(content)).outcome, "copied");
      assert.notEqual(findCampaignCopyIssues(content).length, 0);
    }
  });
});
