// Schema integration tests for policy-document text extraction (Stage B1).
// Applies the real migration files 001-027 to an in-process Postgres (PGlite) on top of a minimal stub
// of the Supabase platform (roles, auth, storage), then runs the statements that
// services/ai/document-analysis.service.ts sends as the service role. Never connects to a Supabase
// project or any other database, and writes nothing to disk.
// Run: npm run test:migrations
//
// The service updates a row with supabase.from("policy_documents").update(values).eq("id", id)
// .select("id"); PostgREST runs that as UPDATE ... WHERE id = $1 RETURNING id, and the service
// requires exactly one returned row. EXTRACTION_UPDATES must stay identical to the service's payloads.
// PGlite cannot establish the live table's columns or PostgREST's schema cache.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();

// Mirrors services/ai/document-analysis.service.ts (MIN_EXTRACTED_TEXT_LENGTH and the three updates).
// Since G2c-5 the "ready" update is { ...prepareExtractionMetadata(extraction), processing_status: "ready" }
// (services/ai/document-structure-persistence.service.ts): the text with its version 2 extraction
// metadata, where text_sha256 is the SHA-256 of the UTF-8 text, parser_versions is
// PARSER_VERSIONS[format] (services/ai/document-extraction-v2.ts) and page_count is the verified PDF
// page count, or null for DOCX.
const MIN_EXTRACTED_TEXT_LENGTH = 50;
const PARSER_VERSIONS = { pdf: { "pdf-parse": "2.4.5", "pdfjs-dist": "5.4.296" }, docx: { mammoth: "1.12.1" } };
const EXTRACTION_UPDATES = {
  extracting: () => ({ processing_status: "extracting" }),
  ready: (text, { format = "pdf", pageCount = format === "pdf" ? 1 : null } = {}) => ({
    extracted_text: text,
    extraction_version: 2,
    text_sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    parser_versions: PARSER_VERSIONS[format],
    page_count: pageCount,
    processing_status: "ready",
  }),
  failed: () => ({ processing_status: "failed" }),
};

// The readiness condition of /api/ai/generate (route.ts) and the AI job worker (ai-job.service.ts).
const isReadyForGeneration = (text) => Boolean(text && text.trim().length >= MIN_EXTRACTED_TEXT_LENGTH);

const COMPANY_A = "c0000000-0000-4000-8000-00000000000a";
const ADMIN_A = "a0000000-0000-4000-8000-00000000000a";
const POLICY_A = "b0000000-0000-4000-8000-00000000000a";
const POLICY_TEXT = "Employees must report every hazard to their supervisor before the end of the shift.";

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
  for (const name of MIGRATIONS) {
    await db.exec(migrationSql(name));
  }
  await db.exec(`
    INSERT INTO public.companies (id, name) VALUES ('${COMPANY_A}', 'A');
    INSERT INTO auth.users (id) VALUES ('${ADMIN_A}');
  `);
  await asService(db, `INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role)
    VALUES ('${ADMIN_A}', '${COMPANY_A}', 'a@a.test', 'A', 'Admin', 'admin')`);
  await db.exec(`INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY_A}', '${COMPANY_A}', 'A')`);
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

/** The upload route's row insert (app/api/policies/[policyId]/documents/upload/route.ts). */
async function insertUploadedDocument(db) {
  const id = randomUUID();
  await asService(db, `
    INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, file_type, file_size, processing_status)
    VALUES ($1, $2, $3, 'policy.pdf', $4, 'application/pdf', 1024, 'queued')`, [id, POLICY_A, COMPANY_A, `${COMPANY_A}/${POLICY_A}/policy.pdf`]);
  return id;
}

/** The service's update(values).eq("id", id).select("id"), as PostgREST runs it. Returns the updated ids. */
async function serviceUpdate(db, documentId, values) {
  const columns = Object.keys(values);
  const assignments = columns.map((column, index) => `${column} = $${index + 2}`).join(", ");
  const result = await asService(db, `UPDATE public.policy_documents SET ${assignments} WHERE id = $1 RETURNING id`,
    [documentId, ...columns.map((column) => values[column])]);
  return result.rows.map((row) => row.id);
}

const documentRow = async (db, id) =>
  (await db.query(`SELECT processing_status, extracted_text FROM public.policy_documents WHERE id = $1`, [id])).rows[0];

/** The generate route's read, with the requesting admin's session (RLS applies). */
const generateRouteRead = async (db, id) =>
  (await runAs(db, "authenticated", ADMIN_A, `
    SELECT id, company_id, extracted_text, processing_status FROM public.policy_documents
    WHERE id = $1 AND policy_id = $2`, [id, POLICY_A])).rows[0];

/** The AI worker's read (loadJobSource in ai-job.service.ts), with the service role. */
const workerRead = async (db, id) =>
  (await asService(db, `SELECT id, policy_id, company_id, extracted_text FROM public.policy_documents WHERE id = $1`, [id])).rows[0];

