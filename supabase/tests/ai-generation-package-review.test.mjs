// Tests for migration 038 (atomic package-level approval and rejection, Stage R10.2-2) and its
// rollback. Applies the real migration files 001-038 and the real 038 rollback to an in-process
// Postgres (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never
// connects to a Supabase project or any other database, and writes nothing to disk.
//
// Test-only seams (each in its own throwaway database, never in a migration): triggers that log the
// review marker or inject failures, dropped check constraints, disabled triggers, and
// session_replication_role = replica deletes that leave a dangling reference.
//
// Limitation: PGlite is a single connection, so true concurrency (two sessions racing for the job
// lock or the request-id index) cannot be exercised here. The race is simulated deterministically
// (a conflicting committed-looking audit row appears between the replay lookup and the insert) and
// real two-session concurrency is reserved for R10.2-4 (local PostgreSQL).
//
// Run: node --test supabase/tests/ai-generation-package-review.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_038 = "038_ai_generation_package_review.sql";
const ROLLBACK_038 = "038_ai_generation_package_review.rollback.sql";
const MD5_037 = "64d673c490bc2eb916ff1a04fdbefa64";
const FN = "public.review_ai_generation_package(uuid, uuid, text, text, text, integer, text, uuid)";
const DIGEST_FN = "public.ai_generation_package_digest(uuid, text[])";
const INDEX = "idx_audit_logs_ai_generation_package_request_id";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const USER = "a0000000-0000-4000-8000-00000000000a"; // admin, company A
const ADMIN2 = "a0000000-0000-4000-8000-00000000000b"; // admin, company A
const EMPLOYEE = "a0000000-0000-4000-8000-00000000000c"; // employee, company A
const SUPER_A = "a0000000-0000-4000-8000-00000000000d"; // super_admin, company A
const ADMIN_B = "a0000000-0000-4000-8000-00000000000e"; // admin, company B
const SUPER_B = "a0000000-0000-4000-8000-00000000000f"; // super_admin, company B
const POLICY = "b0000000-0000-4000-8000-00000000000a";

// Canonical package order (PACKAGE_CONTENT_TYPES, Stage R10.1A).
const CONTENT_TYPES = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];
const TEXT = "Section 1. Workers must wear protective equipment in every marked area of the site at all times.";
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const REASON = "The quiz questions do not match the policy text.";

// R10.2-1 known-answer vector.
const KAT_JOB = "0f0f0f0f-1111-4222-8333-444455556666";
const KAT_HASHES = CONTENT_TYPES.map((_, index) => String(index + 1).repeat(64));
const KAT_DIGEST = "8e7bfc3341ab5ccb18156c3027b718d15820c6f98d76302d65aebdd2def2ec2a";

/** The R10.2-1 TypeScript algorithm (computePackageDigest), restated for the test oracle. */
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
const migration038 = () => readFileSync(new URL(MIGRATION_038, MIGRATIONS_DIR), "utf8");
const rollback038 = () => readFileSync(new URL(ROLLBACK_038, ROLLBACKS_DIR), "utf8");

