// Regression tests for the ai_generation_jobs RLS, privileges, and uniqueness
// rules. Runs the real migration files (004, 014-017) against an in-process
// Postgres (PGlite) on top of a minimal stub of the Supabase schema and roles.
// Covers the Phase 8 layer alone; phase8-security-integration.test.mjs runs the
// full 001-023 chain. Never connects to a Supabase project. Run: npm run test:migrations
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = (name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8");

const COMPANY_A = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN_A = "a0000000-0000-4000-8000-00000000000a";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000b";
const EMPLOYEE_A = "a0000000-0000-4000-8000-0000000000e1";
const POLICY_A = "b0000000-0000-4000-8000-00000000000a";
const POLICY_B = "b0000000-0000-4000-8000-00000000000b";
const DOC_A = "d0000000-0000-4000-8000-00000000000a";
const DOC_B = "d0000000-0000-4000-8000-00000000000b";
const ALL_MIGRATIONS = [
  "004_phase7h_ai_generation.sql",
  "014_phase8_durable_ai_jobs.sql",
  "015_phase8_ai_job_access_and_enqueue.sql",
  "016_phase8_job_review_lifecycle_and_content_job_link.sql",
  "017_phase8_legacy_job_safety.sql",
];
const CONTENT_TYPES = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];
const PERMISSION_DENIED = /permission denied/;

// The parts of 001 and the Supabase platform that 004/014/015 depend on.
const SUPABASE_STUB = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN BYPASSRLS;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  -- Supabase's default grants: API roles get every privilege on new objects; RLS does the gating.
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

  CREATE SCHEMA auth;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE TABLE auth.users (id uuid PRIMARY KEY);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
    AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

  CREATE TABLE public.companies (id uuid PRIMARY KEY);
  CREATE TABLE public.profiles (id uuid PRIMARY KEY, company_id uuid REFERENCES public.companies(id), role text NOT NULL);
  CREATE TABLE public.policies (id uuid PRIMARY KEY, company_id uuid NOT NULL REFERENCES public.companies(id), title text NOT NULL);
  CREATE TABLE public.policy_documents (id uuid PRIMARY KEY, policy_id uuid NOT NULL REFERENCES public.policies(id), company_id uuid NOT NULL REFERENCES public.companies(id));
  CREATE TABLE public.campaigns (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL REFERENCES public.companies(id), policy_id uuid REFERENCES public.policies(id));
  CREATE TABLE public.generated_content (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
    policy_id uuid REFERENCES public.policies(id) ON DELETE SET NULL,
    campaign_id uuid REFERENCES public.campaigns(id) ON DELETE SET NULL,
    content_type text NOT NULL,
    content jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL DEFAULT 'AI_GENERATED' CHECK (status IN ('AI_GENERATED','UNDER_REVIEW','APPROVED','REJECTED','PUBLISHED')),
    source_document_id uuid,
    created_by uuid REFERENCES auth.users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  -- generated_content RLS exactly as in 002_rls_policies.sql (004 later replaces the read policy).
  ALTER TABLE generated_content ENABLE ROW LEVEL SECURITY;
  CREATE POLICY "Users can read generated content in their company"
  ON public.generated_content
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.company_id = generated_content.company_id
    )
  );
  CREATE POLICY "Admins can manage generated content"
  ON public.generated_content
  FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.company_id = generated_content.company_id
        AND p.role IN ('admin','super_admin')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.company_id = generated_content.company_id
        AND p.role IN ('admin','super_admin')
    )
  );

  INSERT INTO public.companies (id) VALUES ('${COMPANY_A}'), ('${COMPANY_B}');
  INSERT INTO auth.users (id) VALUES ('${ADMIN_A}'), ('${ADMIN_B}'), ('${EMPLOYEE_A}');
  INSERT INTO public.profiles (id, company_id, role) VALUES
    ('${ADMIN_A}', '${COMPANY_A}', 'admin'),
    ('${ADMIN_B}', '${COMPANY_B}', 'admin'),
    ('${EMPLOYEE_A}', '${COMPANY_A}', 'employee');
  INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY_A}', '${COMPANY_A}', 'A'), ('${POLICY_B}', '${COMPANY_B}', 'B');
  INSERT INTO public.policy_documents (id, policy_id, company_id) VALUES ('${DOC_A}', '${POLICY_A}', '${COMPANY_A}'), ('${DOC_B}', '${POLICY_B}', '${COMPANY_B}');
`;

async function createDatabase(migrations) {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of migrations) {
    await applyMigration(db, name);
  }
  return db;
}

const applied = new WeakMap();

async function applyMigration(db, name) {
  await db.exec(migration(name));
  applied.set(db, [...(applied.get(db) ?? []), name]);
}

const jobForA = { company: COMPANY_A, policy: POLICY_A, doc: DOC_A, createdBy: ADMIN_A };

/**
 * Inserts a job as the service role would. Once 017 is applied, jobs are marked as
 * explicitly requested unless `requested: false` (the generate route sets this).
 */
async function insertJob(db, { company, policy, doc, createdBy, status = "QUEUED", requested = true }) {
  const has017 = (applied.get(db) ?? []).includes("017_phase8_legacy_job_safety.sql");
  const result = has017
    ? await db.query(
      `INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status, generation_requested_at)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::boolean THEN now() END) RETURNING id`,
      [company, policy, doc, createdBy, status, requested]
    )
    : await db.query(
      `INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [company, policy, doc, createdBy, status]
    );
  return result.rows[0].id;
}