describe("policy_documents schema used by extraction", () => {
  let db;

  before(async () => {
    db = await createDatabase();
  });

  after(async () => {
    await db?.close();
  });

  it("has every column the extraction service writes, and no updated_at", async () => {
    const columns = (await db.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'policy_documents'`)).rows.map((row) => row.column_name);
    const written = new Set(Object.values(EXTRACTION_UPDATES).flatMap((build) => Object.keys(build("x"))));
    assert.deepEqual([...written].sort(), ["extracted_text", "extraction_version", "page_count", "parser_versions", "processing_status", "text_sha256"]);
    for (const column of written) {
      assert.ok(columns.includes(column), column);
    }
    assert.ok(!columns.includes("updated_at"));
    for (const build of Object.values(EXTRACTION_UPDATES)) {
      assert.ok(!("updated_at" in build("x")));
    }
  });

  it("returns a database error for the old payload that included updated_at", async () => {
    const id = await insertUploadedDocument(db);
    await assert.rejects(serviceUpdate(db, id, { processing_status: "extracting", updated_at: new Date().toISOString() }), /column "updated_at" of relation "policy_documents" does not exist/);
    assert.deepEqual(await documentRow(db, id), { processing_status: "queued", extracted_text: null });
  });

  it("returns no row for an unknown document, which the service treats as a failure", async () => {
    assert.deepEqual(await serviceUpdate(db, randomUUID(), EXTRACTION_UPDATES.extracting()), []);
  });
});

describe("successful extraction through the migration-built schema", () => {
  let db;
  let documentId;

  before(async () => {
    db = await createDatabase();
    documentId = await insertUploadedDocument(db);
  });

  after(async () => {
    await db?.close();
  });

  it("updates exactly the document row to 'extracting'", async () => {
    assert.deepEqual(await serviceUpdate(db, documentId, EXTRACTION_UPDATES.extracting()), [documentId]);
    assert.equal((await documentRow(db, documentId)).processing_status, "extracting");
  });

  it("saves the text and 'ready' on exactly the document row", async () => {
    assert.deepEqual(await serviceUpdate(db, documentId, EXTRACTION_UPDATES.ready(POLICY_TEXT)), [documentId]);
    assert.deepEqual(await documentRow(db, documentId), { processing_status: "ready", extracted_text: POLICY_TEXT });
  });

  it("makes the saved text available to the generate route and the AI worker, which accept it", async () => {
    const routeRow = await generateRouteRead(db, documentId);
    assert.equal(routeRow.extracted_text, POLICY_TEXT);
    assert.equal(routeRow.processing_status, "ready");
    assert.equal(isReadyForGeneration(routeRow.extracted_text), true);

    const workerRow = await workerRead(db, documentId);
    assert.equal(workerRow.extracted_text, POLICY_TEXT);
    assert.equal(isReadyForGeneration(workerRow.extracted_text), true);
  });

  it("lets a generation request for the document be claimed by the worker", async () => {
    await asService(db, `
      INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status, generation_requested_at)
      VALUES ($1, $2, $3, $4, 'QUEUED', now())`, [COMPANY_A, POLICY_A, documentId, ADMIN_A]);
    // Migration 035: the claim takes the daily attempt limits (approved: 10 global, 3 per company).
    const claimed = await asService(db, `SELECT public.claim_ai_generation_jobs($1, 5, 600, 10, 3) AS r`, [randomUUID()]);
    assert.equal(claimed.rows[0].r.jobs.length, 1);
  });

  it("agrees with the service on the 50-character boundary", async () => {
    const fifty = "a".repeat(MIN_EXTRACTED_TEXT_LENGTH);
    assert.equal(isReadyForGeneration(fifty), true);
    assert.equal(isReadyForGeneration(`  ${"a".repeat(MIN_EXTRACTED_TEXT_LENGTH - 1)}  `), false);

    const id = await insertUploadedDocument(db);
    await serviceUpdate(db, id, EXTRACTION_UPDATES.extracting());
    await serviceUpdate(db, id, EXTRACTION_UPDATES.ready(fifty));
    assert.equal(isReadyForGeneration((await generateRouteRead(db, id)).extracted_text), true);
  });
});

describe("failed extraction through the migration-built schema", () => {
  let db;

  before(async () => {
    db = await createDatabase();
  });

  after(async () => {
    await db?.close();
  });

  it("marks exactly the document row 'failed' and leaves no text", async () => {
    const id = await insertUploadedDocument(db);
    await serviceUpdate(db, id, EXTRACTION_UPDATES.extracting());
    assert.deepEqual(await serviceUpdate(db, id, EXTRACTION_UPDATES.failed()), [id]);
    assert.deepEqual(await documentRow(db, id), { processing_status: "failed", extracted_text: null });
  });

  it("is refused by the generate route's and the worker's readiness checks", async () => {
    const id = await insertUploadedDocument(db);
    await serviceUpdate(db, id, EXTRACTION_UPDATES.extracting());
    await serviceUpdate(db, id, EXTRACTION_UPDATES.failed());

    const routeRow = await generateRouteRead(db, id);
    assert.equal(routeRow.processing_status, "failed");
    assert.equal(isReadyForGeneration(routeRow.extracted_text), false);
    assert.equal(isReadyForGeneration((await workerRead(db, id)).extracted_text), false);
  });

  it("never leaves a document 'ready' without text when the text update fails", async () => {
    const id = await insertUploadedDocument(db);
    await serviceUpdate(db, id, EXTRACTION_UPDATES.extracting());
    // A failing 'ready' update (here the old updated_at payload) changes nothing; the service then marks it failed.
    await assert.rejects(serviceUpdate(db, id, { ...EXTRACTION_UPDATES.ready(POLICY_TEXT), updated_at: new Date().toISOString() }));
    assert.deepEqual(await documentRow(db, id), { processing_status: "extracting", extracted_text: null });
    await serviceUpdate(db, id, EXTRACTION_UPDATES.failed());
    assert.deepEqual(await documentRow(db, id), { processing_status: "failed", extracted_text: null });
  });

  it("allows no client role to write extraction results directly (migration 026)", async () => {
    const id = await insertUploadedDocument(db);
    await assert.rejects(
      runAs(db, "authenticated", ADMIN_A, `UPDATE public.policy_documents SET extracted_text = 'injected', processing_status = 'ready' WHERE id = $1`, [id]),
      /permission denied/
    );
    assert.deepEqual(await documentRow(db, id), { processing_status: "queued", extracted_text: null });
  });
});