/** Applies migrations 001..through to a fresh in-process database with two companies and their profiles. */
async function createDatabase(through = "038") {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) {
    await db.exec(migrationSql(name));
    if (name.startsWith("001_")) {
      await db.exec(`
        INSERT INTO auth.users (id, email) VALUES
          ('${USER}', 'admin@a.test'), ('${ADMIN2}', 'admin2@a.test'), ('${EMPLOYEE}', 'employee@a.test'),
          ('${SUPER_A}', 'super@a.test'), ('${ADMIN_B}', 'admin@b.test'), ('${SUPER_B}', 'super@b.test');
        INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A'), ('${COMPANY_B}', 'B');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${USER}', '${COMPANY}', 'admin@a.test', 'A', 'Admin', 'admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES
          ('${ADMIN2}', '${COMPANY}', 'admin2@a.test', 'A', 'Admin2', 'admin'),
          ('${EMPLOYEE}', '${COMPANY}', 'employee@a.test', 'A', 'Employee', 'employee'),
          ('${SUPER_A}', '${COMPANY}', 'super@a.test', 'A', 'Super', 'super_admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${ADMIN_B}', '${COMPANY_B}', 'admin@b.test', 'B', 'Admin', 'admin');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${SUPER_B}', '${COMPANY_B}', 'super@b.test', 'B', 'Super', 'super_admin');
        INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY}', '${COMPANY}', 'Policy');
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

async function newPolicy(db, status = "draft", company = COMPANY) {
  const id = randomUUID();
  await db.query(`INSERT INTO public.policies (id, company_id, title, status) VALUES ($1, $2, 'Policy', $3)`, [id, company, status]);
  return id;
}

async function insertDocument(db, { policyId = POLICY, company = COMPANY, text = TEXT } = {}) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, processing_status, extracted_text, extraction_version, text_sha256, parser_versions)
     VALUES ($1, $2, $3, 'policy.pdf', $4, 'ready', $5, 2, $6, '{"test-parser":"1.0.0"}'::jsonb)`,
    [id, policyId, company, `${company}/${policyId}/${id}.pdf`, text, sha(text)],
  );
  return id;
}

/** A pinned job already claimed by a worker (status GENERATING). */
async function insertClaimedJob(db, { documentId, policyId = POLICY, company = COMPANY, createdBy = USER, text = TEXT }) {
  const token = randomUUID();
  const result = await db.query(
    `INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status, attempt_count, worker_token,
       claimed_at, lease_expires_at, generation_requested_at, source_text_sha256, source_extraction_version)
     VALUES ($1, $2, $3, $4, 'GENERATING', 1, $5, now(), now() + interval '10 minutes', now(), $6, 2) RETURNING id`,
    [company, policyId, documentId, createdBy, token, sha(text)],
  );
  return { jobId: result.rows[0].id, token };
}

const validGrounding = (documentId, issues = []) => ({
  grounded: true,
  confidence: 0.92,
  issues,
  sourceReferences: [{ sourceDocumentId: documentId, sourceSection: "Section 1", sourcePage: 1, sourceExcerpt: "Workers must wear protective equipment", sourceReference: "S1" }],
});
const WARNINGS = [{ severity: "warning", message: "Slightly paraphrased." }, { severity: "warning", message: "Section number inferred." }];

/** The provenance envelope the worker builds (buildGeneratedContentEntries). */
const envelope = (type, { pin = sha(TEXT), version = 2, data } = {}) => ({
  version: 1, generated_at: "2026-11-16T08:00:00.000Z", prompt_version: "1.3",
  source_text_sha256: pin, source_extraction_version: version, data: data ?? { type },
});

/**
 * A generated package through the real worker completion path (complete_ai_generation_job).
 * `grounding` replaces the grounding row's data; `pin` replaces every row's provenance hash.
 */
async function completedPackage(db, { policyId = POLICY, grounding, pin } = {}) {
  const documentId = await insertDocument(db, { policyId });
  const { jobId, token } = await insertClaimedJob(db, { documentId, policyId });
  const contents = CONTENT_TYPES.map((type) => ({
    content_type: type,
    content: envelope(type, { pin, data: type === "grounding" ? (grounding ?? validGrounding(documentId)) : undefined }),
  }));
  const result = await as(db, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [jobId, token, JSON.stringify(contents)]);
  assert.equal(result.rows[0].r, "completed");
  return { jobId, documentId, policyId };
}

/**
 * A package assembled row by row (superuser inserts, as only a broken or historical writer could),
 * then marked READY_FOR_REVIEW. Each spec: { type, policyId?, sourceDocumentId? }.
 */
async function manualPackage(db, specs, { policyId = POLICY } = {}) {
  const documentId = await insertDocument(db, { policyId });
  const { jobId } = await insertClaimedJob(db, { documentId, policyId });
  for (const spec of specs) {
    await db.query(
      `INSERT INTO public.generated_content (company_id, policy_id, job_id, content_type, content, status, source_document_id, created_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'UNDER_REVIEW', $6, $7)`,
      [COMPANY, spec.policyId ?? policyId, jobId, spec.type,
        JSON.stringify(envelope(spec.type, { data: spec.type === "grounding" ? validGrounding(documentId) : undefined })),
        spec.sourceDocumentId ?? documentId, USER],
    );
  }
  await db.query(`UPDATE public.ai_generation_jobs SET status = 'READY_FOR_REVIEW', lease_expires_at = NULL WHERE id = $1`, [jobId]);
  return { jobId, documentId };
}

const rowsOf = async (db, jobId) => {
  const rows = (await db.query(`SELECT id, content_type, status, content_sha256 FROM public.generated_content WHERE job_id = $1`, [jobId])).rows;
  return Object.fromEntries(rows.map((row) => [row.content_type, row]));
};
const hashesOf = async (db, jobId) => Object.fromEntries(Object.entries(await rowsOf(db, jobId)).map(([type, row]) => [type, row.content_sha256]));
const digestOf = async (db, jobId) => jsDigest(jobId, await hashesOf(db, jobId));

/** Calls the package function as the application would (service_role). */
async function decide(db, jobId, {
  action = "approve", actor = USER, digest, groundingSha256 = null, warningCount = null,
  reason = action === "reject" ? REASON : null, requestId = randomUUID(), role = "service_role",
} = {}) {
  const packageDigest = digest === undefined ? await digestOf(db, jobId) : digest;
  const result = await as(db, `SELECT ${"public.review_ai_generation_package"}($1, $2, $3, $4, $5, $6, $7, $8) AS r`,
    [jobId, actor, action, packageDigest, groundingSha256, warningCount, reason, requestId], role);
  return result.rows[0].r;
}
const approve = (db, jobId, options = {}) => decide(db, jobId, { ...options, action: "approve" });
const reject = (db, jobId, options = {}) => decide(db, jobId, { ...options, action: "reject" });

const snapshot = async (db) => ({
  content: (await db.query(`SELECT to_jsonb(c) AS r FROM public.generated_content c ORDER BY id`)).rows.map((row) => row.r),
  reviews: (await db.query(`SELECT to_jsonb(r) AS r FROM public.content_reviews r ORDER BY id`)).rows.map((row) => row.r),
  audit: (await db.query(`SELECT to_jsonb(a) AS r FROM public.audit_logs a ORDER BY id`)).rows.map((row) => row.r),
  jobs: (await db.query(`SELECT id, status, last_message FROM public.ai_generation_jobs ORDER BY id`)).rows,
});

/** Asserts the call is refused with `code` and changes nothing at all. */
async function refused(db, promiseFactory, code) {
  const before = await snapshot(db);
  await assert.rejects(promiseFactory(), (error) => {
    assert.match(String(error.message), new RegExp(`^${code}$`));
    return true;
  });
  assert.deepEqual(await snapshot(db), before);
}

const jobStatus = async (db, jobId) => (await db.query(`SELECT status FROM public.ai_generation_jobs WHERE id = $1`, [jobId])).rows[0]?.status;
const packageEvents = async (db, jobId) =>
  (await db.query(`SELECT * FROM public.audit_logs WHERE entity_type = 'ai_generation_package' AND entity_id = $1`, [jobId])).rows;
const reviewsOf = async (db, jobId) => (await db.query(
  `SELECT r.* FROM public.content_reviews r JOIN public.generated_content c ON c.id = r.generated_content_id WHERE c.job_id = $1`, [jobId])).rows;

/** Test-only: moves one row's status the way only a pre-037 legacy review could (mixed packages). */
async function legacyTransition(db, contentId, transition) {
  const [, to] = transition.split(">");
  await db.exec(`BEGIN;
    SELECT set_config('safetyxp.review_transition', '${transition}', true);
    UPDATE public.generated_content SET status = '${to}' WHERE id = '${contentId}';
    COMMIT;`);
}

/** Test-only: deactivates a profile the way set_profile_active_state does (migration 022 marker). */
async function deactivate(db, profileId) {
  await db.exec(`BEGIN;
    SELECT set_config('safetyxp.profile_state', '${profileId}:deactivate', true);
    UPDATE public.profiles SET deactivated_at = now(), deactivated_by = '${USER}', deactivation_reason = 'other' WHERE id = '${profileId}';
    COMMIT;`);
}

const functionInfo = async (db) => (await db.query(`
  SELECT md5(replace(p.prosrc, chr(13), '')) AS md5, pg_get_function_identity_arguments(p.oid) AS args, p.prorettype::regtype::text AS returns,
         p.provolatile AS volatility, p.prosecdef AS security_definer, p.proconfig::text AS config,
         (SELECT string_agg(CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type, ',' ORDER BY 1)
            FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS grants
  FROM pg_proc p WHERE p.oid = to_regprocedure($1)`, [FN])).rows[0];

const legacyMd5 = async (db) => (await db.query(
  `SELECT md5(replace(prosrc, chr(13), '')) AS md5 FROM pg_proc WHERE oid = 'public.review_generated_content(uuid, uuid, text, text, text, uuid)'::regprocedure`)).rows[0].md5;
const statusGuardEnabled = async (db) => (await db.query(
  `SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = 'public.generated_content'::regclass AND tgname = 'guard_generated_content_status_transition' AND tgenabled = 'O'`)).rows[0].n === 1;

// ---------------------------------------------------------------------------------------------

describe("migration 038: files", () => {
  it("follows migration 037, with a rollback", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.ok(MIGRATIONS.includes(MIGRATION_038));
    assert.equal(prefixes.indexOf("038"), prefixes.indexOf("037") + 1);
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_038));
  });
});

