// Tests for migration 034 (immutable source pins on AI generation jobs) and its rollback.
// Applies the real migration files 001-034 and the real 034 rollback to an in-process Postgres
// (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never connects
// to a Supabase project or any other database, and writes nothing to disk.
// Run: node --test supabase/tests/ai-generation-job-source-pinning.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_034 = "034_ai_generation_job_source_pinning.sql";
const ROLLBACK_034 = "034_ai_generation_job_source_pinning.rollback.sql";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const USER = "a0000000-0000-4000-8000-00000000000a";
const POLICY = "b0000000-0000-4000-8000-00000000000a";
const POLICY_2 = "b0000000-0000-4000-8000-00000000000b";

const CONTENT_TYPES = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];
const CONTENTS_PAYLOAD = JSON.stringify(CONTENT_TYPES.map((type) => ({ content_type: type, content: { data: type } })));
const TEXT = "Section 1. Workers must wear protective equipment in every marked area of the site at all times.";
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const PIN_IMMUTABLE = /ai_generation_job_source_pin_immutable/;
const PIN_CHECK = /ai_generation_jobs_source_pin_check/;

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
const migration034 = () => readFileSync(new URL(MIGRATION_034, MIGRATIONS_DIR), "utf8");
const rollback034 = () => readFileSync(new URL(ROLLBACK_034, ROLLBACKS_DIR), "utf8");

/** Applies migrations 001..through; `beforeLast` runs just before the last one (e.g. to seed rows). */
async function createDatabase(through = "034", { beforeLast = async () => {} } = {}) {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  const names = MIGRATIONS.filter((file) => file.slice(0, 3) <= through);
  for (const [index, name] of names.entries()) {
    if (index === names.length - 1) {
      await db.exec(`
        INSERT INTO auth.users (id, email) VALUES ('${USER}', 'admin@example.test');
        INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${USER}', '${COMPANY}', 'admin@example.test', 'A', 'Admin', 'admin');
        INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY}', '${COMPANY}', 'Policy'), ('${POLICY_2}', '${COMPANY}', 'Policy 2');
      `);
      await beforeLast(db);
    }
    await db.exec(migrationSql(name));
  }
  return db;
}

/** Runs a statement as service_role (the worker's role), then restores the superuser session. */
async function asService(db, sql, params = []) {
  await db.exec("SET ROLE service_role");
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("RESET ROLE");
  }
}

