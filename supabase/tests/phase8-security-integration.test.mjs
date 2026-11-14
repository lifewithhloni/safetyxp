// Integration tests for the Phase 8 durable AI jobs (014-017) combined with the security
// migrations (018-023) and their rollbacks. Applies the real migration files 001-023 and the
// real rollback scripts to an in-process Postgres (PGlite) on top of a minimal stub of the
// Supabase platform (roles, auth, storage). Never connects to a Supabase project or any other
// database, and writes nothing to disk. Run: npm run test:migrations
//
// Stub limits: PGlite has no pgcrypto (001 only needs the core gen_random_uuid()), runs a
// single backend (no concurrency is exercised here), and auth.uid()/auth.role() read the
// request.jwt.claim.* settings the way PostgREST sets them.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const migrationNamed = (prefix) => MIGRATIONS.find((name) => name.startsWith(`${prefix}_`));
const rollbackNamed = (prefix) => readdirSync(ROLLBACKS_DIR).find((name) => name.startsWith(`${prefix}_`));

const COMPANY_A = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN_A = "a0000000-0000-4000-8000-00000000000a";
const ADMIN_A2 = "a0000000-0000-4000-8000-0000000000a2";
const ADMIN_A3 = "a0000000-0000-4000-8000-0000000000a3";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000b";
const SUPER_A = "a0000000-0000-4000-8000-0000000000f1";
const EMPLOYEE_A = "a0000000-0000-4000-8000-0000000000e1";
const POLICY_A = "b0000000-0000-4000-8000-00000000000a";
const POLICY_B = "b0000000-0000-4000-8000-00000000000b";
const CONTENT_TYPES = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];
const CONTENTS_PAYLOAD = JSON.stringify(CONTENT_TYPES.map((type) => ({ content_type: type, content: { data: type } })));
const PERMISSION_DENIED = /permission denied/;
const ROLLBACK_018_ACK = "app-compatible,maintenance-window,no-reviews-in-flight";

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
  CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false, file_size_limit bigint, allowed_mime_types text[], updated_at timestamptz DEFAULT now());
  GRANT ALL ON storage.buckets TO service_role;
`;

function migrationSql(name) {
  const sql = readFileSync(new URL(name, MIGRATIONS_DIR), "utf8");
  return name.startsWith("001_")
    ? sql.replace(/create extension if not exists pgcrypto;/i, "-- pgcrypto is not available in PGlite; 001 only uses core gen_random_uuid()")
    : sql;
}

async function createDatabase() {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= "029")) {
    await db.exec(migrationSql(name));
  }
  await seed(db);
  return db;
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

async function seed(db) {
  await db.exec(`
    INSERT INTO public.companies (id, name) VALUES ('${COMPANY_A}', 'A'), ('${COMPANY_B}', 'B');
    INSERT INTO auth.users (id) VALUES ('${ADMIN_A}'), ('${ADMIN_A2}'), ('${ADMIN_A3}'), ('${SUPER_A}'), ('${ADMIN_B}'), ('${EMPLOYEE_A}');
  `);
  // Profile inserts go through the service role, which the 023 identity rules expect.
  await asService(db, `
    INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES
      ('${ADMIN_A}', '${COMPANY_A}', 'a@a.test', 'A', 'Admin', 'admin'),
      ('${ADMIN_A2}', '${COMPANY_A}', 'a2@a.test', 'A2', 'Admin', 'admin'),
      ('${ADMIN_A3}', '${COMPANY_A}', 'a3@a.test', 'A3', 'Admin', 'admin'),
      ('${SUPER_A}', '${COMPANY_A}', 's@a.test', 'S', 'Super', 'super_admin'),
      ('${ADMIN_B}', '${COMPANY_B}', 'b@b.test', 'B', 'Admin', 'admin'),
      ('${EMPLOYEE_A}', '${COMPANY_A}', 'e@a.test', 'E', 'Employee', 'employee')`);
  await db.exec(`
    INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY_A}', '${COMPANY_A}', 'A'), ('${POLICY_B}', '${COMPANY_B}', 'B');
  `);
}

async function addDocument(db, company = COMPANY_A, policy = POLICY_A) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path) VALUES ($1, $2, $3, 'p.pdf', $4)`,
    [id, policy, company, `${company}/${id}.pdf`]
  );
  return id;
}

