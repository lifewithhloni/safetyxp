// Tests for migration 037 (legacy per-row review lockdown, Stage R10.2-0) and its rollback.
// Applies the real migration files 001-037 and the real 037 rollback to an in-process Postgres
// (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never connects
// to a Supabase project or any other database, and writes nothing to disk.
// Run: node --test supabase/tests/legacy-per-row-review-lockdown.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_037 = "037_legacy_per_row_review_lockdown.sql";
const ROLLBACK_037 = "037_legacy_per_row_review_lockdown.rollback.sql";
const MD5_022 = "b7e01dc1d541c2e12d0de399252d62b0";
const MD5_037 = "64d673c490bc2eb916ff1a04fdbefa64";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const USER = "a0000000-0000-4000-8000-00000000000a";
const POLICY = "b0000000-0000-4000-8000-00000000000a";
const CONTENT_TYPES = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];
const TEXT = "Section 1. Workers must wear protective equipment in every marked area of the site at all times.";
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const DISABLED = /legacy_review_disabled/;
const ACTIONS = ["approve", "reject", "publish"];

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
const migration037 = () => readFileSync(new URL(MIGRATION_037, MIGRATIONS_DIR), "utf8");
const rollback037 = () => readFileSync(new URL(ROLLBACK_037, ROLLBACKS_DIR), "utf8");