/** A policy document: extraction v2 'ready' with `text` by default; `legacy` gives no metadata. */
async function insertDocument(db, { text = TEXT, legacy = false, status = "ready" } = {}) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, processing_status, extracted_text, extraction_version, text_sha256, parser_versions)
     VALUES ($1, $2, $3, 'policy.pdf', $4, $5, $6, $7, $8, $9::jsonb)`,
    [id, POLICY, COMPANY, `${COMPANY}/${POLICY}/${id}.pdf`, status, text,
      legacy ? null : 2, legacy ? null : sha(text), legacy ? null : JSON.stringify({ "test-parser": "1.0.0" })],
  );
  return id;
}

/** A job; `pin` = { hash, version } (both omitted = unpinned). Requested by default. */
async function insertJob(db, documentId, { pin, requested = true } = {}) {
  // Without a pin the pin columns are left out, so this also works before migration 034.
  const pinColumns = pin ? ", source_text_sha256, source_extraction_version" : "";
  const pinValues = pin ? ", $6, $7" : "";
  const result = await db.query(
    `INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status, generation_requested_at${pinColumns})
     VALUES ($1, $2, $3, $4, 'QUEUED', CASE WHEN $5::boolean THEN now() END${pinValues}) RETURNING id`,
    [COMPANY, POLICY, documentId, USER, requested, ...(pin ? [pin.hash ?? null, pin.version ?? null] : [])],
  );
  return result.rows[0].id;
}
const pinOf = (text = TEXT) => ({ hash: sha(text), version: 2 });

/** Claims (as the worker) the single requested job and advances it to GENERATING. Returns the token. */
async function claim(db, jobId) {
  const token = randomUUID();
  const claimed = await asService(db, `SELECT id FROM public.claim_ai_generation_jobs($1, 20, 600)`, [token]);
  assert.deepEqual(claimed.rows, [{ id: jobId }]);
  const advanced = await asService(db, `SELECT public.advance_ai_generation_job($1, $2, 'GENERATING', 'gen', 600) AS ok`, [jobId, token]);
  assert.equal(advanced.rows[0].ok, true);
  return token;
}
const complete = (db, jobId, token) =>
  asService(db, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [jobId, token, CONTENTS_PAYLOAD]).then((r) => r.rows[0].r);

const jobRow = async (db, jobId) => (await db.query(`SELECT to_jsonb(j) AS r FROM public.ai_generation_jobs j WHERE id = $1`, [jobId])).rows[0].r;
const jobRows = async (db) => (await db.query(`SELECT to_jsonb(j) AS r FROM public.ai_generation_jobs j ORDER BY created_at, id`)).rows.map((row) => row.r);
const contentCount = async (db, jobId) => Number((await db.query(`SELECT count(*) AS n FROM public.generated_content WHERE job_id = $1`, [jobId])).rows[0].n);
const without = (row, keys) => Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)));
const PIN_COLUMNS = ["source_text_sha256", "source_extraction_version"];

const columns = async (db) => (await db.query(`
  SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
         pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS "default"
  FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = 'public.ai_generation_jobs'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`)).rows;
const constraints = async (db) => (await db.query(`
  SELECT conname AS name, contype AS type, pg_catalog.pg_get_constraintdef(oid) AS definition
  FROM pg_catalog.pg_constraint WHERE conrelid = 'public.ai_generation_jobs'::regclass ORDER BY conname`)).rows;
const triggers = async (db) => (await db.query(`
  SELECT tgname AS name FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.ai_generation_jobs'::regclass AND NOT tgisinternal ORDER BY tgname`)).rows;