/** Runs a query as an API role, the way PostgREST does, then restores the superuser session. */
async function runAs(db, role, userId, sql, params = []) {
  await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [userId ?? ""]);
  await db.exec(`SET ROLE ${role}`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("RESET ROLE");
  }
}

describe("ai_generation_jobs access after migration 015", () => {
  let db;
  let jobA;
  let jobB;

  before(async () => {
    db = await createDatabase(ALL_MIGRATIONS);
    jobA = await insertJob(db, jobForA);
    jobB = await insertJob(db, { company: COMPANY_B, policy: POLICY_B, doc: DOC_B, createdBy: ADMIN_B });
  });

  after(async () => {
    await db?.close();
  });

  it("lets an admin read their company's job with the columns the jobs API selects", async () => {
    const result = await runAs(db, "authenticated", ADMIN_A,
      `SELECT id, status, last_message, created_at, updated_at, policy_id, policy_document_id, attempt_count
       FROM public.ai_generation_jobs WHERE id = $1 AND company_id = $2`, [jobA, COMPANY_A]);

    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].status, "QUEUED");
  });

  it("hides other companies' jobs from an admin", async () => {
    const result = await runAs(db, "authenticated", ADMIN_A, `SELECT id FROM public.ai_generation_jobs`);

    assert.deepEqual(result.rows, [{ id: jobA }]);
    assert.ok(!result.rows.some((row) => row.id === jobB));
  });

  it("hides all jobs from employees", async () => {
    const result = await runAs(db, "authenticated", EMPLOYEE_A, `SELECT id FROM public.ai_generation_jobs`);

    assert.deepEqual(result.rows, []);
  });

  for (const column of ["worker_token", "lease_expires_at", "claimed_at", "next_attempt_at"]) {
    it(`does not expose ${column} to authenticated users`, async () => {
      await assert.rejects(runAs(db, "authenticated", ADMIN_A, `SELECT ${column} FROM public.ai_generation_jobs WHERE id = $1`, [jobA]), PERMISSION_DENIED);
    });
  }

  for (const [label, assignment] of [
    ["status", "status = 'READY_FOR_REVIEW'"],
    ["retry count", "attempt_count = 0"],
    ["worker token", "worker_token = gen_random_uuid()"],
    ["lease expiry", "lease_expires_at = now() + interval '1 day'"],
    ["claim time", "claimed_at = now()"],
    ["retry schedule", "next_attempt_at = NULL"],
    ["last message", "last_message = 'tampered'"],
  ]) {
    it(`rejects an admin updating the job ${label} directly`, async () => {
      await assert.rejects(runAs(db, "authenticated", ADMIN_A, `UPDATE public.ai_generation_jobs SET ${assignment} WHERE id = $1`, [jobA]), PERMISSION_DENIED);
    });
  }

  it("rejects an admin inserting or deleting jobs directly", async () => {
    await assert.rejects(runAs(db, "authenticated", ADMIN_A,
      `INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by) VALUES ($1, $2, $3, $4)`,
      [COMPANY_A, POLICY_A, DOC_A, ADMIN_A]), PERMISSION_DENIED);
    await assert.rejects(runAs(db, "authenticated", ADMIN_A, `DELETE FROM public.ai_generation_jobs WHERE id = $1`, [jobA]), PERMISSION_DENIED);
  });

  it("denies anonymous access entirely", async () => {
    await assert.rejects(runAs(db, "anon", null, `SELECT id FROM public.ai_generation_jobs`), PERMISSION_DENIED);
    await assert.rejects(runAs(db, "anon", null, `UPDATE public.ai_generation_jobs SET status = 'FAILED'`), PERMISSION_DENIED);
  });

  it("leaves the job untouched after the rejected mutations", async () => {
    const result = await db.query(`SELECT status, attempt_count, worker_token, last_message FROM public.ai_generation_jobs WHERE id = $1`, [jobA]);

    assert.deepEqual(result.rows[0], { status: "QUEUED", attempt_count: 0, worker_token: null, last_message: null });
  });

  it("still lets service_role run the worker protocol", async () => {
    const token = "10000000-0000-4000-8000-000000000001";
    const claimed = await runAs(db, "service_role", null, `SELECT id FROM public.claim_ai_generation_jobs($1, 5, 600)`, [token]);
    assert.deepEqual(claimed.rows.map((row) => row.id).sort(), [jobA, jobB].sort());

    const advanced = await runAs(db, "service_role", null, `SELECT public.advance_ai_generation_job($1, $2, 'GENERATING', 'gen', 600) AS ok`, [jobA, token]);
    assert.equal(advanced.rows[0].ok, true);

    const failed = await runAs(db, "service_role", null, `SELECT public.fail_ai_generation_job($1, $2, 'boom', true, 0) AS r`, [jobA, token]);
    assert.equal(failed.rows[0].r, "QUEUED");
  });

  it("keeps the worker RPCs unavailable to authenticated users", async () => {
    await assert.rejects(runAs(db, "authenticated", ADMIN_A, `SELECT * FROM public.claim_ai_generation_jobs(gen_random_uuid(), 1, 600)`), PERMISSION_DENIED);
  });
});