/** Applies migrations 001..through to a fresh in-process database, with one company, admin and policy. */
async function createDatabase(through) {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) {
    await db.exec(migrationSql(name));
    if (name.startsWith("001_")) {
      await db.exec(`
        INSERT INTO auth.users (id, email) VALUES ('${USER}', 'admin@example.test');
        INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${USER}', '${COMPANY}', 'admin@example.test', 'A', 'Admin', 'admin');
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

async function insertDocument(db, text = TEXT) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, processing_status, extracted_text, extraction_version, text_sha256, parser_versions)
     VALUES ($1, $2, $3, 'policy.pdf', $4, 'ready', $5, 2, $6, '{"test-parser":"1.0.0"}'::jsonb)`,
    [id, POLICY, COMPANY, `${COMPANY}/${POLICY}/${id}.pdf`, text, sha(text)],
  );
  return id;
}

/** A pinned job already claimed by a worker (status GENERATING), so complete_ai_generation_job can run. */
async function insertClaimedJob(db, documentId, text = TEXT) {
  const token = randomUUID();
  const result = await db.query(
    `INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status, attempt_count, worker_token,
       claimed_at, lease_expires_at, generation_requested_at, source_text_sha256, source_extraction_version)
     VALUES ($1, $2, $3, $4, 'GENERATING', 1, $5, now(), now() + interval '10 minutes', now(), $6, 2) RETURNING id`,
    [COMPANY, POLICY, documentId, USER, token, sha(text)],
  );
  return { jobId: result.rows[0].id, token };
}

/** The nine provenance envelopes the worker builds (buildGeneratedContentEntries). */
const envelopes = (text = TEXT) => JSON.stringify(CONTENT_TYPES.map((type) => ({
  content_type: type,
  content: { version: 1, generated_at: "2026-11-16T08:00:00.000Z", prompt_version: "1.3", source_text_sha256: sha(text), source_extraction_version: 2, data: { type } },
})));

/** A generated package through the real worker completion path. Returns the job id. */
async function completedPackage(db) {
  const documentId = await insertDocument(db);
  const { jobId, token } = await insertClaimedJob(db, documentId);
  const result = await as(db, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [jobId, token, envelopes()]);
  assert.equal(result.rows[0].r, "completed");
  return jobId;
}

const contentOf = async (db, jobId, type) =>
  (await db.query(`SELECT id, status, content_sha256 FROM public.generated_content WHERE job_id = $1 AND content_type = $2`, [jobId, type])).rows[0];

async function insertUnlinked(db, content, status = "UNDER_REVIEW") {
  const id = randomUUID();
  await db.query(
    `INSERT INTO public.generated_content (id, company_id, policy_id, content_type, content, status, created_by)
     VALUES ($1, $2, $3, 'lessons', $4::jsonb, $5, $6)`,
    [id, COMPANY, POLICY, JSON.stringify(content), status, USER],
  );
  return (await db.query(`SELECT id, status, content_sha256 FROM public.generated_content WHERE id = $1`, [id])).rows[0];
}

/** The legacy per-row RPC as the application called it (service_role). */
const review = (db, contentId, action, { hash = null, notes = null, role = "service_role" } = {}) =>
  as(db, `SELECT public.review_generated_content($1, $2, $3, $4, $5, $6) AS r`,
    [contentId, USER, action, action === "publish" ? null : hash, action === "reject" ? (notes ?? "Not accurate enough to publish.") : null, randomUUID()], role);

const snapshot = async (db) => ({
  content: (await db.query(`SELECT to_jsonb(c) AS r FROM public.generated_content c ORDER BY id`)).rows.map((row) => row.r),
  reviews: (await db.query(`SELECT to_jsonb(r) AS r FROM public.content_reviews r ORDER BY id`)).rows.map((row) => row.r),
  audit: (await db.query(`SELECT to_jsonb(a) AS r FROM public.audit_logs a ORDER BY id`)).rows.map((row) => row.r),
  jobs: (await db.query(`SELECT id, status, last_message FROM public.ai_generation_jobs ORDER BY id`)).rows,
});

const reviewFunction = async (db) => (await db.query(`
  SELECT md5(replace(p.prosrc, chr(13), '')) AS md5, pg_get_function_identity_arguments(p.oid) AS args, p.prorettype::regtype::text AS returns,
         p.provolatile AS volatility, p.prosecdef AS security_definer, p.proconfig::text AS config, p.proowner::regrole::text AS owner,
         (SELECT string_agg(CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type, ',' ORDER BY 1)
            FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS grants,
         obj_description(p.oid, 'pg_proc') AS comment
  FROM pg_proc p WHERE p.oid = 'public.review_generated_content(uuid, uuid, text, text, text, uuid)'::regprocedure`)).rows[0];

/**
 * The pre-037 world: through migration 036, with every kind of row the lockdown must cover and real
 * review history written by the migration 022 function (approved, published and rejected rows).
 */
async function seededBefore037() {
  const db = await createDatabase("036");
  const packageJob = await completedPackage(db);
  const historyJob = await completedPackage(db);

  // Review history through the legacy function (still the 022 implementation here).
  const lessons = await contentOf(db, historyJob, "lessons");
  await review(db, lessons.id, "approve", { hash: lessons.content_sha256 });
  await review(db, lessons.id, "publish");
  const quiz = await contentOf(db, historyJob, "quiz_questions");
  await review(db, quiz.id, "approve", { hash: quiz.content_sha256 });
  const summary = await contentOf(db, historyJob, "summary");
  await review(db, summary.id, "reject", { hash: summary.content_sha256 });

  // Legacy content (no job, no provenance), a regenerated copy (no job, copied provenance) and
  // orphans (their job was deleted, e.g. by a policy-document deletion cascade).
  const legacy = await insertUnlinked(db, { version: 1, data: { type: "legacy" } });
  const regenerated = await insertUnlinked(db, {
    version: 2, generated_at: "2026-11-16T08:00:00.000Z", prompt_version: "1.3", source_text_sha256: sha(TEXT), source_extraction_version: 2,
    data: { type: "lessons" }, regenerated_from: lessons.id,
  });
  const orphanJob = await completedPackage(db);
  const orphanApproved = await contentOf(db, orphanJob, "flashcards");
  await review(db, orphanApproved.id, "approve", { hash: orphanApproved.content_sha256 });
  await db.query(`DELETE FROM public.ai_generation_jobs WHERE id = $1`, [orphanJob]);
  const orphan = (await db.query(`SELECT id, status, content_sha256 FROM public.generated_content WHERE id = $1`, [(await db.query(
    `SELECT id FROM public.generated_content WHERE job_id IS NULL AND content_type = 'scenarios'`)).rows[0].id])).rows[0];
  const orphanApprovedRow = (await db.query(`SELECT id, status, content_sha256, job_id FROM public.generated_content WHERE id = $1`, [orphanApproved.id])).rows[0];
  assert.equal(orphanApprovedRow.job_id, null);

  const rows = {
    jobLinked: await contentOf(db, packageJob, "lessons"),
    jobLinkedInternal: await contentOf(db, packageJob, "grounding"),
    approvedJobLinked: await contentOf(db, historyJob, "quiz_questions"),
    publishedJobLinked: await contentOf(db, historyJob, "lessons"),
    rejectedJobLinked: await contentOf(db, historyJob, "summary"),
    legacy,
    regenerated,
    orphan,
    orphanApproved: { id: orphanApprovedRow.id, status: orphanApprovedRow.status, content_sha256: orphanApprovedRow.content_sha256 },
  };
  return { db, rows, packageJob, historyJob };
}

async function lockedDown() {
  const seeded = await seededBefore037();
  const before = await snapshot(seeded.db);
  await seeded.db.exec(migration037());
  return { ...seeded, before };
}

// ---------------------------------------------------------------------------------------------

describe("migration 037: files", () => {
  it("follows migration 036, with a rollback", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.ok(MIGRATIONS.includes(MIGRATION_037));
    assert.equal(prefixes.indexOf("037"), prefixes.indexOf("036") + 1);
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_037));
  });

  it("the rollback carries the migration 022 function text verbatim", () => {
    const original = readFileSync(new URL("022_employee_deactivation.sql", MIGRATIONS_DIR), "utf8").replace(/\r/g, "");
    const start = original.indexOf("create or replace function public.review_generated_content(");
    const end = original.indexOf("$$;", original.indexOf("as $$", start)) + 3;
    assert.ok(start > 0 && end > start);
    assert.ok(rollback037().replace(/\r/g, "").includes(original.slice(start, end)));
  });
});