const security = async (db) => ({
  acl: (await db.query(`SELECT relacl::text AS acl, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.ai_generation_jobs'::regclass`)).rows,
  policies: (await db.query(`SELECT policyname, permissive, roles::text, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ai_generation_jobs' ORDER BY policyname`)).rows,
  indexes: (await db.query(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'ai_generation_jobs' ORDER BY indexname`)).rows,
});
const completionFunction = async (db) => (await db.query(`
  SELECT pg_catalog.pg_get_functiondef(p.oid) AS definition, p.proacl::text AS acl, p.prosecdef AS security_definer, p.proconfig::text AS config
  FROM pg_catalog.pg_proc p WHERE p.oid = 'public.complete_ai_generation_job(uuid, uuid, jsonb, text)'::regprocedure`)).rows[0];

// ---------------------------------------------------------------------------------------------

describe("migration 034: files", () => {
  it("follows migration 033, with a rollback", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.deepEqual(prefixes, [...prefixes].sort());
    assert.ok(MIGRATIONS.includes(MIGRATION_034));
    assert.equal(prefixes.indexOf("034"), prefixes.indexOf("033") + 1);
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_034));
  });
});

describe("migration 034: existing data and schema", () => {
  it("keeps every existing job exactly (held, requested, on legacy and failed documents) and pins none", async () => {
    let before;
    const db = await createDatabase("034", {
      beforeLast: async (d) => {
        await d.query(`INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by) VALUES ($1, $2, $3, $4)`,
          [COMPANY, POLICY, await insertDocument(d, { legacy: true }), USER]);
        await d.query(`INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by) VALUES ($1, $2, $3, $4)`,
          [COMPANY, POLICY, await insertDocument(d, { legacy: true, status: "failed" }), USER]);
        await d.query(`INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, generation_requested_at) VALUES ($1, $2, $3, $4, now())`,
          [COMPANY, POLICY, await insertDocument(d), USER]);
        before = await jobRows(d);
      },
    });
    const after = await jobRows(db);
    assert.equal(after.length, 3);
    assert.deepEqual(after.map((row) => without(row, PIN_COLUMNS)), before);
    assert.ok(after.every((row) => row.source_text_sha256 === null && row.source_extraction_version === null));
  });

  it("adds nullable text and smallint pin columns without defaults; other columns unchanged", async () => {
    let beforeColumns;
    const db = await createDatabase("034", { beforeLast: async (d) => { beforeColumns = await columns(d); } });
    const after = await columns(db);
    assert.deepEqual(after.filter((column) => PIN_COLUMNS.includes(column.name)), [
      { name: "source_text_sha256", type: "text", not_null: false, default: null },
      { name: "source_extraction_version", type: "smallint", not_null: false, default: null },
    ]);
    assert.deepEqual(after.filter((column) => !PIN_COLUMNS.includes(column.name)), beforeColumns);
  });

  it("keeps every constraint (keys and foreign keys) and adds exactly the pin check; adds one trigger", async () => {
    let beforeConstraints, beforeTriggers;
    const db = await createDatabase("034", { beforeLast: async (d) => { beforeConstraints = await constraints(d); beforeTriggers = await triggers(d); } });
    const after = await constraints(db);
    assert.deepEqual(after.filter((c) => c.name !== "ai_generation_jobs_source_pin_check"), beforeConstraints);
    assert.equal(after.length, beforeConstraints.length + 1);
    assert.deepEqual(beforeTriggers, []);
    assert.deepEqual(await triggers(db), [{ name: "prevent_ai_generation_job_source_pin_change" }]);
  });

  it("leaves the table's privileges, RLS, policies and indexes, and the completion function's privileges, unchanged", async () => {
    let beforeSecurity, beforeFunction;
    const db = await createDatabase("034", { beforeLast: async (d) => { beforeSecurity = await security(d); beforeFunction = await completionFunction(d); } });
    assert.deepEqual(await security(db), beforeSecurity);
    const afterFunction = await completionFunction(db);
    assert.deepEqual(without(afterFunction, ["definition"]), without(beforeFunction, ["definition"]));
    assert.equal(afterFunction.security_definer, false);
    assert.notEqual(afterFunction.definition, beforeFunction.definition);
  });

  it("makes the pin trigger function executable by no API role", async () => {
    const db = await createDatabase("034");
    for (const role of ["anon", "authenticated", "service_role"]) {
      const { rows } = await db.query(`SELECT has_function_privilege($1, 'public.prevent_ai_generation_job_source_pin_change()', 'EXECUTE') AS ok`, [role]);
      assert.equal(rows[0].ok, false, role);
    }
  });

  it("refuses to run twice or before migration 033", async () => {
    const applied = await createDatabase("034");
    await assert.rejects(applied.exec(migration034()), /migration_034_refused: ai_generation_jobs.source_text_sha256 or source_extraction_version already exists/);
    const early = await createDatabase("032");
    await assert.rejects(early.exec(migration034()), /migration_034_refused: migration 033 is not applied/);
  });
});

describe("migration 034: the pin constraint", () => {
  it("accepts an unpinned job and a job pinned to a v2 hash", async () => {
    const db = await createDatabase("034");
    const unpinned = await insertJob(db, await insertDocument(db, { legacy: true }), { requested: false });
    const pinned = await insertJob(db, await insertDocument(db), { pin: pinOf() });
    assert.equal((await jobRow(db, unpinned)).source_text_sha256, null);
    assert.deepEqual([(await jobRow(db, pinned)).source_text_sha256, (await jobRow(db, pinned)).source_extraction_version], [sha(TEXT), 2]);
  });

  const invalid = [
    ["a hash without a version", { hash: sha(TEXT) }],
    ["a version without a hash", { version: 2 }],
    ["an empty hash", { hash: "", version: 2 }],
    ["an uppercase hash", { hash: sha(TEXT).toUpperCase(), version: 2 }],
    ["a short hash", { hash: sha(TEXT).slice(1), version: 2 }],
    ["a non-hex hash", { hash: `${sha(TEXT).slice(1)}g`, version: 2 }],
    ["extraction version 1", { hash: sha(TEXT), version: 1 }],
    ["extraction version 3", { hash: sha(TEXT), version: 3 }],
  ];
  for (const [label, pin] of invalid) {
    it(`rejects ${label}`, async () => {
      const db = await createDatabase("034");
      await assert.rejects(insertJob(db, await insertDocument(db), { pin }), PIN_CHECK);
    });
  }
});

describe("migration 034: pin immutability", () => {
  const OTHER = sha("Different text that is long enough to be a different source document entirely.");
  const changes = [
    ["changing a populated hash", { pin: pinOf() }, `source_text_sha256 = '${OTHER}'`],
    ["changing a populated version", { pin: pinOf() }, `source_extraction_version = 3`],
    ["changing both", { pin: pinOf() }, `source_text_sha256 = '${OTHER}', source_extraction_version = 3`],
    ["clearing a pin", { pin: pinOf() }, `source_text_sha256 = NULL, source_extraction_version = NULL`],
    ["pinning an unpinned job (NULL to a value)", {}, `source_text_sha256 = '${sha(TEXT)}', source_extraction_version = 2`],
  ];
  for (const [label, options, assignment] of changes) {
    it(`refuses ${label}, as the owner and as service_role, changing nothing`, async () => {
      const db = await createDatabase("034");
      const jobId = await insertJob(db, await insertDocument(db), options);
      const before = await jobRow(db, jobId);
      await assert.rejects(db.query(`UPDATE public.ai_generation_jobs SET ${assignment} WHERE id = $1`, [jobId]), PIN_IMMUTABLE);
      await assert.rejects(asService(db, `UPDATE public.ai_generation_jobs SET ${assignment} WHERE id = $1`, [jobId]), PIN_IMMUTABLE);
      assert.deepEqual(await jobRow(db, jobId), before);
    });
  }

  it("allows every other update (lifecycle, lease, message), on pinned and unpinned jobs", async () => {
    const db = await createDatabase("034");
    const pinned = await insertJob(db, await insertDocument(db), { pin: pinOf(), requested: false });
    const unpinned = await insertJob(db, await insertDocument(db, { legacy: true }), { requested: false });
    for (const jobId of [pinned, unpinned]) {
      await asService(db, `UPDATE public.ai_generation_jobs SET last_message = 'x', generation_requested_at = now(), updated_at = now() WHERE id = $1`, [jobId]);
      await asService(db, `UPDATE public.ai_generation_jobs SET lease_expires_at = now(), attempt_count = attempt_count + 1, status = 'CANCELLED' WHERE id = $1`, [jobId]);
      await asService(db, `UPDATE public.ai_generation_jobs SET source_text_sha256 = source_text_sha256, source_extraction_version = source_extraction_version WHERE id = $1`, [jobId]);
    }
    assert.equal((await jobRow(db, pinned)).source_text_sha256, sha(TEXT));
    assert.equal((await jobRow(db, pinned)).last_message, "x");
    assert.equal((await jobRow(db, unpinned)).source_text_sha256, null);
  });
});

describe("migration 034: completion verifies the pin", () => {
  it("completes a job whose document still has the pinned source", async () => {
    const db = await createDatabase("034");
    const jobId = await insertJob(db, await insertDocument(db), { pin: pinOf() });
    const token = await claim(db, jobId);
    assert.equal(await complete(db, jobId, token), "completed");
    assert.equal((await jobRow(db, jobId)).status, "READY_FOR_REVIEW");
    assert.equal(await contentCount(db, jobId), 9);
    assert.equal(await complete(db, jobId, token), "already_completed");
  });

  const refusals = [
    ["the job is unpinned", { pin: undefined }, async () => {}, /source_pin_missing/],
    ["the document's text (and hash) changed", { pin: pinOf() }, async (db, doc) => {
      const text = `${TEXT} Amended.`;
      await db.query(`UPDATE public.policy_documents SET extracted_text = $2, text_sha256 = $3 WHERE id = $1`, [doc, text, sha(text)]);
    }, /source_pin_mismatch/],
    ["the document lost its extraction version (legacy metadata)", { pin: pinOf() }, async (db, doc) => {
      await db.query(`UPDATE public.policy_documents SET extraction_version = NULL, text_sha256 = NULL, parser_versions = NULL WHERE id = $1`, [doc]);
    }, /source_pin_mismatch/],
    ["the job is pinned to a different hash", { pin: pinOf("Some other source text that was never this document's extracted text.") }, async () => {}, /source_pin_mismatch/],
    ["the document is no longer ready", { pin: pinOf() }, async (db, doc) => {
      await db.query(`UPDATE public.policy_documents SET processing_status = 'failed' WHERE id = $1`, [doc]);
    }, /source_not_ready/],
    ["the document moved to another policy", { pin: pinOf() }, async (db, doc) => {
      await db.query(`UPDATE public.policy_documents SET policy_id = $2 WHERE id = $1`, [doc, POLICY_2]);
    }, /source_pin_mismatch/],
  ];
  for (const [label, options, change, code] of refusals) {
    it(`refuses (writing nothing, job unchanged) when ${label}`, async () => {
      const db = await createDatabase("034");
      const doc = await insertDocument(db);
      const jobId = await insertJob(db, doc, options);
      const token = await claim(db, jobId);
      await change(db, doc);
      const before = await jobRow(db, jobId);
      await assert.rejects(complete(db, jobId, token), code);
      assert.equal(await contentCount(db, jobId), 0);
      assert.deepEqual(await jobRow(db, jobId), before);
    });
  }

  it("still applies the worker-token, lease and state checks first", async () => {
    const db = await createDatabase("034");
    const unpinned = await insertJob(db, await insertDocument(db, { legacy: true }));
    const token = await claim(db, unpinned);
    // A wrong token is answered as before, without revealing anything about the source.
    assert.equal(await complete(db, unpinned, randomUUID()), "not_owner");
    assert.equal(await complete(db, randomUUID(), token), "not_found");
    // A job that is no longer in progress (e.g. its lease was released) is not completed.
    await db.query(`UPDATE public.ai_generation_jobs SET status = 'QUEUED', worker_token = $2 WHERE id = $1`, [unpinned, token]);
    assert.equal(await complete(db, unpinned, token), "not_owner");
    assert.equal(await contentCount(db, unpinned), 0);
  });

  it("is still executable only by service_role", async () => {
    const db = await createDatabase("034");
    for (const [role, expected] of [["anon", false], ["authenticated", false], ["service_role", true]]) {
      const { rows } = await db.query(`SELECT has_function_privilege($1, 'public.complete_ai_generation_job(uuid, uuid, jsonb, text)', 'EXECUTE') AS ok`, [role]);
      assert.equal(rows[0].ok, expected, role);
    }
  });
});

describe("Stage 2E.4: content provenance through the real completion and review functions", () => {
  // The worker's envelope: provenance next to prompt_version, provider output only under data.
  const envelopes = (provenance) => JSON.stringify(CONTENT_TYPES.map((type) => ({
    content_type: type,
    content: { version: 1, generated_at: "2026-11-14T00:00:00.000Z", prompt_version: "1.3", ...provenance, data: { data: type } },
  })));

  it("stores the job pin's provenance verbatim on all nine rows; approval and publication work unchanged", async () => {
    const db = await createDatabase("034");
    const jobId = await insertJob(db, await insertDocument(db), { pin: pinOf() });
    const token = await claim(db, jobId);
    const provenance = { source_text_sha256: sha(TEXT), source_extraction_version: 2 };
    const done = await asService(db, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [jobId, token, envelopes(provenance)]);
    assert.equal(done.rows[0].r, "completed");

    const rows = (await db.query(`SELECT id, content, content_sha256 FROM public.generated_content WHERE job_id = $1 ORDER BY content_type`, [jobId])).rows;
    assert.equal(rows.length, 9);
    for (const row of rows) {
      assert.equal(row.content.source_text_sha256, sha(TEXT));
      assert.equal(row.content.source_extraction_version, 2);
      assert.match(row.content_sha256, /^[0-9a-f]{64}$/); // the review hash is computed as before
    }

    const review = async (row, action, expected) => (await asService(db,
      `SELECT public.review_generated_content($1, $2, $3, $4, $5, $6) AS r`,
      [row.id, USER, action, expected, null, randomUUID()])).rows[0].r;
    const approved = await review(rows[0], "approve", rows[0].content_sha256);
    assert.equal(approved.status, "APPROVED");
    const published = await review(rows[0], "publish", null);
    assert.equal(published.status, "PUBLISHED");
    const after = (await db.query(`SELECT content, status FROM public.generated_content WHERE id = $1`, [rows[0].id])).rows[0];
    assert.deepEqual(after, { content: rows[0].content, status: "PUBLISHED" });
  });

  it("a completion-time source change still commits nothing, whatever provenance the entries carry", async () => {
    const db = await createDatabase("034");
    const doc = await insertDocument(db);
    const jobId = await insertJob(db, doc, { pin: pinOf() });
    const token = await claim(db, jobId);
    const text = `${TEXT} Amended.`;
    await db.query(`UPDATE public.policy_documents SET extracted_text = $2, text_sha256 = $3 WHERE id = $1`, [doc, text, sha(text)]);
    await assert.rejects(asService(db, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`,
      [jobId, token, envelopes({ source_text_sha256: sha(text), source_extraction_version: 2 })]), /source_pin_mismatch/);
    assert.equal(await contentCount(db, jobId), 0);
  });
});