describe("migration 038: prerequisites", () => {
  it("1. refuses when the migration 037 lockdown is absent (the migration 022 function is not accepted)", async () => {
    const db = await createDatabase("036");
    await assert.rejects(db.exec(migration038()), /migration_038_refused: the migration 037 legacy review lockdown is not installed/);
    assert.equal(await functionInfo(db), undefined);
  });

  it("2. refuses when the legacy function body differs from the lockdown", async () => {
    const db = await createDatabase("037");
    await db.exec(`CREATE OR REPLACE FUNCTION public.review_generated_content(p_content_id uuid, p_actor_id uuid, p_action text, p_expected_sha256 text, p_notes text, p_request_id uuid)
      RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ BEGIN RAISE EXCEPTION 'legacy_review_disabled'; RETURN NULL; END; $$`);
    await assert.rejects(db.exec(migration038()), /migration_038_refused: the migration 037 legacy review lockdown is not installed/);
    assert.equal(await functionInfo(db), undefined);
  });

  it("refuses when the lockdown is executable by another role", async () => {
    const db = await createDatabase("037");
    await db.exec(`GRANT EXECUTE ON FUNCTION public.review_generated_content(uuid, uuid, text, text, text, uuid) TO authenticated`);
    await assert.rejects(db.exec(migration038()), /migration_038_refused: review_generated_content is executable by a role other than service_role/);
  });

  it("3. refuses when the migration 020 status guard is disabled, dropped or altered", async () => {
    const disabled = await createDatabase("037");
    await disabled.exec(`ALTER TABLE public.generated_content DISABLE TRIGGER guard_generated_content_status_transition`);
    await assert.rejects(disabled.exec(migration038()), /migration_038_refused: the migration 020 status transition trigger is missing, disabled or altered/);

    const dropped = await createDatabase("037");
    await dropped.exec(`DROP TRIGGER guard_generated_content_status_transition ON public.generated_content`);
    await assert.rejects(dropped.exec(migration038()), /migration_038_refused: the migration 020 status transition trigger is missing, disabled or altered/);

    const altered = await createDatabase("037");
    await altered.exec(`CREATE OR REPLACE FUNCTION public.guard_generated_content_status_transition() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$ BEGIN RETURN new; END; $$`);
    await assert.rejects(altered.exec(migration038()), /migration_038_refused: the migration 020 status transition guard is missing or altered/);

    const widened = await createDatabase("037");
    await widened.exec(`DROP TRIGGER guard_generated_content_status_transition ON public.generated_content;
      CREATE TRIGGER guard_generated_content_status_transition BEFORE UPDATE ON public.generated_content FOR EACH ROW EXECUTE FUNCTION public.guard_generated_content_status_transition()`);
    await assert.rejects(widened.exec(migration038()), /migration_038_refused: the migration 020 status transition trigger is missing, disabled or altered/);
  });

  it("refuses when the job status trigger (016) is disabled", async () => {
    const db = await createDatabase("037");
    await db.exec(`ALTER TABLE public.generated_content DISABLE TRIGGER sync_ai_generation_job_review_status`);
    await assert.rejects(db.exec(migration038()), /migration_038_refused: a generated_content hash, immutability or job status trigger is missing or disabled/);
  });

  it("refuses when duplicate package request ids already exist, and refuses to apply twice", async () => {
    const db = await createDatabase("037");
    const requestId = randomUUID();
    await db.query(`INSERT INTO public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
      SELECT $1, $2, 'x', 'ai_generation_package', gen_random_uuid(), jsonb_build_object('requestId', $3::text) FROM generate_series(1, 2)`, [COMPANY, USER, requestId]);
    await assert.rejects(db.exec(migration038()), /migration_038_refused: duplicate ai_generation_package requestId values exist in audit_logs/);

    const twice = await createDatabase("038");
    await assert.rejects(twice.exec(migration038()), /migration_038_refused/);
  });

  it("4. succeeds with the exact 037 and 020 protections, leaving the lockdown unchanged", async () => {
    const db = await createDatabase("038");
    assert.equal(await legacyMd5(db), MD5_037);
    assert.ok(await statusGuardEnabled(db));
    const info = await functionInfo(db);
    assert.equal(info.args, "p_job_id uuid, p_actor_id uuid, p_action text, p_package_digest text, p_grounding_sha256 text, p_grounding_warning_count integer, p_rejection_reason text, p_request_id uuid");
    assert.equal(info.returns, "jsonb");
    assert.equal(info.security_definer, true);
    assert.equal(info.config, '{"search_path=\\"\\""}');
    assert.equal(info.volatility, "v");
  });

  it("5 + 6. the function is executable by service_role only; PUBLIC, anon and authenticated are denied; the digest helper by no API role", async () => {
    const db = await createDatabase("038");
    assert.equal((await functionInfo(db)).grants, "service_role:EXECUTE");
    const { jobId } = await completedPackage(db);
    for (const role of ["anon", "authenticated"]) {
      await refused(db, () => decide(db, jobId, { role }), "permission denied for function review_ai_generation_package");
    }
    const helperGrants = (await db.query(`SELECT count(*)::int AS n FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure($1) AND a.grantee <> p.proowner`, [DIGEST_FN])).rows[0].n;
    assert.equal(helperGrants, 0);
    for (const role of ["anon", "authenticated", "service_role"]) {
      await assert.rejects(as(db, `SELECT public.ai_generation_package_digest($1, $2)`, [KAT_JOB, KAT_HASHES], role), /permission denied/);
    }
  });

  it("7.11. only the package function sets the review marker, and direct status updates stay refused for service_role", async () => {
    const db = await createDatabase("038");
    const setters = (await db.query(`SELECT p.proname FROM pg_proc p WHERE p.prosrc LIKE '%set_config(''safetyxp.review_transition''%'`)).rows;
    assert.deepEqual(setters.map((row) => row.proname), ["review_ai_generation_package"]);
    const { jobId } = await completedPackage(db);
    const rows = await rowsOf(db, jobId);
    for (const status of ["APPROVED", "REJECTED", "PUBLISHED"]) {
      await refused(db, () => as(db, `UPDATE public.generated_content SET status = $2 WHERE id = $1`, [rows.lessons.id, status]), "generated_content_status_change_not_allowed");
    }
    await refused(db, () => as(db, `UPDATE public.generated_content SET status = 'APPROVED' WHERE job_id = $1`, [jobId]), "generated_content_status_change_not_allowed");
    await refused(db, () => as(db, `SELECT public.review_generated_content($1, $2, 'approve', $3, NULL, $4)`, [rows.lessons.id, USER, rows.lessons.content_sha256, randomUUID()]), "legacy_review_disabled");
  });
});