describe("one active job per company, policy, and document", () => {
  let db;

  before(async () => {
    db = await createDatabase(ALL_MIGRATIONS);
  });

  after(async () => {
    await db?.close();
  });

  for (const status of ["QUEUED", "ANALYZING", "GENERATING", "VALIDATING", "READY_FOR_REVIEW"]) {
    it(`rejects a second job while one is ${status}`, async () => {
      await db.exec(`DELETE FROM public.ai_generation_jobs`);
      await insertJob(db, { ...jobForA, status });

      await assert.rejects(insertJob(db, jobForA), (error) => error.code === "23505");
    });
  }

  for (const status of ["FAILED", "APPROVED", "PUBLISHED"]) {
    it(`allows a new job once the previous one is ${status}`, async () => {
      await db.exec(`DELETE FROM public.ai_generation_jobs`);
      await insertJob(db, { ...jobForA, status });

      assert.equal(typeof (await insertJob(db, jobForA)), "string");
    });
  }

  it("allows active jobs for different documents and companies at the same time", async () => {
    await db.exec(`DELETE FROM public.ai_generation_jobs`);
    await insertJob(db, jobForA);

    assert.equal(typeof (await insertJob(db, { company: COMPANY_B, policy: POLICY_B, doc: DOC_B, createdBy: ADMIN_B })), "string");
  });

  it("is compatible with the full worker lifecycle, including retries, beside historical jobs", async () => {
    await db.exec(`DELETE FROM public.ai_generation_jobs`);
    await insertJob(db, { ...jobForA, status: "FAILED" });
    const jobId = await insertJob(db, jobForA);
    const claim = async (token) => (await db.query(`SELECT id FROM public.claim_ai_generation_jobs($1, 1, 600)`, [token])).rows;
    const first = "20000000-0000-4000-8000-000000000001";
    const second = "20000000-0000-4000-8000-000000000002";

    assert.deepEqual(await claim(first), [{ id: jobId }]);
    await db.query(`SELECT public.advance_ai_generation_job($1, $2, 'VALIDATING', 'v', 600)`, [jobId, first]);
    const retried = await db.query(`SELECT public.fail_ai_generation_job($1, $2, 'x', true, 0) AS r`, [jobId, first]);
    assert.equal(retried.rows[0].r, "QUEUED");
    assert.deepEqual(await claim(second), [{ id: jobId }]);

    const contents = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"]
      .map((type) => ({ content_type: type, content: { data: type } }));
    const done = await db.query(`SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [jobId, second, JSON.stringify(contents)]);
    assert.equal(done.rows[0].r, "completed");

    // READY_FOR_REVIEW still counts as active, matching the enqueue service's de-duplication.
    await assert.rejects(insertJob(db, jobForA), (error) => error.code === "23505");
  });

  it("migration 015 can be re-applied", async () => {
    await db.exec(migration("015_phase8_ai_job_access_and_enqueue.sql"));
  });
});

describe("migration 015 preflight", () => {
  it("refuses to apply while duplicate active jobs exist, leaving them for review", async () => {
    const db = await createDatabase(ALL_MIGRATIONS.slice(0, 2));
    try {
      await insertJob(db, jobForA);
      await insertJob(db, { ...jobForA, status: "GENERATING" });

      await assert.rejects(db.exec(migration("015_phase8_ai_job_access_and_enqueue.sql")), /multiple active jobs/);
      const remaining = await db.query(`SELECT id FROM public.ai_generation_jobs`);
      assert.equal(remaining.rows.length, 2);
    } finally {
      await db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Migration 016: review lifecycle and generated_content.job_id protection
// ---------------------------------------------------------------------------

const contentsPayload = JSON.stringify(CONTENT_TYPES.map((type) => ({ content_type: type, content: { data: type } })));
const jobForB = { company: COMPANY_B, policy: POLICY_B, doc: DOC_B, createdBy: ADMIN_B };

async function resetJobs(db) {
  await db.exec(`DELETE FROM public.generated_content; DELETE FROM public.ai_generation_jobs;`);
}

/** Enqueues, claims, and completes a job through the service-role worker RPCs. */
async function generate(db, jobFor = jobForA) {
  const jobId = await insertJob(db, jobFor);
  const token = randomUUID();
  const claimed = await runAs(db, "service_role", null, `SELECT id FROM public.claim_ai_generation_jobs($1, 20, 600)`, [token]);
  assert.deepEqual(claimed.rows, [{ id: jobId }]);
  const done = await runAs(db, "service_role", null, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [jobId, token, contentsPayload]);
  assert.equal(done.rows[0].r, "completed");
  return jobId;
}

async function jobRow(db, jobId) {
  return (await db.query(`SELECT status, last_message FROM public.ai_generation_jobs WHERE id = $1`, [jobId])).rows[0];
}

async function contentIds(db, jobId) {
  return (await db.query(`SELECT id, content_type FROM public.generated_content WHERE job_id = $1 ORDER BY content_type`, [jobId])).rows;
}

/**
 * Drives the 016 sync trigger with a direct status update. Trigger-level only: once 019 and 020
 * are applied, status changes come only from review_generated_content (approve, reject, publish),
 * which phase8-security-integration.test.mjs covers against the full migration chain.
 */
async function review(db, contentId, status) {
  return runAs(db, "service_role", null, `UPDATE public.generated_content SET status = $1, updated_at = now() WHERE id = $2 RETURNING id, status`, [status, contentId]);
}

describe("job review lifecycle (016)", () => {
  let db;

  before(async () => {
    db = await createDatabase(ALL_MIGRATIONS);
  });

  after(async () => {
    await db?.close();
  });

  it("leaves a successful generation READY_FOR_REVIEW with nine linked rows, blocking a duplicate", async () => {
    await resetJobs(db);
    const jobId = await generate(db);

    assert.equal((await jobRow(db, jobId)).status, "READY_FOR_REVIEW");
    assert.equal((await contentIds(db, jobId)).length, 9);
    await assert.rejects(insertJob(db, jobForA), (error) => error.code === "23505");
  });

  it("stays READY_FOR_REVIEW while any row is pending, becomes APPROVED when all are approved, then allows regeneration", async () => {
    await resetJobs(db);
    const jobId = await generate(db);
    const rows = await contentIds(db, jobId);

    for (const row of rows.slice(0, 8)) {
      const updated = await review(db, row.id, "APPROVED");
      assert.equal(updated.rows.length, 1);
    }
    assert.equal((await jobRow(db, jobId)).status, "READY_FOR_REVIEW");
    await assert.rejects(insertJob(db, jobForA), (error) => error.code === "23505");

    await review(db, rows[8].id, "APPROVED");
    assert.deepEqual(await jobRow(db, jobId), { status: "APPROVED", last_message: "Review complete: content approved." });

    const regenerated = await generate(db);
    assert.equal((await jobRow(db, regenerated)).status, "READY_FOR_REVIEW");
    assert.equal((await jobRow(db, jobId)).status, "APPROVED");
  });

  it("becomes PUBLISHED only when every row is published", async () => {
    await resetJobs(db);
    const jobId = await generate(db);
    const rows = await contentIds(db, jobId);
    for (const row of rows) await review(db, row.id, "APPROVED");

    await review(db, rows[0].id, "PUBLISHED");
    assert.equal((await jobRow(db, jobId)).status, "APPROVED");

    for (const row of rows.slice(1)) await review(db, row.id, "PUBLISHED");
    assert.deepEqual(await jobRow(db, jobId), { status: "PUBLISHED", last_message: "Review complete: content published." });
  });

  it("becomes REJECTED when review completes with any rejection, and a full regeneration then succeeds", async () => {
    await resetJobs(db);
    const rejectedJob = await generate(db);
    const rows = await contentIds(db, rejectedJob);
    await review(db, rows[0].id, "REJECTED");
    assert.equal((await jobRow(db, rejectedJob)).status, "READY_FOR_REVIEW");
    for (const row of rows.slice(1)) await review(db, row.id, "APPROVED");

    assert.equal((await jobRow(db, rejectedJob)).status, "REJECTED");

    const regenerated = await generate(db);
    assert.equal((await jobRow(db, regenerated)).status, "READY_FOR_REVIEW");
    assert.equal((await contentIds(db, regenerated)).length, 9);
    assert.equal((await contentIds(db, rejectedJob)).length, 9, "the rejected job keeps its own content");
  });

  // Trigger-level only: unreachable once 020 is applied, which refuses every generated_content
  // delete (rejection is recorded through review_generated_content instead).
  it("ends a job as REJECTED when every row of content under review is deleted (trigger level)", async () => {
    await resetJobs(db);
    const jobId = await generate(db);

    await runAs(db, "service_role", null, `DELETE FROM public.generated_content WHERE job_id = $1`, [jobId]);

    assert.equal((await jobRow(db, jobId)).status, "REJECTED");
    assert.equal(typeof (await insertJob(db, jobForA)), "string");
  });

  // Trigger-level only: unreachable once 020 is applied, which permits no transition back to
  // UNDER_REVIEW.
  it("reopens a finished review only while no newer job is active for the document (trigger level)", async () => {
    await resetJobs(db);
    const jobId = await generate(db);
    const rows = await contentIds(db, jobId);
    for (const row of rows) await review(db, row.id, "APPROVED");

    await review(db, rows[0].id, "UNDER_REVIEW");
    assert.equal((await jobRow(db, jobId)).status, "READY_FOR_REVIEW");
    await review(db, rows[0].id, "APPROVED");
    assert.equal((await jobRow(db, jobId)).status, "APPROVED");

    await insertJob(db, jobForA);
    await assert.rejects(review(db, rows[0].id, "UNDER_REVIEW"), /Cannot reopen review/);
    const unchanged = await db.query(`SELECT status FROM public.generated_content WHERE id = $1`, [rows[0].id]);
    assert.equal(unchanged.rows[0].status, "APPROVED");
  });

  it("does not let content changes move a job that is still being generated", async () => {
    await resetJobs(db);
    const jobId = await insertJob(db, jobForA);
    await runAs(db, "service_role", null, `SELECT id FROM public.claim_ai_generation_jobs($1, 1, 600)`, [randomUUID()]);
    await db.query(`INSERT INTO public.generated_content (company_id, job_id, content_type, status) VALUES ($1, $2, 'summary', 'UNDER_REVIEW')`, [COMPANY_A, jobId]);

    await db.query(`UPDATE public.generated_content SET status = 'REJECTED' WHERE job_id = $1`, [jobId]);

    assert.equal((await jobRow(db, jobId)).status, "ANALYZING");
  });

  it("still denies admins direct job updates although their reviews move the job", async () => {
    await resetJobs(db);
    const jobId = await generate(db);

    await assert.rejects(runAs(db, "authenticated", ADMIN_A, `UPDATE public.ai_generation_jobs SET status = 'APPROVED' WHERE id = $1`, [jobId]), PERMISSION_DENIED);
    assert.equal((await jobRow(db, jobId)).status, "READY_FOR_REVIEW");
  });

  it("keeps the trigger function and derivation helper uncallable by client roles", async () => {
    for (const role of ["anon", "authenticated"]) {
      const privilege = await db.query(
        `SELECT has_function_privilege($1, 'public.derive_ai_generation_job_review_status(uuid)', 'EXECUTE') AS derive,
                has_function_privilege($1, 'public.sync_ai_generation_job_review_status()', 'EXECUTE') AS sync`, [role]);
      assert.deepEqual(privilege.rows[0], { derive: false, sync: false });
    }
  });
});

describe("generated_content.job_id protection (016)", () => {
  let db;

  before(async () => {
    db = await createDatabase(ALL_MIGRATIONS);
  });

  after(async () => {
    await db?.close();
  });

  it("rejects an admin inserting a row linked to their own company's job", async () => {
    await resetJobs(db);
    const jobId = await insertJob(db, jobForA);

    await assert.rejects(runAs(db, "authenticated", ADMIN_A,
      `INSERT INTO public.generated_content (company_id, job_id, content_type) VALUES ($1, $2, 'summary')`, [COMPANY_A, jobId]), PERMISSION_DENIED);
  });

  it("rejects an admin inserting a row linked to another company's job", async () => {
    await resetJobs(db);
    const foreignJob = await insertJob(db, jobForB);

    await assert.rejects(runAs(db, "authenticated", ADMIN_A,
      `INSERT INTO public.generated_content (company_id, job_id, content_type) VALUES ($1, $2, 'summary')`, [COMPANY_A, foreignJob]), PERMISSION_DENIED);
  });

  it("rejects an admin repointing or clearing job_id on existing content", async () => {
    await resetJobs(db);
    const jobId = await generate(db);
    const foreignJob = await insertJob(db, jobForB);
    const [row] = await contentIds(db, jobId);

    for (const target of [foreignJob, null]) {
      await assert.rejects(runAs(db, "authenticated", ADMIN_A, `UPDATE public.generated_content SET job_id = $1 WHERE id = $2`, [target, row.id]), PERMISSION_DENIED);
    }
    const stored = await db.query(`SELECT job_id FROM public.generated_content WHERE id = $1`, [row.id]);
    assert.equal(stored.rows[0].job_id, jobId);
  });

  it("cannot be sabotaged: after the rejected attempts, service-role completion persists all nine rows", async () => {
    await resetJobs(db);
    const jobId = await insertJob(db, jobForA);
    await assert.rejects(runAs(db, "authenticated", ADMIN_A,
      `INSERT INTO public.generated_content (company_id, job_id, content_type) VALUES ($1, $2, 'summary')`, [COMPANY_A, jobId]), PERMISSION_DENIED);

    const token = randomUUID();
    await runAs(db, "service_role", null, `SELECT id FROM public.claim_ai_generation_jobs($1, 1, 600)`, [token]);
    const done = await runAs(db, "service_role", null, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [jobId, token, contentsPayload]);

    assert.equal(done.rows[0].r, "completed");
    assert.equal((await contentIds(db, jobId)).length, 9);
  });

  // Admin INSERT/UPDATE of generated_content is not asserted: 019 revokes those grants and
  // review_generated_content is the only review path.
  it("confines admins to their own company's content that is not job-linked", async () => {
    await resetJobs(db);
    const inserted = await runAs(db, "service_role", null,
      `INSERT INTO public.generated_content (company_id, policy_id, content_type, content, status) VALUES ($1, $2, 'summary', '{"v":1}', 'UNDER_REVIEW') RETURNING id`, [COMPANY_A, POLICY_A]);
    const contentId = inserted.rows[0].id;

    const foreign = await runAs(db, "authenticated", ADMIN_B, `UPDATE public.generated_content SET status = 'REJECTED' WHERE id = $1 RETURNING id`, [contentId]);
    assert.deepEqual(foreign.rows, []);
    const stored = await db.query(`SELECT status FROM public.generated_content WHERE id = $1`, [contentId]);
    assert.equal(stored.rows[0].status, "UNDER_REVIEW");
  });

  it("rejects a cross-company job link even for service_role", async () => {
    await resetJobs(db);
    const foreignJob = await insertJob(db, jobForB);

    await assert.rejects(runAs(db, "service_role", null,
      `INSERT INTO public.generated_content (company_id, job_id, content_type) VALUES ($1, $2, 'summary')`, [COMPANY_A, foreignJob]),
      (error) => error.code === "23503");
  });

  it("clears only job_id when a job is deleted, keeping the content and its company", async () => {
    await resetJobs(db);
    const jobId = await generate(db);

    await db.query(`DELETE FROM public.ai_generation_jobs WHERE id = $1`, [jobId]);

    const rows = await db.query(`SELECT company_id, job_id FROM public.generated_content`);
    assert.equal(rows.rows.length, 9);
    assert.ok(rows.rows.every((row) => row.company_id === COMPANY_A && row.job_id === null));
  });
});

describe("migration 016 preflight and backfill", () => {
  it("refuses to apply while content links to another company's job, leaving the rows for review", async () => {
    const db = await createDatabase(ALL_MIGRATIONS.slice(0, 3));
    try {
      const foreignJob = await insertJob(db, jobForB);
      await db.query(`INSERT INTO public.generated_content (company_id, job_id, content_type) VALUES ($1, $2, 'summary')`, [COMPANY_A, foreignJob]);

      await assert.rejects(db.exec(migration(ALL_MIGRATIONS[3])), /different company/);
      const remaining = await db.query(`SELECT job_id FROM public.generated_content`);
      assert.deepEqual(remaining.rows, [{ job_id: foreignJob }]);
    } finally {
      await db.close();
    }
  });

  it("backfills jobs reviewed before the trigger existed and leaves unlinked legacy jobs untouched", async () => {
    const db = await createDatabase(ALL_MIGRATIONS.slice(0, 3));
    try {
      const reviewedJob = await generate(db);
      await db.query(`UPDATE public.generated_content SET status = 'APPROVED' WHERE job_id = $1`, [reviewedJob]);
      const legacyJob = await insertJob(db, { ...jobForB, status: "READY_FOR_REVIEW" });

      await applyMigration(db, ALL_MIGRATIONS[3]);

      assert.equal((await jobRow(db, reviewedJob)).status, "APPROVED");
      assert.equal((await jobRow(db, legacyJob)).status, "READY_FOR_REVIEW");
    } finally {
      await db.close();
    }
  });

  it("can be re-applied", async () => {
    // Re-running a migration is supported in order; 016 is the latest here.
    const db = await createDatabase(ALL_MIGRATIONS.slice(0, 4));
    try {
      await applyMigration(db, ALL_MIGRATIONS[3]);
      const jobId = await generate(db);
      assert.equal((await jobRow(db, jobId)).status, "READY_FOR_REVIEW");
      const checks = await db.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'public.ai_generation_jobs'::regclass AND conname = 'ai_generation_jobs_status_check'`);
      assert.equal(checks.rows[0].n, 1);
    } finally {
      await db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Migration 017: legacy job safety and bounded timeout cost
// ---------------------------------------------------------------------------

/** Extra documents under POLICY_A, so several legacy jobs can coexist with 015's one-active-job rule. */
async function addDocuments(db, count) {
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const id = randomUUID();
    await db.query(`INSERT INTO public.policy_documents (id, policy_id, company_id) VALUES ($1, $2, $3)`, [id, POLICY_A, COMPANY_A]);
    ids.push(id);
  }
  return ids;
}

/** Nine unlinked content rows, as the pre-Phase-8 code wrote them (no job_id). */
async function insertLegacyContent(db, doc, { types = CONTENT_TYPES, status = "UNDER_REVIEW", content = {} } = {}) {
  const ids = [];
  for (const type of types) {
    const result = await db.query(
      `INSERT INTO public.generated_content (company_id, policy_id, content_type, content, status, source_document_id)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING id`,
      [COMPANY_A, POLICY_A, type, JSON.stringify(content), status, doc]
    );
    ids.push(result.rows[0].id);
  }
  return ids;
}

async function claimAll(db, token = randomUUID()) {
  return (await runAs(db, "service_role", null, `SELECT id FROM public.claim_ai_generation_jobs($1, 20, 600)`, [token])).rows.map((row) => row.id);
}

const fullJob = async (db, jobId) =>
  (await db.query(`SELECT status, closed_reason, generation_requested_at, lease_expiry_count, attempt_count, last_message FROM public.ai_generation_jobs WHERE id = $1`, [jobId])).rows[0];

describe("migration 017 one-time handling of existing jobs", () => {
  let db;
  const jobs = {};

  before(async () => {
    db = await createDatabase(ALL_MIGRATIONS.slice(0, 4));
    const [heldDoc, retryDoc, staleDoc, recentDoc, readyDoc] = await addDocuments(db, 5);
    const at = (doc, extra) => ({ company: COMPANY_A, policy: POLICY_A, doc, createdBy: ADMIN_A, ...extra });

    jobs.held = await insertJob(db, at(heldDoc));
    jobs.retry = await insertJob(db, at(retryDoc));
    await db.query(`UPDATE public.ai_generation_jobs SET attempt_count = 1, claimed_at = now() - interval '5 minutes' WHERE id = $1`, [jobs.retry]);
    jobs.stale = await insertJob(db, at(staleDoc, { status: "GENERATING" }));
    await db.query(`UPDATE public.ai_generation_jobs SET updated_at = now() - interval '2 hours' WHERE id = $1`, [jobs.stale]);
    jobs.recent = await insertJob(db, at(recentDoc, { status: "VALIDATING" }));
    jobs.ready = await insertJob(db, at(readyDoc, { status: "READY_FOR_REVIEW" }));

    await applyMigration(db, "017_phase8_legacy_job_safety.sql");
  });

  after(async () => {
    await db?.close();
  });

  it("holds legacy QUEUED jobs instead of processing them", async () => {
    const job = await fullJob(db, jobs.held);
    assert.equal(job.status, "QUEUED");
    assert.equal(job.generation_requested_at, null);
    assert.equal(job.last_message, "Awaiting a generation request.");
  });

  it("treats a re-queued retry as already requested", async () => {
    assert.notEqual((await fullJob(db, jobs.retry)).generation_requested_at, null);
  });

  it("closes idle lease-less legacy work as CANCELLED legacy_interrupted", async () => {
    const job = await fullJob(db, jobs.stale);
    assert.equal(job.status, "CANCELLED");
    assert.equal(job.closed_reason, "legacy_interrupted");
  });

  it("leaves recently active lease-less work and legacy READY_FOR_REVIEW jobs unchanged", async () => {
    assert.equal((await fullJob(db, jobs.recent)).status, "VALIDATING");
    assert.equal((await fullJob(db, jobs.ready)).status, "READY_FOR_REVIEW");
  });

  it("lets the worker claim only the requested job", async () => {
    assert.deepEqual(await claimAll(db), [jobs.retry]);
  });

  it("closes lease-less work once it goes idle, without reclaiming it", async () => {
    await db.query(`UPDATE public.ai_generation_jobs SET updated_at = now() - interval '31 minutes' WHERE id = $1`, [jobs.recent]);

    assert.deepEqual(await claimAll(db), []);
    const job = await fullJob(db, jobs.recent);
    assert.equal(job.status, "CANCELLED");
    assert.equal(job.closed_reason, "legacy_interrupted");
    assert.equal(job.attempt_count, 0);
  });

  it("claims a held job once generation is explicitly requested", async () => {
    await db.query(`UPDATE public.ai_generation_jobs SET generation_requested_at = now() WHERE id = $1`, [jobs.held]);

    assert.deepEqual(await claimAll(db), [jobs.held]);
  });

  it("does not keep CANCELLED jobs in the active set", async () => {
    const staleDoc = (await db.query(`SELECT policy_document_id FROM public.ai_generation_jobs WHERE id = $1`, [jobs.stale])).rows[0].policy_document_id;

    assert.equal(typeof (await insertJob(db, { company: COMPANY_A, policy: POLICY_A, doc: staleDoc, createdBy: ADMIN_A })), "string");
  });

  it("can be re-applied", async () => {
    await applyMigration(db, "017_phase8_legacy_job_safety.sql");
    const checks = await db.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.ai_generation_jobs'::regclass AND conname = 'ai_generation_jobs_status_check'`);
    assert.equal(checks.rows.length, 1);
    assert.match(checks.rows[0].def, /CANCELLED/);
  });
});

describe("bounded timeout cost (017)", () => {
  let db;

  before(async () => {
    db = await createDatabase(ALL_MIGRATIONS);
  });

  after(async () => {
    await db?.close();
  });

  const expireLease = (jobId) => db.query(`UPDATE public.ai_generation_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [jobId]);

  it("recovers an expired lease once, then fails the job instead of paying for a third run", async () => {
    await resetJobs(db);
    const jobId = await insertJob(db, jobForA);

    assert.deepEqual(await claimAll(db), [jobId]);
    await expireLease(jobId);
    assert.deepEqual(await claimAll(db), [jobId], "first expiry is recovered");
    assert.equal((await fullJob(db, jobId)).lease_expiry_count, 1);

    await expireLease(jobId);
    assert.deepEqual(await claimAll(db), [], "second expiry is not recovered");
    const job = await fullJob(db, jobId);
    assert.equal(job.status, "FAILED");
    assert.equal(job.closed_reason, "repeated_lease_expiry");
    assert.equal(job.attempt_count, 2);
  });

  it("still fails an expired job whose attempts are exhausted", async () => {
    await resetJobs(db);
    const jobId = await insertJob(db, jobForA);
    await db.query(`UPDATE public.ai_generation_jobs SET status = 'GENERATING', attempt_count = 3, worker_token = gen_random_uuid(), lease_expires_at = now() - interval '1 second' WHERE id = $1`, [jobId]);

    assert.deepEqual(await claimAll(db), []);
    assert.equal((await fullJob(db, jobId)).closed_reason, "attempts_exhausted");
  });

  it("keeps explicit retries (fail_ai_generation_job) separate from lease recoveries", async () => {
    await resetJobs(db);
    const jobId = await insertJob(db, jobForA);
    const token = randomUUID();
    await claimAll(db, token);
    await runAs(db, "service_role", null, `SELECT public.fail_ai_generation_job($1, $2, 'boom', true, 0)`, [jobId, token]);

    assert.deepEqual(await claimAll(db), [jobId]);
    assert.equal((await fullJob(db, jobId)).lease_expiry_count, 0);
  });

  it("hides the new bookkeeping columns from authenticated users", async () => {
    for (const column of ["generation_requested_at", "lease_expiry_count", "closed_reason"]) {
      await assert.rejects(runAs(db, "authenticated", ADMIN_A, `SELECT ${column} FROM public.ai_generation_jobs`), PERMISSION_DENIED);
    }
  });
});

describe("legacy reconciliation and manual resolution (017)", () => {
  let db;

  before(async () => {
    db = await createDatabase(ALL_MIGRATIONS);
  });

  after(async () => {
    await db?.close();
  });

  const report = async () => (await runAs(db, "service_role", null, `SELECT * FROM public.ai_generation_legacy_reconciliation()`)).rows;
  const legacyReadyJob = async (doc) => insertJob(db, { company: COMPANY_A, policy: POLICY_A, doc, createdBy: ADMIN_A, status: "READY_FOR_REVIEW" });

  it("reports each legacy job with an advisory recommendation and changes nothing", async () => {
    await resetJobs(db);
    const [linkable, empty, partial, interrupted] = await addDocuments(db, 4);
    const linkableJob = await legacyReadyJob(linkable);
    await insertLegacyContent(db, linkable);
    const emptyJob = await legacyReadyJob(empty);
    const partialJob = await legacyReadyJob(partial);
    await insertLegacyContent(db, partial, { types: CONTENT_TYPES.slice(1) });
    const interruptedJob = await insertJob(db, { company: COMPANY_A, policy: POLICY_A, doc: interrupted, createdBy: ADMIN_A, status: "GENERATING" });
    await db.query(`UPDATE public.ai_generation_jobs SET status = 'CANCELLED', closed_reason = 'legacy_interrupted' WHERE id = $1`, [interruptedJob]);
    await insertLegacyContent(db, interrupted);

    const before = await db.query(`SELECT id, status, job_id FROM public.generated_content ORDER BY id`);
    const rows = Object.fromEntries((await report()).map((row) => [row.job_id, row]));

    assert.equal(rows[linkableJob].recommendation, "link_candidates");
    assert.equal(rows[linkableJob].candidate_count, 9);
    assert.equal(rows[emptyJob].recommendation, "close_no_content");
    assert.equal(rows[partialJob].recommendation, "manual_review");
    assert.equal(rows[interruptedJob].recommendation, "review_existing_content_before_regenerating");
    assert.deepEqual((await db.query(`SELECT id, status, job_id FROM public.generated_content ORDER BY id`)).rows, before.rows);
  });

  it("ignores per-item regeneration copies when proposing candidates", async () => {
    await resetJobs(db);
    const [doc] = await addDocuments(db, 1);
    const jobId = await legacyReadyJob(doc);
    await insertLegacyContent(db, doc, { types: CONTENT_TYPES.slice(1) });
    await insertLegacyContent(db, doc, { types: [CONTENT_TYPES[0]], content: { regenerated_from: randomUUID() } });

    const row = (await report()).find((entry) => entry.job_id === jobId);
    assert.equal(row.candidate_count, 8);
    assert.equal(row.recommendation, "manual_review");
  });

  it("links a verified nine-row set, after which the review lifecycle applies", async () => {
    await resetJobs(db);
    const [doc] = await addDocuments(db, 1);
    const jobId = await legacyReadyJob(doc);
    const ids = await insertLegacyContent(db, doc, { status: "APPROVED" });

    const result = await runAs(db, "service_role", null, `SELECT public.link_legacy_ai_job_content($1, $2::uuid[]) AS status`, [jobId, ids]);

    assert.equal(result.rows[0].status, "APPROVED");
    assert.equal((await contentIds(db, jobId)).length, 9);
    assert.equal(typeof (await insertJob(db, { company: COMPANY_A, policy: POLICY_A, doc, createdBy: ADMIN_A })), "string");
  });

  it("refuses to link anything but nine unlinked originals for the job's own document", async () => {
    await resetJobs(db);
    const [doc, otherDoc] = await addDocuments(db, 2);
    const jobId = await legacyReadyJob(doc);
    const ids = await insertLegacyContent(db, doc);
    const otherIds = await insertLegacyContent(db, otherDoc);
    const link = (contentIds) => runAs(db, "service_role", null, `SELECT public.link_legacy_ai_job_content($1, $2::uuid[])`, [jobId, contentIds]);

    await assert.rejects(link(ids.slice(1)), /Exactly nine/);
    await assert.rejects(link([...ids.slice(1), ids[1]]), /Exactly nine/);
    await assert.rejects(link([...ids.slice(1), otherIds[0]]), /nine unlinked original rows/);
    assert.equal((await contentIds(db, jobId)).length, 0, "a rejected link changes nothing");

    await link(ids);
    await assert.rejects(link(ids), /already has linked content/);
  });

  it("refuses to link content to a job that is not a legacy READY_FOR_REVIEW job", async () => {
    await resetJobs(db);
    const [doc] = await addDocuments(db, 1);
    const jobId = await insertJob(db, { company: COMPANY_A, policy: POLICY_A, doc, createdBy: ADMIN_A, status: "FAILED" });
    const ids = await insertLegacyContent(db, doc);

    await assert.rejects(runAs(db, "service_role", null, `SELECT public.link_legacy_ai_job_content($1, $2::uuid[])`, [jobId, ids]), /Only a READY_FOR_REVIEW job/);
  });

  it("closes a legacy job without touching its content, unblocking regeneration", async () => {
    await resetJobs(db);
    const [doc] = await addDocuments(db, 1);
    const jobId = await legacyReadyJob(doc);
    const ids = await insertLegacyContent(db, doc);

    await runAs(db, "service_role", null, `SELECT public.close_legacy_ai_generation_job($1)`, [jobId]);

    const job = await fullJob(db, jobId);
    assert.equal(job.status, "CANCELLED");
    assert.equal(job.closed_reason, "legacy_closed_manually");
    const content = await db.query(`SELECT count(*)::int AS n FROM public.generated_content WHERE id = ANY ($1::uuid[]) AND job_id IS NULL AND status = 'UNDER_REVIEW'`, [ids]);
    assert.equal(content.rows[0].n, 9);
    assert.equal(typeof (await insertJob(db, { company: COMPANY_A, policy: POLICY_A, doc, createdBy: ADMIN_A })), "string");
  });

  it("refuses to close a job that has linked content", async () => {
    await resetJobs(db);
    const jobId = await generate(db);

    await assert.rejects(runAs(db, "service_role", null, `SELECT public.close_legacy_ai_generation_job($1)`, [jobId]), /without linked content/);
  });

  it("keeps the report and resolution functions service-role only", async () => {
    for (const fn of [
      "public.ai_generation_legacy_reconciliation()",
      "public.link_legacy_ai_job_content(uuid, uuid[])",
      "public.close_legacy_ai_generation_job(uuid)",
      "public.claim_ai_generation_jobs(uuid, integer, integer)",
    ]) {
      const privilege = await db.query(
        `SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon,
                has_function_privilege('authenticated', $1, 'EXECUTE') AS auth,
                has_function_privilege('service_role', $1, 'EXECUTE') AS svc`, [fn]);
      assert.deepEqual(privilege.rows[0], { anon: false, auth: false, svc: true }, fn);
    }
  });
});