describe("migration 034: rollback", () => {
  it("restores the post-033 schema and completion function, keeping every (unpinned) job", async () => {
    let beforeColumns, beforeConstraints, beforeSecurity, beforeFunction;
    const db = await createDatabase("034", {
      beforeLast: async (d) => {
        await insertJob(d, await insertDocument(d, { legacy: true }), { requested: false });
        beforeColumns = await columns(d);
        beforeConstraints = await constraints(d);
        beforeSecurity = await security(d);
        beforeFunction = await completionFunction(d);
      },
    });
    await insertJob(db, await insertDocument(db, { legacy: true, status: "failed" }), { requested: false });
    const beforeRollback = await jobRows(db);

    await db.exec(rollback034());

    assert.deepEqual(await columns(db), beforeColumns);
    assert.deepEqual(await constraints(db), beforeConstraints);
    assert.deepEqual(await triggers(db), []);
    assert.deepEqual(await security(db), beforeSecurity);
    assert.deepEqual(await completionFunction(db), beforeFunction);
    const { rows } = await db.query(`SELECT to_regprocedure('public.prevent_ai_generation_job_source_pin_change()') AS fn`);
    assert.equal(rows[0].fn, null);
    assert.deepEqual(await jobRows(db), beforeRollback.map((row) => without(row, PIN_COLUMNS)));
  });

  it("refuses, changing nothing, while any job is pinned", async () => {
    const db = await createDatabase("034");
    await insertJob(db, await insertDocument(db), { pin: pinOf(), requested: false });
    const before = { rows: await jobRows(db), columns: await columns(db), constraints: await constraints(db), triggers: await triggers(db), fn: await completionFunction(db) };
    await assert.rejects(db.exec(rollback034()), /rollback_034_refused: pinned jobs exist/);
    await db.exec("ROLLBACK");
    assert.deepEqual({ rows: await jobRows(db), columns: await columns(db), constraints: await constraints(db), triggers: await triggers(db), fn: await completionFunction(db) }, before);
  });

  it("refuses when migration 034 is not applied", async () => {
    const db = await createDatabase("033");
    await assert.rejects(db.exec(rollback034()), /rollback_034_refused: migration 034 is not \(fully\) applied/);
  });

  it("leaves a database where migration 034 applies again", async () => {
    const db = await createDatabase("034");
    await db.exec(rollback034());
    await db.exec(migration034());
    assert.deepEqual(await triggers(db), [{ name: "prevent_ai_generation_job_source_pin_change" }]);
  });
});