describe("package review: shared database", () => {
  let db;
  before(async () => {
    db = await createDatabase("038");
  });

  describe("input validation (nothing is read or written)", () => {
    it("refuses malformed requests with fixed codes before any write", async () => {
      const { jobId } = await completedPackage(db);
      const digest = await digestOf(db, jobId);
      const g = (await rowsOf(db, jobId)).grounding.content_sha256;
      const cases = [
        [{ requestId: null }, "invalid_request"],
        [{ actor: null }, "invalid_request"],
        [{ action: "publish" }, "invalid_action"],
        [{ action: null }, "invalid_action"],
        [{ digest: null }, "invalid_package_digest"],
        [{ digest: digest.toUpperCase() }, "invalid_package_digest"],
        [{ digest: digest.slice(1) }, "invalid_package_digest"],
        [{ groundingSha256: g }, "invalid_grounding_acknowledgement"],
        [{ warningCount: 1 }, "invalid_grounding_acknowledgement"],
        [{ groundingSha256: g, warningCount: 0 }, "invalid_grounding_acknowledgement"],
        [{ groundingSha256: g, warningCount: -1 }, "invalid_grounding_acknowledgement"],
        [{ groundingSha256: g.toUpperCase(), warningCount: 1 }, "invalid_grounding_acknowledgement"],
        [{ reason: REASON }, "rejection_reason_not_allowed"],
        [{ action: "reject", groundingSha256: g, warningCount: 1 }, "grounding_acknowledgement_not_allowed"],
        [{ action: "reject", reason: null }, "invalid_rejection_reason"],
        [{ actor: randomUUID() }, "forbidden"],
      ];
      for (const [options, code] of cases) {
        await refused(db, () => decide(db, jobId, options), code);
      }
      await refused(db, () => decide(db, null, { digest }), "invalid_request");
      await refused(db, () => decide(db, randomUUID(), { digest }), "not_found");
      assert.equal(await jobStatus(db, jobId), "READY_FOR_REVIEW");
    });
  });

  describe("package structure", () => {
    it("7. exactly nine unique types (through the real worker path) are structurally reviewable", async () => {
      const { jobId } = await completedPackage(db);
      assert.equal(Object.keys(await rowsOf(db, jobId)).length, 9);
      const result = await approve(db, jobId);
      assert.equal(result.status, "APPROVED");
    });

    it("8 + 10. missing and unexpected types are refused for approval and rejection", async () => {
      const missing = await manualPackage(db, CONTENT_TYPES.filter((type) => type !== "flashcards").map((type) => ({ type })));
      const unexpected = await manualPackage(db, [...CONTENT_TYPES, "videos"].map((type) => ({ type })));
      const replaced = await manualPackage(db, CONTENT_TYPES.map((type) => ({ type: type === "key_rules" ? "videos" : type })));
      for (const { jobId } of [missing, unexpected, replaced]) {
        const digest = sha("not computable"); // no canonical digest exists for these packages
        await refused(db, () => approve(db, jobId, { digest }), "package_invalid");
        await refused(db, () => reject(db, jobId, { digest }), "package_invalid");
      }
    });

    it("9. a duplicate type cannot be linked to a job at all (migration 014's unique index)", async () => {
      const { jobId, documentId } = await completedPackage(db);
      await assert.rejects(db.query(
        `INSERT INTO public.generated_content (company_id, policy_id, job_id, content_type, content, status, source_document_id)
         VALUES ($1, $2, $3, 'lessons', '{}', 'UNDER_REVIEW', $4)`, [COMPANY, POLICY, jobId, documentId]), /idx_generated_content_job_content_type/);
    });

    it("11. rows of another job never count: a job sees only rows linked to it", async () => {
      const other = await completedPackage(db);
      const eight = await manualPackage(db, CONTENT_TYPES.slice(0, 8).map((type) => ({ type })));
      await refused(db, () => approve(db, eight.jobId, { digest: sha("x") }), "package_invalid");
      // Another package's exact digest is not this job's digest.
      await refused(db, () => approve(db, other.jobId, { digest: jsDigest(eight.jobId, { ...Object.fromEntries(CONTENT_TYPES.map((t) => [t, "0".repeat(64)])) }) }), "package_changed");
      const empty = await manualPackage(db, []);
      await refused(db, () => reject(db, empty.jobId, { digest: sha("x") }), "package_invalid");
    });

    it("12. a reviewer of another company cannot see the job, and cross-company rows cannot be linked", async () => {
      const { jobId } = await completedPackage(db);
      await refused(db, () => approve(db, jobId, { actor: ADMIN_B }), "not_found");
      await refused(db, () => reject(db, jobId, { actor: ADMIN_B }), "not_found");
      await assert.rejects(db.query(
        `INSERT INTO public.generated_content (company_id, policy_id, job_id, content_type, content, status) VALUES ($1, NULL, $2, 'videos', '{}', 'UNDER_REVIEW')`,
        [COMPANY_B, jobId]), /generated_content_job_company_fkey/);
    });

    it("13 + 14. a row with the wrong policy or the wrong source document is refused", async () => {
      const otherPolicy = await newPolicy(db);
      const otherDocument = await insertDocument(db, { policyId: POLICY });
      const wrongPolicy = await manualPackage(db, CONTENT_TYPES.map((type) => ({ type, policyId: type === "lessons" ? otherPolicy : undefined })));
      const wrongDocument = await manualPackage(db, CONTENT_TYPES.map((type) => ({ type, sourceDocumentId: type === "scenarios" ? otherDocument : undefined })));
      for (const { jobId } of [wrongPolicy, wrongDocument]) {
        const digest = await digestOf(db, jobId);
        await refused(db, () => approve(db, jobId, { digest }), "package_invalid");
        await refused(db, () => reject(db, jobId, { digest }), "package_invalid");
      }
    });

    it("15 + 16. orphaned rows and regenerated copies (job_id NULL) are excluded and left untouched", async () => {
      // An orphan set: a package whose job was deleted (its rows keep job_id NULL).
      const orphanSource = await completedPackage(db);
      const orphanIds = Object.values(await rowsOf(db, orphanSource.jobId)).map((row) => row.id);
      await db.query(`DELETE FROM public.ai_generation_jobs WHERE id = $1`, [orphanSource.jobId]);
      // A new package for a document, plus a regenerated copy with identical provenance but no job.
      const { jobId, documentId } = await completedPackage(db);
      const copy = (await db.query(
        `INSERT INTO public.generated_content (company_id, policy_id, content_type, content, status, source_document_id, created_by)
         VALUES ($1, $2, 'lessons', $3::jsonb, 'UNDER_REVIEW', $4, $5) RETURNING id`,
        [COMPANY, POLICY, JSON.stringify({ ...envelope("lessons"), regenerated_from: (await rowsOf(db, jobId)).lessons.id }), documentId, USER])).rows[0].id;
      await approve(db, jobId);
      const untouched = (await db.query(`SELECT status, job_id FROM public.generated_content WHERE id = ANY($1::uuid[])`, [[...orphanIds, copy]])).rows;
      assert.equal(untouched.length, 10);
      assert.ok(untouched.every((row) => row.status === "UNDER_REVIEW" && row.job_id === null));
      assert.equal((await reviewsOf(db, jobId)).length, 9);
    });

    it("17 + 18. a mixed-status package is refused for approval and rejection and left unchanged (M5)", async () => {
      for (const transition of ["UNDER_REVIEW>APPROVED", "UNDER_REVIEW>REJECTED"]) {
        const { jobId } = await completedPackage(db);
        await legacyTransition(db, (await rowsOf(db, jobId)).lessons.id, transition);
        assert.equal(await jobStatus(db, jobId), "READY_FOR_REVIEW");
        const digest = await digestOf(db, jobId);
        await refused(db, () => approve(db, jobId, { digest }), "package_not_reviewable");
        await refused(db, () => reject(db, jobId, { digest }), "package_not_reviewable");
      }
    });
  });

  describe("digest", () => {
    it("21. PostgreSQL reproduces the R10.2-1 known-answer digest", async () => {
      assert.equal(jsDigest(KAT_JOB, Object.fromEntries(CONTENT_TYPES.map((type, i) => [type, KAT_HASHES[i]]))), KAT_DIGEST);
      const r = await db.query(`SELECT public.ai_generation_package_digest($1, $2) AS d`, [KAT_JOB, KAT_HASHES]);
      assert.equal(r.rows[0].d, KAT_DIGEST);
      // Upper-case UUID input is normalised by the uuid type.
      const upper = await db.query(`SELECT public.ai_generation_package_digest($1, $2) AS d`, [KAT_JOB.toUpperCase(), KAT_HASHES]);
      assert.equal(upper.rows[0].d, KAT_DIGEST);
    });

    it("23. changing any single content hash changes the digest; malformed input yields NULL", async () => {
      const digests = new Set([KAT_DIGEST]);
      for (let i = 0; i < 9; i += 1) {
        const changed = [...KAT_HASHES];
        changed[i] = "a".repeat(64);
        const d = (await db.query(`SELECT public.ai_generation_package_digest($1, $2) AS d`, [KAT_JOB, changed])).rows[0].d;
        assert.match(d, /^[0-9a-f]{64}$/);
        digests.add(d);
      }
      assert.equal(digests.size, 10);
      for (const bad of [KAT_HASHES.slice(0, 8), [...KAT_HASHES, "1".repeat(64)], [...KAT_HASHES.slice(0, 8), "A".repeat(64)], [...KAT_HASHES.slice(0, 8), null]]) {
        assert.equal((await db.query(`SELECT public.ai_generation_package_digest($1, $2) AS d`, [KAT_JOB, bad])).rows[0].d, null);
      }
    });

    it("22. rows inserted in reverse order produce the same canonical digest, and the package is approvable", async () => {
      const { jobId } = await manualPackage(db, [...CONTENT_TYPES].reverse().map((type) => ({ type })));
      const result = await approve(db, jobId, { digest: await digestOf(db, jobId) });
      assert.equal(result.packageDigest, await digestOf(db, jobId));
      assert.equal(result.status, "APPROVED");
    });

    it("24. a wrong caller digest is refused with package_changed", async () => {
      const { jobId } = await completedPackage(db);
      const hashes = await hashesOf(db, jobId);
      await refused(db, () => approve(db, jobId, { digest: jsDigest(jobId, { ...hashes, quiz_questions: "0".repeat(64) }) }), "package_changed");
      await refused(db, () => reject(db, jobId, { digest: sha("stale") }), "package_changed");
    });
  });

  describe("source and policy", () => {
    it("26 + 63. a changed source refuses approval but not rejection", async () => {
      const { jobId, documentId } = await completedPackage(db);
      const text = `${TEXT} Amended.`;
      await db.query(`UPDATE public.policy_documents SET extracted_text = $2, text_sha256 = $3 WHERE id = $1`, [documentId, text, sha(text)]);
      await refused(db, () => approve(db, jobId), "source_pin_mismatch");
      assert.equal((await reject(db, jobId)).status, "REJECTED");
    });

    it("28. a non-ready document refuses approval", async () => {
      const { jobId, documentId } = await completedPackage(db);
      await db.query(`UPDATE public.policy_documents SET processing_status = 'failed' WHERE id = $1`, [documentId]);
      await refused(db, () => approve(db, jobId), "source_not_ready");
      assert.equal((await reject(db, jobId)).status, "REJECTED");
    });

    it("27. a document without the pinned extraction metadata refuses approval", async () => {
      const { jobId, documentId } = await completedPackage(db);
      await db.query(`UPDATE public.policy_documents SET extraction_version = NULL, text_sha256 = NULL, parser_versions = NULL WHERE id = $1`, [documentId]);
      await refused(db, () => approve(db, jobId), "source_pin_mismatch");
    });

    it("29. a deleted document removes the job (FK cascade), so nothing can be approved", async () => {
      const { jobId, documentId } = await completedPackage(db);
      await db.query(`DELETE FROM public.policy_documents WHERE id = $1`, [documentId]);
      await refused(db, () => approve(db, jobId, { digest: sha("gone") }), "not_found");
    });

    it("30 + 34. an archived policy refuses approval but not rejection", async () => {
      const policyId = await newPolicy(db, "draft");
      const first = await completedPackage(db, { policyId });
      const second = await completedPackage(db, { policyId });
      await db.query(`UPDATE public.policies SET status = 'archived' WHERE id = $1`, [policyId]);
      await refused(db, () => approve(db, first.jobId), "policy_not_approvable");
      const result = await reject(db, second.jobId);
      assert.equal(result.status, "REJECTED");
      assert.equal((await packageEvents(db, second.jobId))[0].metadata.policyStatus, "archived");
    });

    it("31 + 32 + 25. draft and active policies with an unchanged ready source permit approval", async () => {
      for (const status of ["draft", "active"]) {
        const policyId = await newPolicy(db, status);
        const { jobId } = await completedPackage(db, { policyId });
        const result = await approve(db, jobId);
        assert.equal(result.status, "APPROVED");
        assert.equal((await packageEvents(db, jobId))[0].metadata.policyStatus, status);
      }
    });

    it("a policy that moved to another company refuses approval and rejection", async () => {
      const policyId = await newPolicy(db);
      const { jobId } = await completedPackage(db, { policyId });
      await db.query(`UPDATE public.policies SET company_id = $2 WHERE id = $1`, [policyId, COMPANY_B]);
      await refused(db, () => approve(db, jobId), "policy_unavailable");
      await refused(db, () => reject(db, jobId), "policy_unavailable");
    });

    it("65. a package with invalid provenance refuses approval but can be rejected", async () => {
      const { jobId } = await completedPackage(db, { pin: "e".repeat(64) });
      await refused(db, () => approve(db, jobId), "provenance_mismatch");
      assert.equal((await reject(db, jobId)).status, "REJECTED");
    });
  });

  describe("grounding", () => {
    it("35. eligible warnings with the exact acknowledgement are approved and recorded", async () => {
      const documentId = randomUUID(); // grounding references any id (documentIdMismatch is diagnostic only)
      const { jobId } = await completedPackage(db, { grounding: validGrounding(documentId, WARNINGS) });
      const g = (await rowsOf(db, jobId)).grounding.content_sha256;
      const result = await approve(db, jobId, { groundingSha256: g, warningCount: 2 });
      assert.equal(result.status, "APPROVED");
      const [event] = await packageEvents(db, jobId);
      assert.equal(event.metadata.groundingAcknowledged, true);
      assert.equal(event.metadata.groundingWarningCount, 2);
      assert.equal(event.metadata.groundingSha256, g);
      assert.deepEqual(event.metadata.request, { action: "approve", packageDigest: result.packageDigest, groundingSha256: g, groundingWarningCount: 2, rejectionReason: null });
    });

    it("36 + 37 + 38. warnings without, or with the wrong, acknowledgement are refused", async () => {
      const { jobId } = await completedPackage(db, { grounding: validGrounding(randomUUID(), WARNINGS) });
      const rows = await rowsOf(db, jobId);
      await refused(db, () => approve(db, jobId), "grounding_acknowledgement_required");
      await refused(db, () => approve(db, jobId, { groundingSha256: rows.lessons.content_sha256, warningCount: 2 }), "grounding_acknowledgement_mismatch");
      await refused(db, () => approve(db, jobId, { groundingSha256: rows.grounding.content_sha256, warningCount: 1 }), "grounding_acknowledgement_mismatch");
      await refused(db, () => approve(db, jobId, { groundingSha256: rows.grounding.content_sha256, warningCount: 3 }), "grounding_acknowledgement_mismatch");
    });

    it("39. an acknowledgement when there are no warnings is refused", async () => {
      const { jobId } = await completedPackage(db);
      const g = (await rowsOf(db, jobId)).grounding.content_sha256;
      await refused(db, () => approve(db, jobId, { groundingSha256: g, warningCount: 1 }), "grounding_acknowledgement_unexpected");
      const result = await approve(db, jobId);
      assert.equal(result.status, "APPROVED");
      assert.equal((await packageEvents(db, jobId))[0].metadata.groundingAcknowledged, false);
    });

    it("40 + 41 + 64. persisted blockers refuse approval whatever the caller sends, and the package can still be rejected", async () => {
      const ref = validGrounding(randomUUID()).sourceReferences;
      const blocked = [
        { ...validGrounding(randomUUID()), grounded: false },
        { ...validGrounding(randomUUID()), grounded: "true" },
        { ...validGrounding(randomUUID()), issues: [{ severity: "error", message: "Unsupported claim." }] },
        { ...validGrounding(randomUUID()), issues: [{ severity: "warning", message: "a" }, { severity: "critical", message: "b" }] },
        { ...validGrounding(randomUUID()), issues: [{ message: "no severity" }] },
        { ...validGrounding(randomUUID()), issues: ["warning"] },
        { ...validGrounding(randomUUID()), issues: null },
        { ...validGrounding(randomUUID()), sourceReferences: [] },
        { grounded: true, confidence: 0.9, issues: [] },
        { grounded: true, confidence: "0.9", issues: [], sourceReferences: ref },
        { grounded: true, confidence: 1.5, issues: [], sourceReferences: ref },
        { grounded: true, confidence: -0.1, issues: [], sourceReferences: ref },
        ["not", "an", "object"],
      ];
      for (const grounding of blocked) {
        const { jobId } = await completedPackage(db, { grounding });
        const g = (await rowsOf(db, jobId)).grounding.content_sha256;
        await refused(db, () => approve(db, jobId), "grounding_blocked");
        // 41: an "acknowledgement" of the blocked row is no substitute for an eligible decision.
        await refused(db, () => approve(db, jobId, { groundingSha256: g, warningCount: 1 }), "grounding_blocked");
        assert.equal((await reject(db, jobId)).status, "REJECTED");
      }
    });

    it("41. there is no caller-supplied eligibility parameter of any kind", async () => {
      const args = (await functionInfo(db)).args;
      assert.doesNotMatch(args, /eligib|grounded|decision|outcome|boolean/i);
    });

    it("42. trust boundary: the R9.5 confidence threshold is the application's; the database does not reimplement it", async () => {
      // Confidence below the application's threshold but structurally valid: R9.5 (in the trusted
      // service) blocks this before the call; the database alone cannot and does not decide it.
      const { jobId } = await completedPackage(db, { grounding: { ...validGrounding(randomUUID()), confidence: 0.05 } });
      assert.equal((await approve(db, jobId)).status, "APPROVED");
      const comment = (await db.query(`SELECT obj_description(to_regprocedure($1), 'pg_proc') AS c`, [FN])).rows[0].c;
      assert.match(comment, /R9\.5 grounding evaluator first/);
    });
  });

  describe("approval", () => {
    it("43-48. approves all nine rows, writes nine reviews and one package event, and derives the job status", async () => {
      const { jobId, documentId, policyId } = await completedPackage(db);
      const before = await rowsOf(db, jobId);
      const digest = await digestOf(db, jobId);
      const requestId = randomUUID();
      const auditBefore = Number((await db.query(`SELECT count(*) AS n FROM public.audit_logs`)).rows[0].n);
      const result = await approve(db, jobId, { requestId, digest });

      assert.deepEqual(Object.keys(result).sort(), ["auditLogId", "contentCount", "decision", "jobId", "jobStatus", "packageDigest", "replayed", "requestId", "status"]);
      assert.equal(result.requestId, requestId);
      assert.equal(result.jobId, jobId);
      assert.equal(result.decision, "approved");
      assert.equal(result.status, "APPROVED");
      assert.equal(result.jobStatus, "APPROVED");
      assert.equal(result.packageDigest, digest);
      assert.equal(result.contentCount, 9);
      assert.equal(result.replayed, false);
      assert.doesNotMatch(JSON.stringify(result), new RegExp(`${sha(TEXT)}|Workers must|storage|${documentId}`));

      const after = await rowsOf(db, jobId);
      assert.ok(CONTENT_TYPES.every((type) => after[type].status === "APPROVED" && after[type].content_sha256 === before[type].content_sha256));
      assert.equal(await jobStatus(db, jobId), "APPROVED");

      const reviews = await reviewsOf(db, jobId);
      assert.equal(reviews.length, 9);
      for (const review of reviews) {
        const row = Object.values(before).find((r) => r.id === review.generated_content_id);
        assert.equal(review.reviewer_id, USER);
        assert.equal(review.status, "approved");
        assert.equal(review.notes, null);
        assert.equal(review.content_sha256, row.content_sha256);
        assert.ok(review.reviewed_at);
      }
      assert.equal(new Set(reviews.map((r) => r.generated_content_id)).size, 9);

      const events = await packageEvents(db, jobId);
      assert.equal(events.length, 1);
      assert.equal(Number((await db.query(`SELECT count(*) AS n FROM public.audit_logs`)).rows[0].n), auditBefore + 1);
      const [event] = events;
      assert.equal(event.id, result.auditLogId);
      assert.equal(event.company_id, COMPANY);
      assert.equal(event.user_id, USER);
      assert.equal(event.action, "AI Generation Package Approved");
      assert.equal(event.metadata.requestId, requestId);
      assert.equal(event.metadata.packageDigest, digest);
      assert.deepEqual(event.metadata.contentSha256, Object.fromEntries(CONTENT_TYPES.map((t) => [t, before[t].content_sha256])));
      assert.deepEqual(event.metadata.contentIds, Object.fromEntries(CONTENT_TYPES.map((t) => [t, before[t].id])));
      assert.equal(event.metadata.sourceDocumentId, documentId);
      assert.equal(event.metadata.policyId, policyId);
      assert.equal(event.metadata.sourceTextSha256, sha(TEXT));
      assert.equal(event.metadata.sourceExtractionVersion, 2);
      assert.equal(event.metadata.groundingSha256, before.grounding.content_sha256);
      assert.equal(event.metadata.groundingWarningCount, 0);
      assert.equal(event.metadata.groundingAcknowledged, false);
      assert.equal(event.metadata.rejectionReason, null);
      assert.equal(event.metadata.jobStatus, "APPROVED");
      // The audit event is append-only (migration 020).
      await assert.rejects(as(db, `UPDATE public.audit_logs SET action = 'x' WHERE id = $1`, [event.id]), /audit_logs_append_only/);
      await assert.rejects(as(db, `DELETE FROM public.content_reviews WHERE id = $1`, [reviews[0].id]), /content_reviews_append_only/);
    });

    it("47. a super_admin is restricted to the company of their own profile (K4)", async () => {
      const { jobId } = await completedPackage(db);
      await refused(db, () => approve(db, jobId, { actor: SUPER_B }), "not_found");
      assert.equal((await approve(db, jobId, { actor: SUPER_A })).status, "APPROVED");
      assert.equal((await packageEvents(db, jobId))[0].user_id, SUPER_A);
    });

    it("53. a reviewer without an admin role is refused", async () => {
      const { jobId } = await completedPackage(db);
      await refused(db, () => approve(db, jobId, { actor: EMPLOYEE }), "forbidden");
      await refused(db, () => reject(db, jobId, { actor: EMPLOYEE }), "forbidden");
    });

    it("54. a reviewer of another company is refused (indistinguishable from a missing job)", async () => {
      const { jobId } = await completedPackage(db);
      await refused(db, () => approve(db, jobId, { actor: ADMIN_B }), "not_found");
    });

    it("job status other than READY_FOR_REVIEW is refused", async () => {
      const documentId = await insertDocument(db);
      const { jobId } = await insertClaimedJob(db, { documentId });
      await refused(db, () => approve(db, jobId, { digest: sha("x") }), "package_not_reviewable");
      await refused(db, () => reject(db, jobId, { digest: sha("x") }), "package_not_reviewable");
    });
  });

  describe("rejection", () => {
    it("55-59. rejects all nine rows, writes nine reviews with the reason and one package event, and derives REJECTED", async () => {
      const { jobId } = await completedPackage(db);
      const before = await rowsOf(db, jobId);
      const result = await reject(db, jobId, { reason: `   ${REASON}\n\t` });
      assert.equal(result.decision, "rejected");
      assert.equal(result.status, "REJECTED");
      assert.equal(result.jobStatus, "REJECTED");
      const after = await rowsOf(db, jobId);
      assert.ok(CONTENT_TYPES.every((type) => after[type].status === "REJECTED"));
      assert.equal(await jobStatus(db, jobId), "REJECTED");
      const reviews = await reviewsOf(db, jobId);
      assert.equal(reviews.length, 9);
      assert.ok(reviews.every((r) => r.status === "rejected" && r.notes === REASON && r.reviewer_id === USER
        && r.content_sha256 === Object.values(before).find((row) => row.id === r.generated_content_id).content_sha256));
      const events = await packageEvents(db, jobId);
      assert.equal(events.length, 1);
      assert.equal(events[0].action, "AI Generation Package Rejected");
      assert.equal(events[0].metadata.rejectionReason, REASON);
      assert.equal(events[0].metadata.groundingWarningCount, null);
      assert.equal(events[0].metadata.packageDigest, result.packageDigest);
      // A rejected package no longer blocks a new generation for the document (015 active-job set).
      const active = (await db.query(`SELECT count(*)::int AS n FROM public.ai_generation_jobs WHERE id = $1 AND status IN ('QUEUED','ANALYZING','GENERATING','VALIDATING','READY_FOR_REVIEW')`, [jobId])).rows[0].n;
      assert.equal(active, 0);
    });

    it("60 + 61 + 62. reasons outside 10-2000 characters after trimming are refused", async () => {
      const { jobId } = await completedPackage(db);
      for (const reason of ["too short", "  123456789  ", " ".repeat(40), "\n\t \n", "x".repeat(2001), `  ${"x".repeat(2001)}  `, "x".repeat(10001), ""]) {
        await refused(db, () => reject(db, jobId, { reason }), "invalid_rejection_reason");
      }
      assert.equal((await reject(db, jobId, { reason: `  ${"x".repeat(2000)}  ` })).status, "REJECTED");
      assert.equal((await reviewsOf(db, jobId))[0].notes.length, 2000);
    });

    it("a reason of exactly 10 characters is accepted", async () => {
      const { jobId } = await completedPackage(db);
      assert.equal((await reject(db, jobId, { reason: "0123456789" })).status, "REJECTED");
    });
  });

  describe("idempotency", () => {
    it("66. the same request id and payload returns the original outcome without new records", async () => {
      const { jobId } = await completedPackage(db);
      const requestId = randomUUID();
      const digest = await digestOf(db, jobId);
      const first = await approve(db, jobId, { requestId, digest });
      const before = await snapshot(db);
      const replay = await approve(db, jobId, { requestId, digest });
      assert.deepEqual(await snapshot(db), before);
      assert.deepEqual({ ...replay, replayed: false }, first);
      assert.equal(replay.replayed, true);
    });

    it("67-72. any other reuse of the request id is refused with request_id_conflict", async () => {
      const a = await completedPackage(db);
      const b = await completedPackage(db);
      const requestId = randomUUID();
      const digest = await digestOf(db, a.jobId);
      await approve(db, a.jobId, { requestId, digest });
      await refused(db, () => approve(db, a.jobId, { requestId, digest, actor: ADMIN2 }), "request_id_conflict"); // 67
      await refused(db, () => approve(db, b.jobId, { requestId }), "request_id_conflict"); // 68
      await refused(db, () => reject(db, a.jobId, { requestId, digest }), "request_id_conflict"); // 69
      await refused(db, () => approve(db, a.jobId, { requestId, digest: sha("other") }), "request_id_conflict"); // 70
      await refused(db, () => approve(db, a.jobId, { requestId, digest, groundingSha256: "1".repeat(64), warningCount: 1 }), "request_id_conflict"); // 71

      const w = await completedPackage(db, { grounding: validGrounding(randomUUID(), WARNINGS) });
      const g = (await rowsOf(db, w.jobId)).grounding.content_sha256;
      const ackRequest = randomUUID();
      await approve(db, w.jobId, { requestId: ackRequest, groundingSha256: g, warningCount: 2 });
      await refused(db, () => approve(db, w.jobId, { requestId: ackRequest, groundingSha256: g, warningCount: 1 }), "request_id_conflict"); // 71
      await refused(db, () => approve(db, w.jobId, { requestId: ackRequest }), "request_id_conflict"); // 71
      assert.equal((await approve(db, w.jobId, { requestId: ackRequest, groundingSha256: g, warningCount: 2 })).replayed, true);

      const r = await completedPackage(db);
      const rejectRequest = randomUUID();
      await reject(db, r.jobId, { requestId: rejectRequest, reason: REASON });
      await refused(db, () => reject(db, r.jobId, { requestId: rejectRequest, reason: `${REASON} More.` }), "request_id_conflict"); // 72
      // The stored reason is the trimmed one, so surrounding whitespace is the same request.
      assert.equal((await reject(db, r.jobId, { requestId: rejectRequest, reason: `  ${REASON} ` })).replayed, true);
    });

    it("a deactivated reviewer cannot replay their own earlier request", async () => {
      const fresh = await createDatabase("038");
      const { jobId } = await completedPackage(fresh);
      const requestId = randomUUID();
      await approve(fresh, jobId, { requestId, actor: ADMIN2 });
      await deactivate(fresh, ADMIN2);
      await refused(fresh, () => approve(fresh, jobId, { requestId, actor: ADMIN2 }), "forbidden"); // 52 as well
    });

    it("73. a duplicate package request id cannot be inserted; other entity types are unaffected", async () => {
      const { jobId } = await completedPackage(db);
      const requestId = randomUUID();
      await approve(db, jobId, { requestId });
      await assert.rejects(db.query(`INSERT INTO public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
        VALUES ($1, $2, 'x', 'ai_generation_package', gen_random_uuid(), jsonb_build_object('requestId', $3::text))`, [COMPANY, USER, requestId]),
        new RegExp(INDEX));
      await db.query(`INSERT INTO public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
        VALUES ($1, $2, 'x', 'policy', gen_random_uuid(), jsonb_build_object('requestId', $3::text)),
               ($1, $2, 'x', 'policy', gen_random_uuid(), jsonb_build_object('requestId', $3::text))`, [COMPANY, USER, requestId]);
    });

    it("74. after a decision, a second decision with a different request id is refused", async () => {
      const { jobId } = await completedPackage(db);
      const digest = await digestOf(db, jobId);
      await approve(db, jobId, { digest });
      await refused(db, () => approve(db, jobId, { digest }), "package_not_reviewable");
      await refused(db, () => reject(db, jobId, { digest }), "package_not_reviewable");
      const r = await completedPackage(db);
      await reject(db, r.jobId);
      await refused(db, () => approve(db, r.jobId), "package_not_reviewable");
    });
  });
});