describe("migration 037: existing data", () => {
  it("14 + 24. changes no generated content, review or audit record and no job", async () => {
    const { db, before } = await lockedDown();
    assert.deepEqual(await snapshot(db), before);
    // The seed really holds approved, published and rejected rows and their history.
    const statuses = before.content.map((row) => row.status);
    for (const status of ["UNDER_REVIEW", "APPROVED", "PUBLISHED", "REJECTED"]) assert.ok(statuses.includes(status), status);
    assert.equal(before.reviews.length, 4);
    assert.ok(before.audit.length >= 5);
  });
});

describe("migration 037: every legacy per-row action is refused", () => {
  it("1 + 2 + 3 + 4..8. approve, reject and publish are refused for every kind of row, even with the correct hash and a valid transition", async () => {
    const { db, rows, before } = await lockedDown();
    for (const [kind, row] of Object.entries(rows)) {
      for (const action of ACTIONS) {
        await assert.rejects(review(db, row.id, action, { hash: row.content_sha256 }), DISABLED, `${kind} ${action}`);
      }
    }
    // 9 + 10 + 11: nothing changed, nothing was recorded.
    assert.deepEqual(await snapshot(db), before);
  });

  it("refuses before validating anything: unknown ids, null arguments, bad actions and other actors", async () => {
    const { db, before } = await lockedDown();
    await assert.rejects(review(db, randomUUID(), "approve", { hash: "0".repeat(64) }), DISABLED);
    await assert.rejects(as(db, `SELECT public.review_generated_content(NULL, NULL, NULL, NULL, NULL, NULL)`), DISABLED);
    await assert.rejects(as(db, `SELECT public.review_generated_content($1, $2, 'delete', NULL, NULL, $3)`, [randomUUID(), randomUUID(), randomUUID()]), DISABLED);
    assert.deepEqual(await snapshot(db), before);
  });

  it("refuses for the database owner too (not only service_role), and stays service_role-only for API roles", async () => {
    const { db, rows, before } = await lockedDown();
    await assert.rejects(db.query(`SELECT public.review_generated_content($1, $2, 'approve', $3, NULL, $4)`,
      [rows.jobLinked.id, USER, rows.jobLinked.content_sha256, randomUUID()]), DISABLED);
    for (const role of ["authenticated", "anon"]) {
      await assert.rejects(review(db, rows.jobLinked.id, "approve", { hash: rows.jobLinked.content_sha256, role }), /permission denied/);
    }
    assert.deepEqual(await snapshot(db), before);
  });

  it("a replay of a request id that succeeded before 037 is refused too (no stored outcome is returned)", async () => {
    const db = await createDatabase("036");
    const jobId = await completedPackage(db);
    const row = await contentOf(db, jobId, "lessons");
    const requestId = randomUUID();
    const first = await as(db, `SELECT public.review_generated_content($1, $2, 'approve', $3, NULL, $4) AS r`, [row.id, USER, row.content_sha256, requestId]);
    assert.equal(first.rows[0].r.status, "APPROVED");
    await db.exec(migration037());
    await assert.rejects(as(db, `SELECT public.review_generated_content($1, $2, 'approve', $3, NULL, $4)`, [row.id, USER, row.content_sha256, requestId]), DISABLED);
  });
});