/** Enqueues, claims and completes a job through the service-role worker RPCs. */
async function generate(db, { company = COMPANY_A, policy = POLICY_A, createdBy = ADMIN_A, doc } = {}) {
  const documentId = doc ?? await addDocument(db, company, policy);
  const job = await db.query(
    `INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status, generation_requested_at)
     VALUES ($1, $2, $3, $4, 'QUEUED', now()) RETURNING id`,
    [company, policy, documentId, createdBy]
  );
  const jobId = job.rows[0].id;
  const token = randomUUID();
  const claimed = await asService(db, `SELECT id FROM public.claim_ai_generation_jobs($1, 20, 600)`, [token]);
  assert.deepEqual(claimed.rows, [{ id: jobId }]);
  const advanced = await asService(db, `SELECT public.advance_ai_generation_job($1, $2, 'GENERATING', 'gen', 600) AS ok`, [jobId, token]);
  assert.equal(advanced.rows[0].ok, true);
  const done = await asService(db, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [jobId, token, CONTENTS_PAYLOAD]);
  assert.equal(done.rows[0].r, "completed");
  return { jobId, doc: documentId };
}

const jobStatus = async (db, jobId) =>
  (await db.query(`SELECT status FROM public.ai_generation_jobs WHERE id = $1`, [jobId])).rows[0]?.status;

const contentRows = async (db, jobId) =>
  (await db.query(`SELECT id, status, content_sha256 FROM public.generated_content WHERE job_id = $1 ORDER BY content_type`, [jobId])).rows;

/** The application's review path: the service role calling review_generated_content for a verified actor. */
async function reviewRpc(db, contentId, action, { actor = ADMIN_A, notes = null, requestId = randomUUID(), expectedSha } = {}) {
  const stored = await db.query(`SELECT content_sha256 FROM public.generated_content WHERE id = $1`, [contentId]);
  const sha = expectedSha !== undefined ? expectedSha : action === "publish" ? null : stored.rows[0]?.content_sha256 ?? "0".repeat(64);
  const result = await asService(db, `SELECT public.review_generated_content($1, $2, $3, $4, $5, $6) AS r`,
    [contentId, actor, action, sha, action === "reject" ? notes ?? "Not accurate" : notes, requestId]);
  return result.rows[0].r;
}

/**
 * Runs a rollback script as an operator would (psql -v ON_ERROR_STOP=1 -f ...), each time in what
 * amounts to a fresh session: the 018 acknowledgement is set only when `ack` is given. A refused
 * run aborts its transaction, so in a real session an acknowledgement set beforehand survives it.
 */