describe("package review: transaction and marker (isolated databases with test-only seams)", () => {
  it("49. the marker is set to the exact transition for the nine-row update only, then cleared", async () => {
    const db = await createDatabase("038");
    const { jobId } = await completedPackage(db);
    await db.exec(`
      CREATE TABLE public.test_marker_log (content_type text, marker text);
      CREATE FUNCTION public.test_log_marker() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO public.test_marker_log VALUES (new.content_type, current_setting('safetyxp.review_transition', true)); RETURN new; END $$;
      CREATE TRIGGER zz_test_log_marker BEFORE UPDATE OF status ON public.generated_content FOR EACH ROW EXECUTE FUNCTION public.test_log_marker();
    `);
    const digest = await digestOf(db, jobId);
    const after = await db.transaction(async (tx) => {
      await tx.exec("SET LOCAL ROLE service_role");
      const result = await tx.query(`SELECT public.review_ai_generation_package($1, $2, 'approve', $3, NULL, NULL, NULL, $4) AS r`, [jobId, USER, digest, randomUUID()]);
      assert.equal(result.rows[0].r.status, "APPROVED");
      return (await tx.query(`SELECT current_setting('safetyxp.review_transition', true) AS m`)).rows[0].m;
    });
    assert.equal(after, "");
    const log = (await db.query(`SELECT content_type, marker FROM public.test_marker_log`)).rows;
    assert.equal(log.length, 9);
    assert.ok(log.every((row) => row.marker === "UNDER_REVIEW>APPROVED"));
    assert.deepEqual(log.map((row) => row.content_type).sort(), [...CONTENT_TYPES].sort());
    // Outside the function the marker is not set, so a direct update is refused again.
    const other = await completedPackage(db);
    await assert.rejects(as(db, `UPDATE public.generated_content SET status = 'APPROVED' WHERE job_id = $1`, [other.jobId]), /generated_content_status_change_not_allowed/);
  });

  it("the marker does not leak after a refused call inside a caller's transaction (savepoint)", async () => {
    const db = await createDatabase("038");
    const { jobId } = await completedPackage(db);
    const marker = await db.transaction(async (tx) => {
      await tx.exec("SAVEPOINT s");
      await assert.rejects(tx.query(`SELECT public.review_ai_generation_package($1, $2, 'approve', $3, NULL, NULL, NULL, $4)`, [jobId, USER, sha("wrong"), randomUUID()]), /package_changed/);
      await tx.exec("ROLLBACK TO SAVEPOINT s");
      return (await tx.query(`SELECT coalesce(current_setting('safetyxp.review_transition', true), '') AS m`)).rows[0].m;
    });
    assert.equal(marker, "");
  });

  it("50. a failed audit insert rolls back all nine reviews and transitions", async () => {
    const db = await createDatabase("038");
    const { jobId } = await completedPackage(db);
    await db.exec(`
      CREATE FUNCTION public.test_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF new.entity_type = 'ai_generation_package' THEN RAISE EXCEPTION 'test_audit_failure'; END IF; RETURN new; END $$;
      CREATE TRIGGER zz_test_fail_audit BEFORE INSERT ON public.audit_logs FOR EACH ROW EXECUTE FUNCTION public.test_fail_audit();
    `);
    await refused(db, () => approve(db, jobId), "test_audit_failure");
    await refused(db, () => reject(db, jobId), "test_audit_failure");
    assert.equal(await jobStatus(db, jobId), "READY_FOR_REVIEW");
  });

  it("51. a failed row update rolls back the whole transaction; unexpected errors are reported as package_review_failed", async () => {
    const db = await createDatabase("038");
    const { jobId } = await completedPackage(db);
    await db.exec(`
      CREATE FUNCTION public.test_fail_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF new.content_type = 'flashcards' THEN RAISE EXCEPTION 'test_update_failure'; END IF; RETURN new; END $$;
      CREATE TRIGGER zz_test_fail_update BEFORE UPDATE OF status ON public.generated_content FOR EACH ROW EXECUTE FUNCTION public.test_fail_update();
    `);
    await refused(db, () => approve(db, jobId), "test_update_failure");
    await db.exec(`
      CREATE OR REPLACE FUNCTION public.test_fail_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF new.content_type = 'flashcards' THEN RAISE EXCEPTION 'secret detail %', new.content USING ERRCODE = 'check_violation'; END IF; RETURN new; END $$;
    `);
    await refused(db, () => reject(db, jobId), "package_review_failed");
    assert.equal((await reviewsOf(db, jobId)).length, 0);
  });

  it("52. an inactive reviewer is refused", async () => {
    const db = await createDatabase("038");
    const { jobId } = await completedPackage(db);
    await deactivate(db, ADMIN2);
    await refused(db, () => approve(db, jobId, { actor: ADMIN2 }), "forbidden");
    await refused(db, () => reject(db, jobId, { actor: ADMIN2 }), "forbidden");
  });

  it("9. a duplicate type is refused by the function itself (migration 014's unique index dropped in the test database only)", async () => {
    const db = await createDatabase("038");
    await db.exec(`DROP INDEX public.idx_generated_content_job_content_type`);
    const { jobId } = await manualPackage(db, [...CONTENT_TYPES, "lessons"].map((type) => ({ type })));
    await refused(db, () => approve(db, jobId, { digest: sha("x") }), "package_invalid");
    await refused(db, () => reject(db, jobId, { digest: sha("x") }), "package_invalid");
  });

  it("19. a stored hash that is not lowercase SHA-256 is refused (format constraint removed in the test database only)", async () => {
    const db = await createDatabase("038");
    const { jobId } = await completedPackage(db);
    const digest = await digestOf(db, jobId);
    await db.exec(`ALTER TABLE public.generated_content DROP CONSTRAINT generated_content_content_sha256_format;
      ALTER TABLE public.generated_content DISABLE TRIGGER prevent_generated_content_identity_changes;
      UPDATE public.generated_content SET content_sha256 = upper(content_sha256) WHERE job_id = '${jobId}' AND content_type = 'lessons';
      ALTER TABLE public.generated_content ENABLE TRIGGER prevent_generated_content_identity_changes;`);
    await refused(db, () => approve(db, jobId, { digest }), "content_changed");
    await refused(db, () => reject(db, jobId, { digest }), "content_changed");
  });

  it("20. content that no longer matches its stored hash is refused (immutability trigger disabled in the test database only)", async () => {
    const db = await createDatabase("038");
    const { jobId } = await completedPackage(db);
    const digest = await digestOf(db, jobId);
    await db.exec(`ALTER TABLE public.generated_content DISABLE TRIGGER prevent_generated_content_identity_changes;
      UPDATE public.generated_content SET content = content || '{"tampered": true}'::jsonb WHERE job_id = '${jobId}' AND content_type = 'quiz_questions';
      ALTER TABLE public.generated_content ENABLE TRIGGER prevent_generated_content_identity_changes;`);
    await refused(db, () => approve(db, jobId, { digest }), "content_changed");
    await refused(db, () => reject(db, jobId, { digest }), "content_changed");
  });

  it("27. a document whose extraction version differs from the pin is refused (version constraint removed in the test database only)", async () => {
    const db = await createDatabase("038");
    const { jobId, documentId } = await completedPackage(db);
    await db.exec(`ALTER TABLE public.policy_documents DROP CONSTRAINT policy_documents_extraction_version_check;
      UPDATE public.policy_documents SET extraction_version = 3 WHERE id = '${documentId}';`);
    await refused(db, () => approve(db, jobId), "source_pin_mismatch");
  });

  it("a document whose extracted text no longer matches its stored hash is refused (hash trigger disabled in the test database only)", async () => {
    const db = await createDatabase("038");
    const { jobId, documentId } = await completedPackage(db);
    await db.exec(`ALTER TABLE public.policy_documents DISABLE TRIGGER verify_policy_document_text_sha256_update;
      UPDATE public.policy_documents SET extracted_text = extracted_text || ' Changed.' WHERE id = '${documentId}';`);
    await refused(db, () => approve(db, jobId), "source_pin_mismatch");
  });

  it("29 + 33. a dangling (unavailable) document or policy refuses approval; rejection still needs the policy", async () => {
    const db = await createDatabase("038");
    const docGone = await completedPackage(db);
    const policyId = await newPolicy(db);
    const policyGone = await completedPackage(db, { policyId });
    await db.exec(`SET session_replication_role = replica;
      DELETE FROM public.policy_documents WHERE id = '${docGone.documentId}';
      DELETE FROM public.policies WHERE id = '${policyId}';
      SET session_replication_role = origin;`);
    await refused(db, () => approve(db, docGone.jobId), "source_unavailable");
    await refused(db, () => approve(db, policyGone.jobId), "policy_unavailable");
    await refused(db, () => reject(db, policyGone.jobId), "policy_unavailable");
    assert.equal((await reject(db, docGone.jobId)).status, "REJECTED");
  });

  it("75. a request id committed by another transaction between the replay lookup and the insert is refused, and everything rolls back", async () => {
    // Deterministic stand-in for two sessions racing on one request id for different jobs: the
    // first content_reviews insert makes a conflicting package event appear, as a concurrent commit
    // would; the unique index then refuses this call's event. Real concurrency: R10.2-4.
    const db = await createDatabase("038");
    const { jobId } = await completedPackage(db);
    const requestId = randomUUID();
    await db.exec(`
      CREATE TABLE public.test_race (request_id text);
      INSERT INTO public.test_race VALUES ('${requestId}');
      CREATE FUNCTION public.test_race_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE v text;
      BEGIN
        DELETE FROM public.test_race RETURNING request_id INTO v;
        IF v IS NOT NULL THEN
          INSERT INTO public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
          VALUES ('${COMPANY}', '${USER}', 'AI Generation Package Approved', 'ai_generation_package', gen_random_uuid(), jsonb_build_object('requestId', v));
        END IF;
        RETURN new;
      END $$;
      CREATE TRIGGER zz_test_race BEFORE INSERT ON public.content_reviews FOR EACH ROW EXECUTE FUNCTION public.test_race_insert();
    `);
    const before = await snapshot(db);
    await assert.rejects(approve(db, jobId, { requestId }), /^error: request_id_conflict$|request_id_conflict/);
    assert.deepEqual(await snapshot(db), before);
    assert.equal(Number((await db.query(`SELECT count(*) AS n FROM public.test_race`)).rows[0].n), 1);
  });
});