describe("migration 037: no other transition path", () => {
  it("13. the status, immutability and delete guards still refuse direct writes, for service_role too", async () => {
    const { db, rows, before } = await lockedDown();
    await assert.rejects(as(db, `UPDATE public.generated_content SET status = 'APPROVED' WHERE id = $1`, [rows.jobLinked.id]), /generated_content_status_change_not_allowed/);
    await assert.rejects(as(db, `UPDATE public.generated_content SET status = 'PUBLISHED' WHERE id = $1`, [rows.approvedJobLinked.id]), /generated_content_status_change_not_allowed/);
    await assert.rejects(as(db, `UPDATE public.generated_content SET content = '{}'::jsonb WHERE id = $1`, [rows.jobLinked.id]), /generated_content_immutable/);
    await assert.rejects(as(db, `DELETE FROM public.generated_content WHERE id = $1`, [rows.legacy.id]), /generated_content_delete_not_allowed/);
    await assert.rejects(as(db, `INSERT INTO public.generated_content (company_id, content_type, content, status) VALUES ($1, 'lessons', '{}', 'PUBLISHED')`, [COMPANY]), /generated_content_insert_status_not_allowed/);
    assert.deepEqual(await snapshot(db), before);
  });

  it("no database function sets the review-transition marker any more", async () => {
    const { db } = await lockedDown();
    const setters = (await db.query(`
      SELECT p.oid::regprocedure::text AS fn FROM pg_proc p
      WHERE p.prosrc LIKE '%set_config(''safetyxp.review_transition''%'`)).rows;
    assert.deepEqual(setters, []);
  });

  it("the function keeps its signature, return type, SECURITY INVOKER, empty search_path, owner and service_role-only grant", async () => {
    const db = await createDatabase("036");
    const before = await reviewFunction(db);
    await db.exec(migration037());
    const after = await reviewFunction(db);
    assert.equal(before.md5, MD5_022);
    assert.equal(after.md5, MD5_037);
    for (const key of ["args", "returns", "volatility", "security_definer", "config", "owner", "grants"]) assert.deepEqual(after[key], before[key], key);
    assert.equal(after.grants, "service_role:EXECUTE");
    assert.equal(before.comment, null);
    assert.match(after.comment, /Disabled by migration 037/);
  });
});

describe("migration 037: package generation is unaffected", () => {
  it("12. the worker completion path still commits a nine-row UNDER_REVIEW package and marks the job READY_FOR_REVIEW", async () => {
    const { db } = await lockedDown();
    const jobId = await completedPackage(db);
    const rows = (await db.query(`SELECT content_type, status, content->>'source_text_sha256' AS pin FROM public.generated_content WHERE job_id = $1 ORDER BY content_type`, [jobId])).rows;
    assert.equal(rows.length, 9);
    assert.deepEqual(rows.map((row) => row.content_type), [...CONTENT_TYPES].sort());
    assert.ok(rows.every((row) => row.status === "UNDER_REVIEW" && row.pin === sha(TEXT)));
    assert.equal((await db.query(`SELECT status FROM public.ai_generation_jobs WHERE id = $1`, [jobId])).rows[0].status, "READY_FOR_REVIEW");
    // ...and its rows cannot be reviewed per row either.
    const row = await contentOf(db, jobId, "flashcards");
    await assert.rejects(review(db, row.id, "approve", { hash: row.content_sha256 }), DISABLED);
  });
});