async function runRollback(db, prefix, { ack = "" } = {}) {
  await db.query(`SELECT set_config('safetyxp.rollback_018_ack', $1, false)`, [ack]);
  try {
    await db.exec(readFileSync(new URL(rollbackNamed(prefix), ROLLBACKS_DIR), "utf8"));
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
}

async function snapshot(db) {
  const result = await db.query(`
    SELECT
      (SELECT array_agg(tablename || ':' || policyname ORDER BY tablename, policyname) FROM pg_policies WHERE schemaname = 'public') AS policies,
      (SELECT array_agg(c.relname || ':' || t.tgname ORDER BY c.relname, t.tgname) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal) AS triggers,
      (SELECT array_agg(p.oid::regprocedure::text ORDER BY 1) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace) AS functions,
      has_column_privilege('authenticated', 'public.generated_content', 'status', 'UPDATE') AS status_update`);
  return result.rows[0];
}

// ---------------------------------------------------------------------------
// The integrated schema
// ---------------------------------------------------------------------------

describe("migrations 014-023 applied in order", () => {
  let db;

  before(async () => {
    db = await createDatabase();
  });

  after(async () => {
    await db?.close();
  });

  it("applies the whole 001-023 chain with no duplicate prefix", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.deepEqual(prefixes.slice(13, 23), ["014", "015", "016", "017", "018", "019", "020", "021", "022", "023"]);
  });

  it("removes 016's client INSERT/UPDATE grants on generated_content (superseded by 019)", async () => {
    const result = await db.query(`
      SELECT has_any_column_privilege('authenticated', 'public.generated_content', 'INSERT') AS ins,
             has_any_column_privilege('authenticated', 'public.generated_content', 'UPDATE') AS upd,
             has_table_privilege('authenticated', 'public.generated_content', 'DELETE') AS del`);
    assert.deepEqual(result.rows[0], { ins: false, upd: false, del: false });
  });

  it("leaves exactly one ai_generation_jobs policy: 019's admin read", async () => {
    const result = await db.query(`SELECT policyname, cmd FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ai_generation_jobs' AND permissive = 'PERMISSIVE'`);
    assert.deepEqual(result.rows, [{ policyname: "Admins can read ai generation jobs", cmd: "SELECT" }]);
  });

  it("keeps the review function and the worker RPCs service-role only", async () => {
    for (const fn of [
      "public.review_generated_content(uuid,uuid,text,text,text,uuid)",
      "public.claim_ai_generation_jobs(uuid,integer,integer)",
      "public.complete_ai_generation_job(uuid,uuid,jsonb,text)",
      "public.link_legacy_ai_job_content(uuid,uuid[])",
    ]) {
      const result = await db.query(
        `SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon, has_function_privilege('authenticated', $1, 'EXECUTE') AS auth,
                has_function_privilege('service_role', $1, 'EXECUTE') AS svc`, [fn]);
      assert.deepEqual(result.rows[0], { anon: false, auth: false, svc: true }, fn);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 8 worker and review lifecycle under the security migrations
// ---------------------------------------------------------------------------

describe("Phase 8 worker output under 018 and 020", () => {
  let db;

  before(async () => {
    db = await createDatabase();
  });

  after(async () => {
    await db?.close();
  });

  it("persists nine UNDER_REVIEW rows with database-computed hashes and a READY_FOR_REVIEW job", async () => {
    const { jobId } = await generate(db);
    const rows = await contentRows(db, jobId);

    assert.equal(rows.length, 9);
    assert.ok(rows.every((row) => row.status === "UNDER_REVIEW"));
    const mismatched = await db.query(`
      SELECT count(*)::int AS n FROM public.generated_content
      WHERE job_id = $1 AND content_sha256 IS DISTINCT FROM encode(sha256(convert_to(content::text, 'UTF8')), 'hex')`, [jobId]);
    assert.equal(mismatched.rows[0].n, 0);
    assert.equal(await jobStatus(db, jobId), "READY_FOR_REVIEW");
  });

  it("still refuses generated content inserted in any other status, even for service_role", async () => {
    await assert.rejects(asService(db,
      `INSERT INTO public.generated_content (company_id, content_type, status) VALUES ($1, 'summary', 'APPROVED')`, [COMPANY_A]),
      /generated_content_insert_status_not_allowed/);
  });

  it("lets the 017 legacy link set job_id on unlinked content without tripping the identity trigger", async () => {
    const doc = await addDocument(db);
    const job = await db.query(
      `INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status)
       VALUES ($1, $2, $3, $4, 'READY_FOR_REVIEW') RETURNING id`, [COMPANY_A, POLICY_A, doc, ADMIN_A]);
    const jobId = job.rows[0].id;
    const ids = [];
    for (const type of CONTENT_TYPES) {
      const inserted = await asService(db,
        `INSERT INTO public.generated_content (company_id, policy_id, content_type, content, status, source_document_id)
         VALUES ($1, $2, $3, '{}'::jsonb, 'UNDER_REVIEW', $4) RETURNING id`, [COMPANY_A, POLICY_A, type, doc]);
      ids.push(inserted.rows[0].id);
    }

    const linked = await asService(db, `SELECT public.link_legacy_ai_job_content($1, $2::uuid[]) AS status`, [jobId, ids]);

    assert.equal(linked.rows[0].status, "READY_FOR_REVIEW");
    assert.equal((await contentRows(db, jobId)).length, 9);
  });
});

describe("review through review_generated_content drives the Phase 8 job status", () => {
  let db;

  before(async () => {
    db = await createDatabase();
  });

  after(async () => {
    await db?.close();
  });

  it("moves the job to APPROVED and then PUBLISHED, recording hash-bound reviews and audit events", async () => {
    const { jobId } = await generate(db);
    const rows = await contentRows(db, jobId);

    for (const row of rows.slice(0, 8)) await reviewRpc(db, row.id, "approve");
    assert.equal(await jobStatus(db, jobId), "READY_FOR_REVIEW");
    await reviewRpc(db, rows[8].id, "approve");
    assert.equal(await jobStatus(db, jobId), "APPROVED");

    for (const row of rows.slice(0, 8)) await reviewRpc(db, row.id, "publish");
    assert.equal(await jobStatus(db, jobId), "APPROVED");
    await reviewRpc(db, rows[8].id, "publish");
    assert.equal(await jobStatus(db, jobId), "PUBLISHED");

    const reviews = await db.query(`
      SELECT count(*)::int AS n, count(*) FILTER (WHERE r.content_sha256 = g.content_sha256)::int AS bound
      FROM public.content_reviews r JOIN public.generated_content g ON g.id = r.generated_content_id WHERE g.job_id = $1`, [jobId]);
    assert.deepEqual(reviews.rows[0], { n: 9, bound: 9 });
    const audits = await db.query(`
      SELECT count(*)::int AS n FROM public.audit_logs a JOIN public.generated_content g ON g.id = a.entity_id
      WHERE a.entity_type = 'generated_content' AND g.job_id = $1`, [jobId]);
    assert.equal(audits.rows[0].n, 18);
  });

  it("ends REJECTED when review completes with a rejection; regeneration creates new rows and keeps the history", async () => {
    const { jobId, doc } = await generate(db);
    const rows = await contentRows(db, jobId);
    await reviewRpc(db, rows[0].id, "reject", { notes: "Cites the wrong clause" });
    for (const row of rows.slice(1)) await reviewRpc(db, row.id, "approve");
    assert.equal(await jobStatus(db, jobId), "REJECTED");

    const regenerated = await generate(db, { doc });

    assert.notEqual(regenerated.jobId, jobId);
    assert.equal((await contentRows(db, regenerated.jobId)).length, 9);
    assert.deepEqual((await contentRows(db, jobId)).map((row) => row.status).sort(), [...Array(8).fill("APPROVED"), "REJECTED"].sort());
    const history = await db.query(`
      SELECT count(*)::int AS n FROM public.content_reviews r JOIN public.generated_content g ON g.id = r.generated_content_id WHERE g.job_id = $1`, [jobId]);
    assert.equal(history.rows[0].n, 9);
  });

  it("replays a repeated request and refuses a request ID reused for other content", async () => {
    const { jobId } = await generate(db);
    const [first, second] = await contentRows(db, jobId);
    const requestId = randomUUID();

    const original = await reviewRpc(db, first.id, "approve", { requestId });
    const replay = await reviewRpc(db, first.id, "approve", { requestId });

    assert.equal(original.replayed, false);
    assert.equal(replay.replayed, true);
    await assert.rejects(reviewRpc(db, second.id, "approve", { requestId }), /request_id_conflict/);
  });

  it("refuses every other status path: client writes, direct service-role changes, reopening and deletion", async () => {
    const { jobId } = await generate(db);
    const [row] = await contentRows(db, jobId);

    await assert.rejects(runAs(db, "authenticated", ADMIN_A,
      `UPDATE public.generated_content SET status = 'APPROVED' WHERE id = $1`, [row.id]), PERMISSION_DENIED);
    await assert.rejects(runAs(db, "authenticated", ADMIN_A,
      `DELETE FROM public.generated_content WHERE id = $1`, [row.id]), PERMISSION_DENIED);
    await assert.rejects(runAs(db, "authenticated", ADMIN_A,
      `INSERT INTO public.generated_content (company_id, content_type, status) VALUES ($1, 'summary', 'UNDER_REVIEW')`, [COMPANY_A]), PERMISSION_DENIED);
    await assert.rejects(asService(db,
      `UPDATE public.generated_content SET status = 'APPROVED' WHERE id = $1`, [row.id]), /generated_content_status_change_not_allowed/);
    await assert.rejects(asService(db,
      `DELETE FROM public.generated_content WHERE id = $1`, [row.id]), /generated_content_delete_not_allowed/);

    await reviewRpc(db, row.id, "approve");
    await assert.rejects(asService(db,
      `UPDATE public.generated_content SET status = 'UNDER_REVIEW' WHERE id = $1`, [row.id]), /generated_content_status_change_not_allowed/);
    await assert.rejects(reviewRpc(db, row.id, "approve"), /invalid_transition/);
    assert.equal(await jobStatus(db, jobId), "READY_FOR_REVIEW");
  });

  it("keeps review and audit evidence append-only for service_role", async () => {
    await assert.rejects(asService(db, `UPDATE public.content_reviews SET notes = 'edited'`), /content_reviews_append_only/);
    await assert.rejects(asService(db, `DELETE FROM public.audit_logs`), /audit_logs_append_only/);
    await assert.rejects(asService(db, `TRUNCATE public.audit_logs`), /review_evidence_truncate_not_allowed|permission denied/);
  });
});

// ---------------------------------------------------------------------------
// Access to Phase 8 jobs and evidence under 019 and 022
// ---------------------------------------------------------------------------

describe("job and evidence access by role and account state", () => {
  let db;
  let jobId;

  before(async () => {
    db = await createDatabase();
    ({ jobId } = await generate(db));
    await asService(db,
      `INSERT INTO public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, $2, 'AI Generation Failed', 'ai_generation', $3, '{"failureStage":"analysis"}')`, [COMPANY_A, ADMIN_A, jobId]);
  });

  after(async () => {
    await db?.close();
  });

  const visibleJobs = async (userId) =>
    (await runAs(db, "authenticated", userId, `SELECT id, status FROM public.ai_generation_jobs`)).rows.map((row) => row.id);

  it("lets a company admin read their company's job and nobody else's", async () => {
    assert.deepEqual(await visibleJobs(ADMIN_A), [jobId]);
    assert.deepEqual(await visibleJobs(ADMIN_B), []);
    assert.deepEqual(await visibleJobs(EMPLOYEE_A), []);
  });

  it("hides audit events from employees and other companies", async () => {
    const read = async (userId) => (await runAs(db, "authenticated", userId, `SELECT action FROM public.audit_logs`)).rows.length;
    assert.ok((await read(ADMIN_A)) >= 1);
    assert.equal(await read(EMPLOYEE_A), 0);
    assert.equal(await read(ADMIN_B), 0);
  });

  it("refuses an admin deactivated by a super admin immediately, and restores access on reactivation", async () => {
    assert.deepEqual(await visibleJobs(ADMIN_A3), [jobId]);

    await asService(db, `SELECT public.set_profile_active_state($1, $2, 'deactivate', 'left_company', $3)`, [ADMIN_A3, SUPER_A, randomUUID()]);
    assert.deepEqual(await visibleJobs(ADMIN_A3), []);
    // Both layers refuse: the review route's user-session lookups see nothing, and the database
    // function itself rejects the inactive reviewer.
    const [row] = await contentRows(db, jobId);
    for (const table of ["profiles", "generated_content"]) {
      const seen = await runAs(db, "authenticated", ADMIN_A3, `SELECT id FROM public.${table}`);
      assert.deepEqual(seen.rows, [], table);
    }
    const ownProfile = await runAs(db, "authenticated", ADMIN_A3, `SELECT public.current_account_status() AS s`);
    assert.equal(ownProfile.rows[0].s, "deactivated");
    await assert.rejects(reviewRpc(db, row.id, "approve", { actor: ADMIN_A3 }), /forbidden/);
    assert.equal((await db.query(`SELECT status FROM public.generated_content WHERE id = $1`, [row.id])).rows[0].status, "UNDER_REVIEW");

    await asService(db, `SELECT public.set_profile_active_state($1, $2, 'reactivate', null, $3)`, [ADMIN_A3, SUPER_A, randomUUID()]);
    assert.deepEqual(await visibleJobs(ADMIN_A3), [jobId]);
    await reviewRpc(db, row.id, "approve", { actor: ADMIN_A3 });
  });

  it("gives no client role write access to jobs, reviews, audit events or usage records", async () => {
    for (const table of ["ai_generation_jobs", "content_reviews", "audit_logs", "ai_usage_records"]) {
      for (const privilege of ["INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
        const result = await db.query(`SELECT has_table_privilege('authenticated', $1, $2) AS t`, [`public.${table}`, privilege]);
        assert.equal(result.rows[0].t, false, `${privilege} on ${table}`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// review_generated_content requires an active reviewer (022)
// ---------------------------------------------------------------------------

describe("review_generated_content refuses a deactivated reviewer", () => {
  let db;

  before(async () => {
    db = await createDatabase();
  });

  after(async () => {
    await db?.close();
  });

  const setActive = (profileId, active) => asService(db,
    `SELECT public.set_profile_active_state($1, $2, $3, $4, $5)`,
    [profileId, SUPER_A, active ? "reactivate" : "deactivate", active ? null : "leave_of_absence", randomUUID()]);

  /** Status, review count and audit count for one content row, read as the superuser. */
  async function evidence(contentId) {
    const result = await db.query(`
      SELECT g.status,
             (SELECT count(*)::int FROM public.content_reviews r WHERE r.generated_content_id = g.id) AS reviews,
             (SELECT count(*)::int FROM public.audit_logs a WHERE a.entity_type = 'generated_content' AND a.entity_id = g.id) AS audits
      FROM public.generated_content g WHERE g.id = $1`, [contentId]);
    return result.rows[0];
  }

  /** Asserts the review fails with `pattern` and leaves no review, audit or status change. */
  async function assertRefusedWithoutEffect(contentId, action, options, pattern) {
    const before = await evidence(contentId);
    await assert.rejects(reviewRpc(db, contentId, action, options), pattern);
    assert.deepEqual(await evidence(contentId), before);
  }

  it("lets an active administrator approve, reject and publish", async () => {
    const { jobId } = await generate(db);
    const [approveRow, rejectRow] = await contentRows(db, jobId);

    assert.equal((await reviewRpc(db, approveRow.id, "approve", { actor: ADMIN_A2 })).status, "APPROVED");
    assert.equal((await reviewRpc(db, rejectRow.id, "reject", { actor: ADMIN_A2 })).status, "REJECTED");
    assert.equal((await reviewRpc(db, approveRow.id, "publish", { actor: ADMIN_A2 })).status, "PUBLISHED");
    assert.deepEqual(await evidence(approveRow.id), { status: "PUBLISHED", reviews: 1, audits: 2 });
    assert.deepEqual(await evidence(rejectRow.id), { status: "REJECTED", reviews: 1, audits: 1 });
  });

  it("refuses a deactivated administrator's approve, reject and publish, with no review, audit or status change", async () => {
    const { jobId } = await generate(db);
    const [approveRow, rejectRow, publishRow] = await contentRows(db, jobId);
    await reviewRpc(db, publishRow.id, "approve", { actor: ADMIN_A });

    await setActive(ADMIN_A2, false);
    try {
      await assertRefusedWithoutEffect(approveRow.id, "approve", { actor: ADMIN_A2 }, /forbidden/);
      await assertRefusedWithoutEffect(rejectRow.id, "reject", { actor: ADMIN_A2 }, /forbidden/);
      await assertRefusedWithoutEffect(publishRow.id, "publish", { actor: ADMIN_A2 }, /forbidden/);
      assert.equal((await evidence(publishRow.id)).status, "APPROVED");
    } finally {
      await setActive(ADMIN_A2, true);
    }

    // Reactivation restores the reviewer; the refused requests left nothing behind to conflict with.
    assert.equal((await reviewRpc(db, publishRow.id, "publish", { actor: ADMIN_A2 })).status, "PUBLISHED");
  });

  it("refuses to replay a deactivated administrator's earlier request", async () => {
    const { jobId } = await generate(db);
    const [row] = await contentRows(db, jobId);
    const requestId = randomUUID();
    await reviewRpc(db, row.id, "approve", { actor: ADMIN_A2, requestId });

    await setActive(ADMIN_A2, false);
    try {
      await assertRefusedWithoutEffect(row.id, "approve", { actor: ADMIN_A2, requestId }, /forbidden/);
    } finally {
      await setActive(ADMIN_A2, true);
    }
    assert.equal((await reviewRpc(db, row.id, "approve", { actor: ADMIN_A2, requestId })).replayed, true);
  });

  it("keeps the company boundary, role, hash and replay checks", async () => {
    const { jobId } = await generate(db);
    const [row, other] = await contentRows(db, jobId);

    await assertRefusedWithoutEffect(row.id, "approve", { actor: ADMIN_B }, /not_found/);
    await assertRefusedWithoutEffect(row.id, "approve", { actor: EMPLOYEE_A }, /forbidden/);
    await assertRefusedWithoutEffect(row.id, "approve", { actor: randomUUID() }, /forbidden/);
    await assertRefusedWithoutEffect(row.id, "approve", { expectedSha: "f".repeat(64) }, /content_changed/);
    await assertRefusedWithoutEffect(row.id, "publish", {}, /invalid_transition/);

    const requestId = randomUUID();
    assert.equal((await reviewRpc(db, row.id, "approve", { requestId })).replayed, false);
    assert.equal((await reviewRpc(db, row.id, "approve", { requestId })).replayed, true);
    await assertRefusedWithoutEffect(other.id, "approve", { requestId }, /request_id_conflict/);
    assert.deepEqual(await evidence(row.id), { status: "APPROVED", reviews: 1, audits: 1 });
  });

  it("keeps SECURITY INVOKER, the empty search_path and service-role-only execution", async () => {
    const result = await db.query(`
      SELECT p.prosecdef, p.proconfig, pg_get_functiondef(p.oid) ~ 'v_actor_deactivated_at is not null' AS checks_active,
             has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
             has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
             has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc
      FROM pg_proc p WHERE p.oid = 'public.review_generated_content(uuid,uuid,text,text,text,uuid)'::regprocedure`);
    assert.deepEqual(result.rows[0], { prosecdef: false, proconfig: ["search_path=\"\""], checks_active: true, anon: false, auth: false, svc: true });
  });
});

// ---------------------------------------------------------------------------
// User deletion (021) when the user created Phase 8 jobs
// ---------------------------------------------------------------------------

describe("deleting a user who created and reviewed Phase 8 jobs", () => {
  let db;

  before(async () => {
    db = await createDatabase();
  });

  after(async () => {
    await db?.close();
  });

  it("removes the user's jobs, keeps content, reviews and audit events, and clears attribution", async () => {
    const { jobId } = await generate(db, { createdBy: ADMIN_A2 });
    const rows = await contentRows(db, jobId);
    await reviewRpc(db, rows[0].id, "approve", { actor: ADMIN_A2 });
    const ids = rows.map((row) => row.id);

    await db.query(`DELETE FROM auth.users WHERE id = $1`, [ADMIN_A2]);

    assert.equal(await jobStatus(db, jobId), undefined, "ai_generation_jobs.created_by cascades from profiles (004)");
    const content = await db.query(`SELECT count(*)::int AS n, count(job_id)::int AS linked, count(created_by)::int AS attributed FROM public.generated_content WHERE id = ANY($1::uuid[])`, [ids]);
    assert.deepEqual(content.rows[0], { n: 9, linked: 0, attributed: 0 });
    const review = await db.query(`SELECT reviewer_id, content_sha256 IS NOT NULL AS hashed FROM public.content_reviews WHERE generated_content_id = $1`, [ids[0]]);
    assert.deepEqual(review.rows, [{ reviewer_id: null, hashed: true }]);
    const audit = await db.query(`SELECT user_id FROM public.audit_logs WHERE entity_id = $1`, [ids[0]]);
    assert.deepEqual(audit.rows, [{ user_id: null }]);
  });
});

// ---------------------------------------------------------------------------
// Rollbacks 023 -> 018 and reapplication
// ---------------------------------------------------------------------------

describe("rollback order, retained protections and reapplication", () => {
  let db;
  let jobId;
  let contentIdList;

  before(async () => {
    db = await createDatabase();
    ({ jobId } = await generate(db));
    contentIdList = (await contentRows(db, jobId)).map((row) => row.id);
    await reviewRpc(db, contentIdList[0], "approve");
  });

  after(async () => {
    await db?.close();
  });

  it("refuses rollbacks 019 and 018 while later migrations remain, changing nothing", async () => {
    const before = await snapshot(db);

    await assert.rejects(runRollback(db, "019"), /rollback_019_refused: migration 023 is still applied/);
    await assert.rejects(runRollback(db, "018", { ack: ROLLBACK_018_ACK }), /rollback_018_refused: migration 023 is still applied/);
    await assert.rejects(runRollback(db, "020"), /rollback_020_refused: migration 023 is still applied/);

    assert.deepEqual(await snapshot(db), before);
  });

  it("rolls back 023, 022 and 021; rollback 019 still refuses while 020 is applied", async () => {
    await runRollback(db, "023");
    await runRollback(db, "022");

    // Rollback 022 restores the 020 review function, which works without deactivated_at.
    const definition = await db.query(`SELECT pg_get_functiondef('public.review_generated_content(uuid,uuid,text,text,text,uuid)'::regprocedure) AS def`);
    assert.doesNotMatch(definition.rows[0].def, /deactivated_at/);
    assert.match(definition.rows[0].def, /safetyxp\.review_transition/);
    await reviewRpc(db, contentIdList[6], "approve");

    await runRollback(db, "021");

    await assert.rejects(runRollback(db, "019"), /migration 020 is still applied/);
  });

  it("rollback 020 removes only the generated_content guards and keeps the evidence guards", async () => {
    await runRollback(db, "020");

    await assert.rejects(asService(db, `UPDATE public.content_reviews SET notes = 'edited'`), /content_reviews_append_only/);
    await assert.rejects(asService(db, `DELETE FROM public.audit_logs`), /audit_logs_append_only/);
    await assert.rejects(asService(db, `TRUNCATE public.content_reviews`), /review_evidence_truncate_not_allowed|permission denied/);
    // The review function is back to its 018 body and still works without the transition marker.
    await reviewRpc(db, contentIdList[1], "approve");
  });

  it("rollback 018 refuses before 019 is rolled back, and without the operator acknowledgement", async () => {
    await assert.rejects(runRollback(db, "018", { ack: ROLLBACK_018_ACK }), /migration 019 is still applied/);
  });

  it("rollback 019 restores the Phase-8-era admin review path but keeps evidence client-immutable", async () => {
    await runRollback(db, "019");

    const approved = await runAs(db, "authenticated", ADMIN_A,
      `UPDATE public.generated_content SET status = 'APPROVED', updated_at = now() WHERE id = $1 RETURNING status`, [contentIdList[2]]);
    assert.deepEqual(approved.rows, [{ status: "APPROVED" }]);
    const foreign = await runAs(db, "authenticated", ADMIN_B,
      `UPDATE public.generated_content SET status = 'REJECTED' WHERE id = $1 RETURNING id`, [contentIdList[3]]);
    assert.deepEqual(foreign.rows, []);

    await assert.rejects(runAs(db, "authenticated", ADMIN_A, `DELETE FROM public.generated_content WHERE id = $1`, [contentIdList[3]]), PERMISSION_DENIED);
    await assert.rejects(runAs(db, "authenticated", ADMIN_A,
      `INSERT INTO public.audit_logs (company_id, action, entity_type, entity_id) VALUES ($1, 'x', 'x', $2)`, [COMPANY_A, jobId]), PERMISSION_DENIED);
    await assert.rejects(runAs(db, "authenticated", ADMIN_A,
      `INSERT INTO public.content_reviews (generated_content_id, status) VALUES ($1, 'approved')`, [contentIdList[3]]), PERMISSION_DENIED);
    assert.equal((await runAs(db, "authenticated", EMPLOYEE_A, `SELECT 1 FROM public.audit_logs`)).rows.length, 0);
    assert.deepEqual((await runAs(db, "authenticated", ADMIN_A, `SELECT id FROM public.ai_generation_jobs`)).rows, [{ id: jobId }]);
    const jobPolicies = await db.query(`SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ai_generation_jobs'`);
    assert.equal(jobPolicies.rows[0].n, 1);
  });

  it("rollback 018 requires the exact acknowledgement, then clears content hashes but keeps review hashes", async () => {
    await assert.rejects(runRollback(db, "018"), /operator acknowledgement/);
    await assert.rejects(runRollback(db, "018", { ack: "yes" }), /operator acknowledgement/);

    await runRollback(db, "018", { ack: ROLLBACK_018_ACK });

    const ack = await db.query(`SELECT current_setting('safetyxp.rollback_018_ack', true) AS v`);
    assert.equal(ack.rows[0].v, "", "the acknowledgement is single use");
    const content = await db.query(`SELECT count(content_sha256)::int AS n FROM public.generated_content`);
    assert.equal(content.rows[0].n, 0);
    const reviews = await db.query(`SELECT count(content_sha256)::int AS n FROM public.content_reviews`);
    assert.equal(reviews.rows[0].n, 3);
    const gone = await db.query(`SELECT to_regprocedure('public.review_generated_content(uuid,uuid,text,text,text,uuid)') AS fn,
                                        to_regclass('public.idx_audit_logs_generated_content_request_id') AS idx`);
    assert.deepEqual(gone.rows[0], { fn: null, idx: null });
  });

  it("reapplying 018 refuses duplicate request IDs written while its index was absent", async () => {
    const duplicate = randomUUID();
    for (let i = 0; i < 2; i += 1) {
      await asService(db,
        `INSERT INTO public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
         VALUES ($1, $2, 'Generated Content Approved', 'generated_content', $3, jsonb_build_object('requestId', $4::text))`,
        [COMPANY_A, ADMIN_A, contentIdList[4], duplicate]);
    }

    await assert.rejects(db.exec(migrationSql(migrationNamed("018"))), /migration_018_refused: duplicate generated_content requestId/);
  });

  it("reapplies 018-023 once resolved, recomputing every content hash", async () => {
    // Resolution is an operator decision; here the test database drops its own duplicate rows.
    await db.exec(`ALTER TABLE public.audit_logs DISABLE TRIGGER guard_audit_logs_append_only;
      DELETE FROM public.audit_logs a USING public.audit_logs b
      WHERE a.entity_type = 'generated_content' AND a.metadata ->> 'requestId' = b.metadata ->> 'requestId' AND a.id > b.id;
      ALTER TABLE public.audit_logs ENABLE TRIGGER guard_audit_logs_append_only;`);

    for (const prefix of ["018", "019", "020", "021", "022", "023"]) {
      await db.exec(migrationSql(migrationNamed(prefix)));
    }

    const mismatched = await db.query(`
      SELECT count(*)::int AS n FROM public.generated_content
      WHERE content_sha256 IS DISTINCT FROM encode(sha256(convert_to(content::text, 'UTF8')), 'hex')`);
    assert.equal(mismatched.rows[0].n, 0);
    await assert.rejects(runAs(db, "authenticated", ADMIN_A,
      `UPDATE public.generated_content SET status = 'APPROVED' WHERE id = $1`, [contentIdList[5]]), PERMISSION_DENIED);
    await reviewRpc(db, contentIdList[5], "approve");
  });
});