describe("rollback 038", () => {
  async function decided() {
    const db = await createDatabase("038");
    const approved = await completedPackage(db);
    await approve(db, approved.jobId);
    const rejected = await completedPackage(db);
    await reject(db, rejected.jobId);
    const pending = await completedPackage(db);
    return { db, approved, rejected, pending };
  }

  it("76-80. removes only the package function, its digest helper and its index; 037, 020 and all data are preserved", async () => {
    const { db, pending } = await decided();
    const before = await snapshot(db);
    const otherIndexes = (await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname <> $1 ORDER BY 1`, [INDEX])).rows;
    await db.exec(rollback038());
    assert.equal(await functionInfo(db), undefined);
    assert.equal((await db.query(`SELECT to_regprocedure($1) AS f`, [DIGEST_FN])).rows[0].f, null);
    assert.equal((await db.query(`SELECT to_regclass($1) AS i`, [`public.${INDEX}`])).rows[0].i, null);
    assert.deepEqual((await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`)).rows, otherIndexes);
    assert.equal(await legacyMd5(db), MD5_037); // 77
    assert.ok(await statusGuardEnabled(db)); // 78
    assert.deepEqual(await snapshot(db), before); // 79 + 80
    assert.equal(before.reviews.length, 18);
    // Nothing can transition any more: the legacy path stays locked and no function sets the marker.
    const rows = await rowsOf(db, pending.jobId);
    await assert.rejects(as(db, `SELECT public.review_generated_content($1, $2, 'approve', $3, NULL, $4)`, [rows.lessons.id, USER, rows.lessons.content_sha256, randomUUID()]), /legacy_review_disabled/);
    await assert.rejects(as(db, `UPDATE public.generated_content SET status = 'APPROVED' WHERE id = $1`, [rows.lessons.id]), /generated_content_status_change_not_allowed/);
    assert.deepEqual((await db.query(`SELECT proname FROM pg_proc WHERE prosrc LIKE '%set_config(''safetyxp.review_transition''%'`)).rows, []);
  });

  it("refuses unless migration 038 is installed exactly (running it twice changes nothing)", async () => {
    const db = await createDatabase("037");
    await assert.rejects(db.exec(rollback038()), /rollback_038_refused/);
    await db.exec("ROLLBACK");
    assert.equal(await legacyMd5(db), MD5_037);

    const altered = await createDatabase("038");
    await altered.exec(`CREATE OR REPLACE FUNCTION public.review_ai_generation_package(p_job_id uuid, p_actor_id uuid, p_action text, p_package_digest text, p_grounding_sha256 text, p_grounding_warning_count integer, p_rejection_reason text, p_request_id uuid)
      RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$ BEGIN RETURN NULL; END; $$`);
    await assert.rejects(altered.exec(rollback038()), /rollback_038_refused/);
    await altered.exec("ROLLBACK");
    assert.notEqual(await functionInfo(altered), undefined);
  });

  it("migration 038 can be re-applied after the rollback, and decisions recorded before still block request-id reuse", async () => {
    const db = await createDatabase("038");
    const { jobId } = await completedPackage(db);
    const requestId = randomUUID();
    await approve(db, jobId, { requestId });
    await db.exec(rollback038());
    await db.exec(migration038());
    assert.equal((await functionInfo(db)).grants, "service_role:EXECUTE");
    const other = await completedPackage(db);
    await refused(db, () => approve(db, other.jobId, { requestId }), "request_id_conflict");
    assert.equal((await approve(db, jobId, { requestId })).replayed, true);
  });
});