describe("migration 037: preconditions", () => {
  it("refuses when the installed function is not the migration 022 implementation, and changes nothing", async () => {
    const db = await createDatabase("036");
    await db.exec(`CREATE OR REPLACE FUNCTION public.review_generated_content(p_content_id uuid, p_actor_id uuid, p_action text, p_expected_sha256 text, p_notes text, p_request_id uuid)
      RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ BEGIN RETURN '{}'::jsonb; END; $$`);
    const before = await reviewFunction(db);
    await assert.rejects(db.exec(migration037()), /migration_037_refused: the installed review_generated_content is not the migration 022 implementation/);
    assert.deepEqual(await reviewFunction(db), before);
  });

  it("refuses when the function is executable by another role", async () => {
    const db = await createDatabase("036");
    await db.exec(`GRANT EXECUTE ON FUNCTION public.review_generated_content(uuid, uuid, text, text, text, uuid) TO authenticated`);
    await assert.rejects(db.exec(migration037()), /migration_037_refused: review_generated_content is executable by a role other than service_role/);
  });

  it("refuses to apply twice (the lockdown is not the 022 implementation)", async () => {
    const db = await createDatabase("037");
    await assert.rejects(db.exec(migration037()), /migration_037_refused/);
    assert.equal((await reviewFunction(db)).md5, MD5_037);
  });
});

describe("rollback 037", () => {
  it("22. restores the exact migration 022 function: body, properties, grants and no comment", async () => {
    const db = await createDatabase("036");
    const original = await reviewFunction(db);
    await db.exec(migration037());
    await db.exec(rollback037());
    assert.deepEqual(await reviewFunction(db), original);
  });

  it("24. changes no generated content, review or audit record", async () => {
    const { db, before } = await lockedDown();
    await db.exec(rollback037());
    assert.deepEqual(await snapshot(db), before);
  });

  it("23. the restored function passes the legacy baseline: approve, publish, reject, replay, hash binding and actor checks", async () => {
    const db = await createDatabase("036");
    const jobId = await completedPackage(db);
    await db.exec(migration037());
    await db.exec(rollback037());

    const lessons = await contentOf(db, jobId, "lessons");
    const requestId = randomUUID();
    const approved = await as(db, `SELECT public.review_generated_content($1, $2, 'approve', $3, NULL, $4) AS r`, [lessons.id, USER, lessons.content_sha256, requestId]);
    assert.equal(approved.rows[0].r.status, "APPROVED");
    const replay = await as(db, `SELECT public.review_generated_content($1, $2, 'approve', $3, NULL, $4) AS r`, [lessons.id, USER, lessons.content_sha256, requestId]);
    assert.equal(replay.rows[0].r.replayed, true);
    const published = await review(db, lessons.id, "publish");
    assert.equal(published.rows[0].r.status, "PUBLISHED");

    const summary = await contentOf(db, jobId, "summary");
    await assert.rejects(review(db, summary.id, "reject", { hash: summary.content_sha256, notes: " " }), /notes_required/);
    const rejected = await review(db, summary.id, "reject", { hash: summary.content_sha256 });
    assert.equal(rejected.rows[0].r.status, "REJECTED");

    const quiz = await contentOf(db, jobId, "quiz_questions");
    await assert.rejects(review(db, quiz.id, "approve", { hash: "0".repeat(64) }), /content_changed/);
    await assert.rejects(review(db, quiz.id, "publish"), /invalid_transition/);
    // An actor who is not an active admin of the company is refused (profile roles are trigger-protected, so an unknown actor is used).
    await assert.rejects(as(db, `SELECT public.review_generated_content($1, $2, 'approve', $3, NULL, $4)`, [quiz.id, randomUUID(), quiz.content_sha256, randomUUID()]), /forbidden/);

    assert.equal(Number((await db.query(`SELECT count(*) AS n FROM public.content_reviews`)).rows[0].n), 2);
  });

  it("refuses unless the migration 037 lockdown is installed (running it twice changes nothing)", async () => {
    const db = await createDatabase("036");
    await assert.rejects(db.exec(rollback037()), /rollback_037_refused: the installed review_generated_content is not the migration 037 lockdown/);
    // The rollback script opened a transaction; psql with ON_ERROR_STOP would exit, here it is ended explicitly.
    await db.exec("ROLLBACK");
    assert.equal((await reviewFunction(db)).md5, MD5_022);
  });

  it("migration 037 can be re-applied after the rollback", async () => {
    const db = await createDatabase("037");
    await db.exec(rollback037());
    await db.exec(migration037());
    assert.equal((await reviewFunction(db)).md5, MD5_037);
  });
});
