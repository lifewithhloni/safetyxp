// Tests for migration 030 (policy document structure persistence) and its rollback.
// Applies the real migration files 001-030 and the real 030 rollback to an in-process Postgres
// (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never connects
// to a Supabase project or any other database, and writes nothing to disk.
// Run: node --test supabase/tests/policy-document-structures.test.mjs (Jest runs it through the .ts wrapper)
//
// Structures are real G2a structures: services/ai/document-structure.service.ts is imported directly
// (Node strips its types), so the JSON checks are tested against the actual contract.
//
// What PGlite can establish: columns, constraints, the hash trigger, the composite foreign key, RLS,
// grants and what each role can do on the SQL that PostgREST runs.
// What it cannot: MAINTAIN (PGlite is PostgreSQL 16.4; MAINTAIN exists from 17) and Supabase's real
// default privileges (stubbed below as in the other suites). The MAINTAIN handling is covered by
// static assertions on the migration text and by the migration's own aclexplode post-check.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { buildDocumentStructure, hashDocumentStructure } from "../../services/ai/document-structure.service.ts";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_030 = "030_policy_document_structures.sql";
const ROLLBACK_030 = "030_policy_document_structures.rollback.sql";

const COMPANY_A = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN_A = "a0000000-0000-4000-8000-00000000000a";
const SUPER_A = "a0000000-0000-4000-8000-0000000000f1";
const INACTIVE_ADMIN_A = "a0000000-0000-4000-8000-0000000000d1";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000b";
const EMPLOYEE_A = "a0000000-0000-4000-8000-0000000000e1";
const POLICY_A = "b0000000-0000-4000-8000-00000000000a";
const POLICY_B = "b0000000-0000-4000-8000-00000000000b";
const LEGACY_A = "d0000000-0000-4000-8000-0000000000a1";
const DOC_A = "d0000000-0000-4000-8000-0000000000a2";
const DOC_B = "d0000000-0000-4000-8000-0000000000b2";

const TEXT_A = "1. Fire Safety\nKeep exits clear at all times.\n\n2. Evacuation\nLeave by the nearest safe exit. 🔥 naïve";
const TEXT_B = "Company B hazard reporting policy.\n\nReport every hazard to a supervisor.";
const LEGACY_TEXT = "Legacy text.\n\n-- 1 of 1 --\n\nExtracted before version 2.";
const PARSERS = { "pdf-parse": "2.4.5", "pdfjs-dist": "5.4.296" };

const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const HASH_A = sha(TEXT_A);
const HASH_B = sha(TEXT_B);

function g2aStructure(text, format = "pdf", hints = {}) {
  const result = buildDocumentStructure({ text, format, hints, extractionVersion: 2 });
  assert.equal(result.ok, true, "G2a must build the fixture structure");
  return result.structure;
}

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
const migration030 = () => readFileSync(new URL(MIGRATION_030, MIGRATIONS_DIR), "utf8");
const rollback030 = () => readFileSync(new URL(ROLLBACK_030, ROLLBACKS_DIR), "utf8");

/** Applies migrations 001..through (inclusive), running `beforeLast` just before the last one. */
async function createDatabase(through = "030", { seedData = true, beforeLast = async () => {} } = {}) {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  const names = MIGRATIONS.filter((file) => file.slice(0, 3) <= through);
  for (const [index, name] of names.entries()) {
    if (index === names.length - 1) await beforeLast(db);
    await db.exec(migrationSql(name));
  }
  if (seedData) await seed(db, { withMetadata: through >= "030" });
  return db;
}

/** A failed multi-statement exec has already rolled back (one implicit transaction). */
async function exec(db, sql) {
  await db.exec(sql);
}

async function runRollback(db) {
  try {
    await db.exec(rollback030());
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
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
const asUser = (db, userId, sql, params) => runAs(db, "authenticated", userId, sql, params);
const asAnon = (db, sql, params) => runAs(db, "anon", null, sql, params);

/** Bypasses triggers for test setup only (superuser), e.g. to plant a stale hash. */
async function withoutTriggers(db, sql, params = []) {
  await db.exec("SET session_replication_role = replica");
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("SET session_replication_role = origin");
  }
}

async function seed(db, { withMetadata }) {
  await db.exec(`
    INSERT INTO public.companies (id, name) VALUES ('${COMPANY_A}', 'A'), ('${COMPANY_B}', 'B');
    INSERT INTO auth.users (id) VALUES ('${ADMIN_A}'), ('${SUPER_A}'), ('${INACTIVE_ADMIN_A}'), ('${ADMIN_B}'), ('${EMPLOYEE_A}');
  `);
  await asService(db, `
    INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES
      ('${ADMIN_A}', '${COMPANY_A}', 'a@a.test', 'A', 'Admin', 'admin'),
      ('${SUPER_A}', '${COMPANY_A}', 's@a.test', 'S', 'Super', 'super_admin'),
      ('${INACTIVE_ADMIN_A}', '${COMPANY_A}', 'd@a.test', 'D', 'Inactive', 'admin'),
      ('${ADMIN_B}', '${COMPANY_B}', 'b@b.test', 'B', 'Admin', 'admin'),
      ('${EMPLOYEE_A}', '${COMPANY_A}', 'e@a.test', 'E', 'Employee', 'employee')`);
  // Deactivation normally goes through set_profile_active_state; its guard trigger is bypassed here.
  await withoutTriggers(db, `UPDATE public.profiles SET deactivated_at = now(), deactivation_reason = 'other' WHERE id = $1`, [INACTIVE_ADMIN_A]);
  await db.exec(`
    INSERT INTO public.policies (id, company_id, title, created_by) VALUES
      ('${POLICY_A}', '${COMPANY_A}', 'Fire Safety A', '${ADMIN_A}'),
      ('${POLICY_B}', '${COMPANY_B}', 'Fire Safety B', '${ADMIN_B}');
  `);
  await db.query(
    `INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, file_type, page_count, extracted_text, processing_status)
     VALUES ($1, $2, $3, 'legacy.pdf', $4, 'application/pdf', 7, $5, 'ready')`,
    [LEGACY_A, POLICY_A, COMPANY_A, `${COMPANY_A}/${POLICY_A}/legacy.pdf`, LEGACY_TEXT]);
  if (!withMetadata) return;
  for (const [id, policy, company, text] of [[DOC_A, POLICY_A, COMPANY_A, TEXT_A], [DOC_B, POLICY_B, COMPANY_B, TEXT_B]]) {
    await asService(db,
      `INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, file_type, page_count,
         extracted_text, processing_status, extraction_version, text_sha256, parser_versions)
       VALUES ($1, $2, $3, 'v2.pdf', $4, 'application/pdf', 2, $5, 'ready', 2, $6, $7)`,
      [id, policy, company, `${company}/${policy}/v2.pdf`, text, sha(text), JSON.stringify(PARSERS)]);
  }
}

/** A complete, valid "ready" row for a document, with optional overrides. */
function readyRow(documentId = DOC_A, companyId = COMPANY_A, text = TEXT_A, overrides = {}) {
  const structure = overrides.structure ?? g2aStructure(text);
  return {
    policy_document_id: documentId, company_id: companyId, text_sha256: sha(text), extraction_version: 2, structure_version: 1,
    structure_status: "ready", structure, structure_sha256: hashDocumentStructure(structure), failure_code: null,
    ...overrides,
  };
}
const failedRow = (overrides = {}) => ({
  policy_document_id: DOC_A, company_id: COMPANY_A, text_sha256: HASH_A, extraction_version: 2, structure_version: 1,
  structure_status: "failed", structure: null, structure_sha256: null, failure_code: "signal_limit_exceeded", ...overrides,
});

const COLUMNS = ["policy_document_id", "company_id", "text_sha256", "extraction_version", "structure_version",
  "structure_status", "structure", "structure_sha256", "failure_code"];
const INSERT_STRUCTURE = `INSERT INTO public.policy_document_structures (${COLUMNS.join(", ")})
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`;
const UPSERT_STRUCTURE = `${INSERT_STRUCTURE} ON CONFLICT (policy_document_id) DO UPDATE SET
  structure_status = excluded.structure_status, structure = excluded.structure, structure_sha256 = excluded.structure_sha256,
  failure_code = excluded.failure_code, created_at = now()`;
const params = (row) => COLUMNS.map((column) => (column === "structure" && row.structure !== null && typeof row.structure !== "string"
  ? JSON.stringify(row.structure) : row[column]));
const insertStructure = (db, row) => asService(db, INSERT_STRUCTURE, params(row));

/** Each test runs in a savepoint-free fresh state: rows are removed again by the superuser. */
async function clearStructures(db) {
  await db.exec(`DELETE FROM public.policy_document_structures`);
}

// ---------------------------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------------------------

describe("migration 030 schema", () => {
  let db;
  before(async () => { db = await createDatabase(); });
  after(async () => { await db?.close(); });

  it("adds three nullable metadata columns with no defaults and leaves page_count as it was", async () => {
    const result = await db.query(`
      SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'policy_documents'
        AND column_name IN ('extraction_version', 'text_sha256', 'parser_versions', 'page_count') ORDER BY column_name`);
    assert.deepEqual(result.rows, [
      { column_name: "extraction_version", data_type: "smallint", is_nullable: "YES", column_default: null },
      { column_name: "page_count", data_type: "integer", is_nullable: "YES", column_default: null },
      { column_name: "parser_versions", data_type: "jsonb", is_nullable: "YES", column_default: null },
      { column_name: "text_sha256", data_type: "text", is_nullable: "YES", column_default: null },
    ]);
  });

  it("creates policy_document_structures with the approved columns", async () => {
    const result = await db.query(`
      SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'policy_document_structures' ORDER BY ordinal_position`);
    assert.deepEqual(result.rows, [
      { column_name: "policy_document_id", data_type: "uuid", is_nullable: "NO", column_default: null },
      { column_name: "company_id", data_type: "uuid", is_nullable: "NO", column_default: null },
      { column_name: "text_sha256", data_type: "text", is_nullable: "NO", column_default: null },
      { column_name: "extraction_version", data_type: "smallint", is_nullable: "NO", column_default: null },
      { column_name: "structure_version", data_type: "smallint", is_nullable: "NO", column_default: null },
      { column_name: "structure_status", data_type: "text", is_nullable: "NO", column_default: null },
      { column_name: "structure", data_type: "jsonb", is_nullable: "YES", column_default: null },
      { column_name: "structure_sha256", data_type: "text", is_nullable: "YES", column_default: null },
      { column_name: "failure_code", data_type: "text", is_nullable: "YES", column_default: null },
      { column_name: "created_at", data_type: "timestamp with time zone", is_nullable: "NO", column_default: "now()" },
    ]);
    const pk = await db.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'public.policy_document_structures'::regclass AND contype = 'p'`);
    assert.deepEqual(pk.rows, [{ def: "PRIMARY KEY (policy_document_id)" }]);
  });

  it("keeps the legacy document valid with null metadata, and leaves its page_count", async () => {
    const row = (await db.query(`SELECT extraction_version, text_sha256, parser_versions, page_count, extracted_text FROM public.policy_documents WHERE id = $1`, [LEGACY_A])).rows[0];
    assert.deepEqual(row, { extraction_version: null, text_sha256: null, parser_versions: null, page_count: 7, extracted_text: LEGACY_TEXT });
    // The existing extraction "ready" payload (text and status only) still works on a legacy row.
    await asService(db, `UPDATE public.policy_documents SET extracted_text = $2, processing_status = 'ready' WHERE id = $1`, [LEGACY_A, `${LEGACY_TEXT} Updated.`]);
    await asService(db, `UPDATE public.policy_documents SET extracted_text = $2 WHERE id = $1`, [LEGACY_A, LEGACY_TEXT]);
  });

  it("requires the metadata all together with extracted_text, or not at all", async () => {
    const cases = [
      ["version only", { extraction_version: 2 }],
      ["hash only", { text_sha256: HASH_A, extracted_text: TEXT_A }],
      ["parser versions only", { parser_versions: JSON.stringify(PARSERS) }],
      ["version and hash without parser versions", { extraction_version: 2, text_sha256: HASH_A, extracted_text: TEXT_A }],
      ["all metadata without text", { extraction_version: 2, text_sha256: HASH_A, parser_versions: JSON.stringify(PARSERS) }],
    ];
    for (const [label, values] of cases) {
      const columns = Object.keys(values);
      await assert.rejects(
        asService(db, `INSERT INTO public.policy_documents (policy_id, company_id, file_name, storage_path, ${columns.join(", ")})
          VALUES ($1, $2, 'x.pdf', 'x', ${columns.map((_, i) => `$${i + 3}`).join(", ")})`, [POLICY_A, COMPANY_A, ...Object.values(values)]),
        /policy_documents_extraction_metadata_check|policy_document_text_sha256_mismatch/, label);
    }
  });

  it("refuses an extraction version other than 2, a malformed hash and non-object parser versions", async () => {
    const insert = (version, hash, parsers) => asService(db,
      `INSERT INTO public.policy_documents (policy_id, company_id, file_name, storage_path, extracted_text, extraction_version, text_sha256, parser_versions)
       VALUES ($1, $2, 'x.pdf', 'x', $3, $4, $5, $6)`, [POLICY_A, COMPANY_A, TEXT_A, version, hash, parsers]);
    await assert.rejects(insert(1, HASH_A, JSON.stringify(PARSERS)), /policy_documents_extraction_version_check/);
    await assert.rejects(insert(3, HASH_A, JSON.stringify(PARSERS)), /policy_documents_extraction_version_check/);
    // The BEFORE trigger runs before CHECK constraints, so a malformed hash is refused as a mismatch...
    await assert.rejects(insert(2, HASH_A.toUpperCase(), JSON.stringify(PARSERS)), /policy_document_text_sha256_mismatch|policy_documents_text_sha256_format_check/);
    await assert.rejects(insert(2, HASH_A.slice(1), JSON.stringify(PARSERS)), /policy_document_text_sha256_mismatch|policy_documents_text_sha256_format_check/);
    // ...and the format check refuses it on its own as well (triggers off, test setup only).
    for (const hash of [HASH_A.toUpperCase(), HASH_A.slice(1), `${HASH_A}0`]) {
      await assert.rejects(withoutTriggers(db,
        `INSERT INTO public.policy_documents (policy_id, company_id, file_name, storage_path, extracted_text, extraction_version, text_sha256, parser_versions)
         VALUES ($1, $2, 'x.pdf', 'x', $3, 2, $4, $5)`, [POLICY_A, COMPANY_A, TEXT_A, hash, JSON.stringify(PARSERS)]),
      /policy_documents_text_sha256_format_check/);
    }
    await assert.rejects(insert(2, HASH_A, JSON.stringify(["pdf-parse"])), /policy_documents_parser_versions_check/);
    await assert.rejects(insert(2, HASH_A, JSON.stringify("pdf-parse")), /policy_documents_parser_versions_check/);
  });

  it("accepts a null or positive page_count and refuses zero or negative", async () => {
    const insert = (pages) => asService(db,
      `INSERT INTO public.policy_documents (policy_id, company_id, file_name, storage_path, page_count) VALUES ($1, $2, 'p.pdf', 'p', $3) RETURNING id`,
      [POLICY_A, COMPANY_A, pages]);
    for (const pages of [null, 1, 500]) {
      const { rows } = await insert(pages);
      await db.query(`DELETE FROM public.policy_documents WHERE id = $1`, [rows[0].id]);
    }
    await assert.rejects(insert(0), /policy_documents_page_count_check/);
    await assert.rejects(insert(-1), /policy_documents_page_count_check/);
  });

  it("adds the composite unique key and foreign key with the approved actions", async () => {
    const unique = await db.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'public.policy_documents'::regclass AND conname = 'policy_documents_id_company_text_sha256_key'`);
    assert.deepEqual(unique.rows, [{ def: "UNIQUE (id, company_id, text_sha256)" }]);
    const fk = await db.query(`SELECT pg_get_constraintdef(oid) AS def, confupdtype, confdeltype FROM pg_constraint
      WHERE conrelid = 'public.policy_document_structures'::regclass AND contype = 'f'`);
    assert.deepEqual(fk.rows, [{
      def: "FOREIGN KEY (policy_document_id, company_id, text_sha256) REFERENCES policy_documents(id, company_id, text_sha256) ON DELETE CASCADE",
      confupdtype: "a", confdeltype: "c",
    }]);
  });

  it("creates no company_id index (reads go by primary key)", async () => {
    const result = await db.query(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'policy_document_structures'`);
    assert.deepEqual(result.rows.map((r) => r.indexdef), [
      "CREATE UNIQUE INDEX policy_document_structures_pkey ON public.policy_document_structures USING btree (policy_document_id)",
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// Foreign key: document, company and text binding
// ---------------------------------------------------------------------------------------------

describe("migration 030 structure binding", () => {
  let db;
  before(async () => { db = await createDatabase(); });
  after(async () => { await db?.close(); });

  it("accepts a structure bound to its document, company and current text hash", async () => {
    await clearStructures(db);
    await insertStructure(db, readyRow());
    await insertStructure(db, readyRow(DOC_B, COMPANY_B, TEXT_B));
    const { rows } = await db.query(`SELECT policy_document_id, company_id FROM public.policy_document_structures ORDER BY company_id`);
    assert.deepEqual(rows, [{ policy_document_id: DOC_A, company_id: COMPANY_A }, { policy_document_id: DOC_B, company_id: COMPANY_B }]);
  });

  it("refuses a wrong company, a stale or foreign hash, an unknown document and a legacy document", async () => {
    await clearStructures(db);
    const cases = [
      ["another company", readyRow(DOC_A, COMPANY_B, TEXT_A)],
      ["the other document's hash", { ...readyRow(), text_sha256: HASH_B, structure: { ...g2aStructure(TEXT_A), textSha256: HASH_B } }],
      ["a hash of different text", readyRow(DOC_A, COMPANY_A, `${TEXT_A} changed`)],
      ["an unknown document", readyRow(randomUUID(), COMPANY_A, TEXT_A)],
      ["a legacy document (no text hash)", readyRow(LEGACY_A, COMPANY_A, LEGACY_TEXT)],
    ];
    for (const [label, row] of cases) {
      if (label.startsWith("the other document's hash")) row.structure_sha256 = hashDocumentStructure(row.structure);
      await assert.rejects(insertStructure(db, row), /policy_document_structures_document_fkey/, label);
    }
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM public.policy_document_structures`)).rows[0].n, 0);
  });

  it("refuses to move a structure to another document or company", async () => {
    await clearStructures(db);
    await insertStructure(db, readyRow());
    await assert.rejects(asService(db, `UPDATE public.policy_document_structures SET company_id = $1`, [COMPANY_B]), /policy_document_structures_document_fkey/);
    await assert.rejects(asService(db, `UPDATE public.policy_document_structures SET policy_document_id = $1`, [DOC_B]), /policy_document_structures_document_fkey/);
  });

  it("refuses to change the text of a document that has a structure (ON UPDATE NO ACTION)", async () => {
    await clearStructures(db);
    await insertStructure(db, readyRow());
    const newText = `${TEXT_A}\n\nNew paragraph.`;
    await assert.rejects(
      asService(db, `UPDATE public.policy_documents SET extracted_text = $2, text_sha256 = $3 WHERE id = $1`, [DOC_A, newText, sha(newText)]),
      /policy_document_structures_document_fkey/);
    const doc = (await db.query(`SELECT extracted_text, text_sha256 FROM public.policy_documents WHERE id = $1`, [DOC_A])).rows[0];
    assert.deepEqual(doc, { extracted_text: TEXT_A, text_sha256: HASH_A });
  });

  it("deletes the structure with its document, and with its policy", async () => {
    await clearStructures(db);
    await insertStructure(db, readyRow());
    await insertStructure(db, readyRow(DOC_B, COMPANY_B, TEXT_B));
    await asService(db, `DELETE FROM public.policy_documents WHERE id = $1`, [DOC_A]);
    assert.deepEqual((await db.query(`SELECT policy_document_id FROM public.policy_document_structures`)).rows, [{ policy_document_id: DOC_B }]);
    await asService(db, `DELETE FROM public.policies WHERE id = $1`, [POLICY_B]);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM public.policy_document_structures`)).rows[0].n, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// Hash trigger
// ---------------------------------------------------------------------------------------------

describe("migration 030 text hash trigger", () => {
  let db;
  before(async () => { db = await createDatabase(); });
  after(async () => { await db?.close(); });

  const insertV2 = (text, hash) => asService(db,
    `INSERT INTO public.policy_documents (policy_id, company_id, file_name, storage_path, extracted_text, extraction_version, text_sha256, parser_versions)
     VALUES ($1, $2, 'h.pdf', 'h', $3, 2, $4, $5) RETURNING id`, [POLICY_A, COMPANY_A, text, hash, JSON.stringify(PARSERS)]);

  it("accepts the SHA-256 of the UTF-8 text on INSERT, for ASCII, Unicode, emoji and newlines", async () => {
    for (const text of ["ASCII policy text.", "Café naïve Größe 日本語", "Fire 🔥 exit 👨‍👩‍👧 🇿🇦", "a\nb\r\nc\n\n\td"]) {
      const { rows } = await insertV2(text, sha(text));
      assert.equal((await db.query(`SELECT text_sha256 FROM public.policy_documents WHERE id = $1`, [rows[0].id])).rows[0].text_sha256, sha(text));
    }
  });

  it("refuses an incorrect hash on INSERT", async () => {
    await assert.rejects(insertV2(TEXT_A, HASH_B), /policy_document_text_sha256_mismatch/);
    await assert.rejects(insertV2(TEXT_A, sha(`${TEXT_A} `)), /policy_document_text_sha256_mismatch/);
  });

  it("runs the initial extraction updates: queued, extracting, then text with metadata", async () => {
    const id = randomUUID();
    await asService(db, `INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, processing_status)
      VALUES ($1, $2, $3, 'new.pdf', 'new', 'queued')`, [id, POLICY_A, COMPANY_A]);
    await asService(db, `UPDATE public.policy_documents SET processing_status = 'extracting' WHERE id = $1 RETURNING id`, [id]);
    await assert.rejects(
      asService(db, `UPDATE public.policy_documents SET extracted_text = $2, processing_status = 'ready', extraction_version = 2,
        text_sha256 = $3, parser_versions = $4, page_count = 3 WHERE id = $1`, [id, TEXT_A, HASH_B, JSON.stringify(PARSERS)]),
      /policy_document_text_sha256_mismatch/);
    const { rows } = await asService(db, `UPDATE public.policy_documents SET extracted_text = $2, processing_status = 'ready', extraction_version = 2,
      text_sha256 = $3, parser_versions = $4, page_count = 3 WHERE id = $1 RETURNING id`, [id, TEXT_A, HASH_A, JSON.stringify(PARSERS)]);
    assert.equal(rows.length, 1);
    await asService(db, `UPDATE public.policy_documents SET processing_status = 'failed' WHERE id = $1`, [id]);
  });

  it("refuses changed text that keeps the old hash, and an old writer that sends only the text", async () => {
    const { rows } = await insertV2(TEXT_A, HASH_A);
    await assert.rejects(asService(db, `UPDATE public.policy_documents SET extracted_text = $2 WHERE id = $1`, [rows[0].id, `${TEXT_A}!`]),
      /policy_document_text_sha256_mismatch/);
    await assert.rejects(asService(db, `UPDATE public.policy_documents SET text_sha256 = $2 WHERE id = $1`, [rows[0].id, HASH_B]),
      /policy_document_text_sha256_mismatch/);
    await assert.rejects(asService(db, `UPDATE public.policy_documents SET extracted_text = NULL WHERE id = $1`, [rows[0].id]),
      /policy_documents_extraction_metadata_check|policy_document_text_sha256_mismatch/);
    // Clearing all metadata together with new text is a legacy (non-version-2) write and is allowed.
    await asService(db, `UPDATE public.policy_documents SET extracted_text = $2, extraction_version = NULL, text_sha256 = NULL,
      parser_versions = NULL WHERE id = $1`, [rows[0].id, "Legacy rewrite of this document."]);
  });

  it("does not hash on status-only updates or when text and hash are unchanged", async () => {
    const { rows } = await insertV2(TEXT_A, HASH_A);
    const id = rows[0].id;
    // A deliberately stale hash, planted with triggers off: any trigger run would now fail.
    await withoutTriggers(db, `UPDATE public.policy_documents SET text_sha256 = $2 WHERE id = $1`, [id, HASH_B]);
    await asService(db, `UPDATE public.policy_documents SET processing_status = 'extracting' WHERE id = $1`, [id]);
    await asService(db, `UPDATE public.policy_documents SET page_count = 4, file_name = 'renamed.pdf' WHERE id = $1`, [id]);
    await asService(db, `UPDATE public.policy_documents SET extracted_text = extracted_text, text_sha256 = text_sha256 WHERE id = $1`, [id]);
    await assert.rejects(asService(db, `UPDATE public.policy_documents SET extracted_text = $2 WHERE id = $1`, [id, `${TEXT_A}.`]),
      /policy_document_text_sha256_mismatch/);

    const triggers = await db.query(`SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger
      WHERE tgrelid = 'public.policy_documents'::regclass AND NOT tgisinternal ORDER BY tgname`);
    assert.deepEqual(triggers.rows.map((r) => r.tgname), ["verify_policy_document_text_sha256_insert", "verify_policy_document_text_sha256_update"]);
    assert.match(triggers.rows[0].def, /BEFORE INSERT .* WHEN \(\(new\.text_sha256 IS NOT NULL\)\)/);
    assert.match(triggers.rows[1].def, /BEFORE UPDATE .* WHEN \(\(\(new\.text_sha256 IS NOT NULL\) AND \(\(new\.extracted_text IS DISTINCT FROM old\.extracted_text\) OR \(new\.text_sha256 IS DISTINCT FROM old\.text_sha256\)\)\)\)/);
  });

  it("matches Node's hash for a 1,000,000-character text", async () => {
    const text = Array.from({ length: 20_000 }, (_, i) => `Line ${i}: hazard — naïve ✓ 🔥 ${"x".repeat(i % 40)}`).join("\n").slice(0, 1_000_000);
    const { rows } = await insertV2(text, sha(text));
    assert.equal(rows.length, 1);
  });
});

// ---------------------------------------------------------------------------------------------
// Structure constraints
// ---------------------------------------------------------------------------------------------

describe("migration 030 structure constraints", () => {
  let db;
  before(async () => { db = await createDatabase(); });
  after(async () => { await db?.close(); });

  it("accepts real G2a structures: PDF with page spans, and DOCX with block hints", async () => {
    await clearStructures(db);
    const pages = [{ page: 1, start: 0, end: TEXT_A.indexOf("\n\n2.") }, { page: 2, start: TEXT_A.indexOf("2."), end: TEXT_A.length }];
    await insertStructure(db, readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: g2aStructure(TEXT_A, "pdf", { pages }) }));
    const docx = g2aStructure(TEXT_B, "docx", { blocks: [{ kind: "heading", start: 0, end: 34, level: 1 }, { kind: "paragraph", start: 36, end: TEXT_B.length }] });
    await insertStructure(db, readyRow(DOC_B, COMPANY_B, TEXT_B, { structure: docx }));
    const stored = (await db.query(`SELECT structure, structure_sha256 FROM public.policy_document_structures WHERE policy_document_id = $1`, [DOC_B])).rows[0];
    // The JSONB round trip keeps the structure and its canonical hash.
    assert.deepEqual(stored.structure, docx);
    assert.equal(hashDocumentStructure(stored.structure), stored.structure_sha256);
  });

  it("accepts a failed row with a valid failure code, and is idempotent through an upsert", async () => {
    await clearStructures(db);
    await insertStructure(db, failedRow());
    await asService(db, UPSERT_STRUCTURE, params(readyRow()));
    await asService(db, UPSERT_STRUCTURE, params(readyRow()));
    const rows = (await db.query(`SELECT structure_status, failure_code FROM public.policy_document_structures`)).rows;
    assert.deepEqual(rows, [{ structure_status: "ready", failure_code: null }]);
  });

  const structureA = () => g2aStructure(TEXT_A);
  const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));
  const rejected = [
    ["ready without a structure", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: null }), /policy_document_structures_ready_check|policy_document_structures_structure_json_check/],
    ["ready without a structure hash", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure_sha256: null }), /policy_document_structures_ready_check/],
    ["ready with a malformed structure hash", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure_sha256: "ABC" }), /policy_document_structures_structure_sha256_format_check/],
    ["ready with a failure code", readyRow(DOC_A, COMPANY_A, TEXT_A, { failure_code: "invalid_structure" }), /policy_document_structures_ready_check/],
    // The JSON agrees with the column here, so only the version check itself can refuse the row.
    ["extraction version 3", readyRow(DOC_A, COMPANY_A, TEXT_A, { extraction_version: 3, structure: { ...structureA(), extractionVersion: 3 } }), /policy_document_structures_extraction_version_check/],
    ["structure version 2", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure_version: 2, structure: { ...structureA(), structureVersion: 2 } }), /policy_document_structures_structure_version_check/],
    ["an unknown status", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure_status: "pending" }), /policy_document_structures_status_check/],
    ["JSON textSha256 of other text", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: { ...structureA(), textSha256: HASH_B } }), /structure_json_check/],
    ["JSON structureVersion 2", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: { ...structureA(), structureVersion: 2 } }), /structure_json_check/],
    ["JSON extractionVersion null", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: { ...structureA(), extractionVersion: null } }), /structure_json_check/],
    ["JSON extractionVersion as a string", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: { ...structureA(), extractionVersion: "2" } }), /structure_json_check/],
    ["JSON format html", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: { ...structureA(), format: "html" } }), /structure_json_check/],
    ["JSON without elements", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: without(structureA(), "elements") }), /structure_json_check/],
    ["JSON without textLength", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: without(structureA(), "textLength") }), /structure_json_check/],
    ["JSON sections as an object", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: { ...structureA(), sections: {} } }), /structure_json_check/],
    ["JSON signals missing", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: without(structureA(), "signals") }), /structure_json_check/],
    ["non-empty hintIssues", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: { ...structureA(), hintIssues: [{ hint: "pages", code: "invalid_page_hints", message: "x" }] } }), /structure_json_check/],
    ["hintIssues missing", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: without(structureA(), "hintIssues") }), /structure_json_check/],
    ["a JSON array instead of an object", readyRow(DOC_A, COMPANY_A, TEXT_A, { structure: "[]" }), /structure_json_check/],
    ["failed without a failure code", failedRow({ failure_code: null }), /policy_document_structures_failed_check/],
    ["failed with an invalid failure code", failedRow({ failure_code: "Bad-Code" }), /policy_document_structures_failure_code_format_check/],
    ["failed with an empty failure code", failedRow({ failure_code: "" }), /policy_document_structures_failure_code_format_check/],
    ["failed with a 65-character failure code", failedRow({ failure_code: "a".repeat(65) }), /policy_document_structures_failure_code_format_check/],
    ["failed carrying a structure", failedRow({ structure: structureA() }), /policy_document_structures_failed_check/],
    ["failed carrying a structure hash", failedRow({ structure_sha256: "a".repeat(64) }), /policy_document_structures_failed_check/],
  ];
  for (const [label, row, pattern] of rejected) {
    it(`refuses ${label}`, async () => {
      await clearStructures(db);
      await assert.rejects(insertStructure(db, row), pattern);
    });
  }

  it("accepts a 64-character failure code made of lowercase letters and underscores", async () => {
    await clearStructures(db);
    await insertStructure(db, failedRow({ failure_code: `${"a".repeat(63)}_` }));
  });
});

// ---------------------------------------------------------------------------------------------
// RLS and privileges
// ---------------------------------------------------------------------------------------------

describe("migration 030 RLS and privileges", () => {
  let db;
  before(async () => {
    db = await createDatabase();
    await insertStructure(db, readyRow());
    await insertStructure(db, readyRow(DOC_B, COMPANY_B, TEXT_B));
  });
  after(async () => { await db?.close(); });

  it("enables RLS with exactly the admin read policy and the restrictive active-user policy", async () => {
    const rls = await db.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.policy_document_structures'::regclass`);
    assert.deepEqual(rls.rows, [{ relrowsecurity: true, relforcerowsecurity: false }]);
    const policies = await db.query(`SELECT policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'policy_document_structures' ORDER BY policyname`);
    assert.deepEqual(policies.rows, [
      { policyname: "Active users only", permissive: "RESTRICTIVE", roles: "{authenticated}", cmd: "ALL",
        qual: "( SELECT is_active_user() AS is_active_user)", with_check: "( SELECT is_active_user() AS is_active_user)" },
      { policyname: "Admins can read company document structures", permissive: "PERMISSIVE", roles: "{authenticated}", cmd: "SELECT",
        qual: "is_company_admin(company_id)", with_check: null },
    ]);
  });

  it("grants exactly authenticated SELECT and service_role SELECT, INSERT, UPDATE, DELETE (aclexplode)", async () => {
    const { rows } = await db.query(`
      SELECT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS grantee, a.privilege_type, a.is_grantable
      FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = 'public.policy_document_structures'::regclass AND a.grantee <> c.relowner ORDER BY 1, 2`);
    assert.deepEqual(rows, [
      { grantee: "authenticated", privilege_type: "SELECT", is_grantable: false },
      { grantee: "service_role", privilege_type: "DELETE", is_grantable: false },
      { grantee: "service_role", privilege_type: "INSERT", is_grantable: false },
      { grantee: "service_role", privilege_type: "SELECT", is_grantable: false },
      { grantee: "service_role", privilege_type: "UPDATE", is_grantable: false },
    ]);
  });

  it("matches has_table_privilege for every role and privilege, MAINTAIN included on PostgreSQL 17+", async () => {
    const version = Number((await db.query(`SELECT current_setting('server_version_num') AS v`)).rows[0].v);
    const privileges = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", ...(version >= 170000 ? ["MAINTAIN"] : [])];
    const expected = { anon: [], authenticated: ["SELECT"], service_role: ["SELECT", "INSERT", "UPDATE", "DELETE"] };
    for (const [role, allowed] of Object.entries(expected)) {
      for (const privilege of privileges) {
        const { rows } = await db.query(`SELECT has_table_privilege($1, 'public.policy_document_structures', $2) AS ok`, [role, privilege]);
        assert.equal(rows[0].ok, allowed.includes(privilege), `${role} ${privilege}`);
      }
    }
    // PGlite is PostgreSQL 16; MAINTAIN is asserted only where the server has it.
    if (version < 170000) assert.ok(!privileges.includes("MAINTAIN"));
  });

  it("revokes EXECUTE on the trigger function from PUBLIC and every API role", async () => {
    const acl = await db.query(`SELECT a.grantee::regrole::text AS grantee, a.privilege_type FROM pg_proc p, aclexplode(p.proacl) a
      WHERE p.oid = 'public.verify_policy_document_text_sha256()'::regprocedure`);
    assert.deepEqual(acl.rows, [{ grantee: "postgres", privilege_type: "EXECUTE" }]);
    for (const role of ["public", "anon", "authenticated", "service_role"]) {
      const { rows } = await db.query(`SELECT has_function_privilege($1, 'public.verify_policy_document_text_sha256()', 'EXECUTE') AS ok`, [role]);
      assert.equal(rows[0].ok, false, role);
    }
    const security = await db.query(`SELECT prosecdef, proconfig FROM pg_proc WHERE oid = 'public.verify_policy_document_text_sha256()'::regprocedure`);
    assert.deepEqual(security.rows, [{ prosecdef: false, proconfig: ['search_path=""'] }]);
  });

  it("lets active company admins and super admins read only their own company's structures", async () => {
    const read = (user) => asUser(db, user, `SELECT policy_document_id FROM public.policy_document_structures ORDER BY 1`);
    assert.deepEqual((await read(ADMIN_A)).rows, [{ policy_document_id: DOC_A }]);
    assert.deepEqual((await read(SUPER_A)).rows, [{ policy_document_id: DOC_A }]);
    assert.deepEqual((await read(ADMIN_B)).rows, [{ policy_document_id: DOC_B }]);
  });

  it("shows nothing to employees and deactivated admins, and refuses anon", async () => {
    const read = (user) => asUser(db, user, `SELECT policy_document_id FROM public.policy_document_structures`);
    assert.deepEqual((await read(EMPLOYEE_A)).rows, []);
    assert.deepEqual((await read(INACTIVE_ADMIN_A)).rows, []);
    assert.deepEqual((await read(randomUUID())).rows, []);
    await assert.rejects(asAnon(db, `SELECT policy_document_id FROM public.policy_document_structures`), /permission denied/);
  });

  it("refuses every client write, for admins, employees and anon", async () => {
    const writes = [
      ["INSERT", `INSERT INTO public.policy_document_structures (${COLUMNS.join(", ")}) VALUES ($1, $2, $3, 2, 1, 'failed', NULL, NULL, 'x')`, [LEGACY_A, COMPANY_A, HASH_A]],
      ["UPDATE", `UPDATE public.policy_document_structures SET failure_code = 'x'`, []],
      ["DELETE", `DELETE FROM public.policy_document_structures`, []],
      ["TRUNCATE", `TRUNCATE public.policy_document_structures`, []],
    ];
    for (const [label, sql, values] of writes) {
      for (const user of [ADMIN_A, SUPER_A, EMPLOYEE_A]) {
        await assert.rejects(asUser(db, user, sql, values), /permission denied/, `${label} as ${user}`);
      }
      await assert.rejects(asAnon(db, sql, values), /permission denied/, `${label} as anon`);
    }
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM public.policy_document_structures`)).rows[0].n, 2);
  });

  it("leaves policy_documents' policies and client privileges as migration 029 left them", async () => {
    const reference = await createDatabase("029", { seedData: false });
    try {
      const state = async (target) => ({
        policies: (await target.query(`SELECT policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies
          WHERE schemaname = 'public' AND tablename = 'policy_documents' ORDER BY policyname`)).rows,
        acl: (await target.query(`SELECT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS grantee, a.privilege_type
          FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = 'public.policy_documents'::regclass ORDER BY 1, 2`)).rows,
      });
      assert.deepEqual(await state(db), await state(reference));
    } finally {
      await reference.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Migration guards
// ---------------------------------------------------------------------------------------------

describe("migration 030 guards", () => {
  /** Builds a database through 029 with `prepare` applied, then expects 030 to refuse and change nothing. */
  async function expectRefusal(prepare, pattern) {
    const db = await createDatabase("029", { seedData: false });
    try {
      await prepare(db);
      await assert.rejects(exec(db, migration030()), pattern);
      const leftovers = await db.query(`
        SELECT (SELECT count(*)::int FROM pg_attribute WHERE attrelid = 'public.policy_documents'::regclass AND NOT attisdropped
                  AND attname IN ('extraction_version', 'parser_versions')) AS columns,
               (SELECT count(*)::int FROM pg_trigger WHERE tgrelid = 'public.policy_documents'::regclass AND tgname LIKE 'verify_policy_document_text_sha256%') AS triggers,
               (SELECT count(*)::int FROM pg_constraint WHERE conrelid = 'public.policy_documents'::regclass AND conname = 'policy_documents_page_count_check') AS checks`);
      assert.deepEqual(leftovers.rows, [{ columns: 0, triggers: 0, checks: 0 }]);
    } finally {
      await db.close();
    }
  }

  it("applies cleanly to a migration 029 database", async () => {
    const db = await createDatabase("030", { seedData: false });
    await db.close();
  });

  it("refuses an existing page_count below 1, and changes nothing", async () => {
    await expectRefusal(async (db) => {
      await db.exec(`INSERT INTO public.companies (id, name) VALUES ('${COMPANY_A}', 'A');
        INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY_A}', '${COMPANY_A}', 'P');
        INSERT INTO public.policy_documents (policy_id, company_id, file_name, storage_path, page_count) VALUES ('${POLICY_A}', '${COMPANY_A}', 'z.pdf', 'z', 0);`);
    }, /migration_030_refused: policy_documents has page_count values below 1/);
  });

  it("refuses when the structures table already exists", async () => {
    await expectRefusal((db) => db.exec(`CREATE TABLE public.policy_document_structures (id int)`), /migration_030_refused: public.policy_document_structures already exists/);
  });

  it("refuses when a metadata column already exists", async () => {
    await expectRefusal((db) => db.exec(`ALTER TABLE public.policy_documents ADD COLUMN text_sha256 text`), /already has extraction metadata columns/);
  });

  it("refuses when the trigger function already exists", async () => {
    await expectRefusal((db) => db.exec(`CREATE FUNCTION public.verify_policy_document_text_sha256() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN new; END $$`),
      /verify_policy_document_text_sha256\(\) already exists/);
  });

  it("refuses when a 030 constraint name is already taken", async () => {
    await expectRefusal((db) => db.exec(`ALTER TABLE public.policy_documents ADD CONSTRAINT policy_documents_extraction_metadata_check CHECK (true)`),
      /a policy_documents constraint added by migration 030 already exists/);
  });

  it("refuses when a helper function is missing", async () => {
    await expectRefusal((db) => db.exec(`ALTER FUNCTION public.is_company_admin(uuid) RENAME TO is_company_admin_renamed`),
      /is_company_admin\(uuid\) or public.is_active_user\(\) is missing/);
  });

  it("refuses when the restrictive active-user policy on policy_documents is missing", async () => {
    await expectRefusal((db) => db.exec(`DROP POLICY "Active users only" ON public.policy_documents`), /read policies are not in the expected state/);
  });

  it("refuses when a client write policy exists on policy_documents", async () => {
    await expectRefusal((db) => db.exec(`CREATE POLICY "Forged write" ON public.policy_documents FOR INSERT TO authenticated WITH CHECK (true)`),
      /has a client write policy/);
  });

  it("refuses when a client role holds a write privilege on policy_documents", async () => {
    for (const grant of ["GRANT INSERT ON public.policy_documents TO authenticated", "GRANT TRUNCATE ON public.policy_documents TO anon",
      "GRANT UPDATE ON public.policy_documents TO PUBLIC"]) {
      await expectRefusal((db) => db.exec(grant), /a client role holds a write privilege on policy_documents/);
    }
  });

  it("refuses to run twice", async () => {
    const db = await createDatabase("030", { seedData: false });
    try {
      await assert.rejects(exec(db, migration030()), /migration_030_refused: policy_documents already has extraction metadata columns/);
    } finally {
      await db.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------------------------

/** Every catalog fact about public and storage that 030 or its rollback could touch. */
async function catalog(db) {
  const q = async (sql) => (await db.query(sql)).rows;
  return {
    tables: await q(`SELECT n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v') AND n.nspname IN ('public', 'storage') ORDER BY 1, 2`),
    columns: await q(`SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema IN ('public', 'storage') ORDER BY 1, 2, column_name`),
    constraints: await q(`SELECT conrelid::regclass::text AS rel, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE connamespace IN ('public'::regnamespace, 'storage'::regnamespace) ORDER BY 1, 2`),
    indexes: await q(`SELECT schemaname, tablename, indexname, indexdef FROM pg_indexes WHERE schemaname IN ('public', 'storage') ORDER BY 1, 2, 3`),
    triggers: await q(`SELECT tgrelid::regclass::text AS rel, tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2`),
    functions: await q(`SELECT p.oid::regprocedure::text AS fn, p.proacl::text AS acl FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`),
    policies: await q(`SELECT schemaname, tablename, policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies ORDER BY 1, 2, 3`),
    acl: await q(`SELECT n.nspname, c.relname, c.relacl::text AS acl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'storage') AND c.relkind IN ('r', 'p', 'v', 'S') ORDER BY 1, 2`),
  };
}

const LEGACY_COLUMNS = `id, policy_id, company_id, file_name, storage_path, file_type, file_size, page_count, extracted_text, processing_status, created_at`;
const documentRows = async (db) => (await db.query(`SELECT ${LEGACY_COLUMNS} FROM public.policy_documents ORDER BY id`)).rows;

describe("migration 030 rollback", () => {
  it("restores the migration 029 catalog exactly and keeps every document row, page_count and related record", async () => {
    const reference = await createDatabase("029", { seedData: false });
    const db = await createDatabase("030");
    try {
      await insertStructure(db, readyRow());
      await insertStructure(db, failedRow({ policy_document_id: DOC_B, company_id: COMPANY_B, text_sha256: HASH_B }));
      // Related records that must survive: a held AI job on the version 2 document and a storage object.
      await asService(db, `INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by) VALUES ($1, $2, $3, $4)`,
        [COMPANY_A, POLICY_A, DOC_A, ADMIN_A]);
      await db.exec(`INSERT INTO storage.buckets (id, name) VALUES ('policy-documents', 'policy-documents') ON CONFLICT DO NOTHING;
        INSERT INTO storage.objects (bucket_id, name) VALUES ('policy-documents', '${COMPANY_A}/${POLICY_A}/v2.pdf');`);

      const documentsBefore = await documentRows(db);
      const jobsBefore = (await db.query(`SELECT to_jsonb(j) AS r FROM public.ai_generation_jobs j ORDER BY id`)).rows;
      const objectsBefore = (await db.query(`SELECT to_jsonb(o) AS r FROM storage.objects o ORDER BY id`)).rows;
      assert.deepEqual(documentsBefore.map((d) => d.page_count), documentsBefore.map((d) => (d.id === LEGACY_A ? 7 : 2)));

      await runRollback(db);

      assert.deepEqual(await documentRows(db), documentsBefore);
      assert.deepEqual((await db.query(`SELECT to_jsonb(j) AS r FROM public.ai_generation_jobs j ORDER BY id`)).rows, jobsBefore);
      assert.deepEqual((await db.query(`SELECT to_jsonb(o) AS r FROM storage.objects o ORDER BY id`)).rows, objectsBefore);
      assert.deepEqual(await catalog(db), await catalog(reference));
    } finally {
      await reference.close();
      await db.close();
    }
  });

  it("refuses when migration 030 is not applied, and when run twice", async () => {
    const db029 = await createDatabase("029", { seedData: false });
    try {
      await assert.rejects(runRollback(db029), /rollback_030_refused: migration 030 is not \(fully\) applied/);
    } finally {
      await db029.close();
    }
    const db = await createDatabase("030", { seedData: false });
    try {
      await runRollback(db);
      await assert.rejects(runRollback(db), /rollback_030_refused: migration 030 is not \(fully\) applied/);
    } finally {
      await db.close();
    }
  });

  it("refuses, changing nothing, when another table references the composite key", async () => {
    const db = await createDatabase("030", { seedData: false });
    try {
      await db.exec(`CREATE TABLE public.unexpected_ref (d uuid, c uuid, h text,
        FOREIGN KEY (d, c, h) REFERENCES public.policy_documents (id, company_id, text_sha256))`);
      const catalogBefore = await catalog(db);
      await assert.rejects(runRollback(db), /rollback_030_refused: another table references/);
      assert.deepEqual(await catalog(db), catalogBefore);
    } finally {
      await db.close();
    }
  });

  it("can apply 030 again after a rollback; documents come back with null metadata until written again", async () => {
    const db = await createDatabase("030");
    try {
      await runRollback(db);
      await exec(db, migration030());
      const metadata = await db.query(`SELECT count(*)::int AS n FROM public.policy_documents WHERE extraction_version IS NOT NULL OR text_sha256 IS NOT NULL`);
      assert.equal(metadata.rows[0].n, 0);
      // The rollback removed the version 2 metadata, so no structure can be bound until it is written again.
      await assert.rejects(insertStructure(db, failedRow()), /policy_document_structures_document_fkey/);
      await asService(db, `UPDATE public.policy_documents SET extraction_version = 2, text_sha256 = $2, parser_versions = $3 WHERE id = $1`,
        [DOC_A, HASH_A, JSON.stringify(PARSERS)]);
      await insertStructure(db, failedRow());
    } finally {
      await db.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// PostgreSQL 17 privilege handling (static: PGlite cannot run it)
// ---------------------------------------------------------------------------------------------

describe("migration 030 PostgreSQL 17 privilege handling (static)", () => {
  const sql = migration030().toLowerCase();
  const rollback = rollback030().toLowerCase();
  const code = (text) => text.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

  it("revokes ALL (which includes MAINTAIN on PostgreSQL 17) from PUBLIC, anon, authenticated and service_role", () => {
    assert.match(code(sql), /revoke all on table public\.policy_document_structures from public, anon, authenticated, service_role;/);
    assert.match(code(sql), /revoke all on function public\.verify_policy_document_text_sha256\(\) from public, anon, authenticated, service_role;/);
  });

  it("grants only the intended privileges, and never MAINTAIN, TRUNCATE, REFERENCES or TRIGGER", () => {
    const grants = code(sql).split("\n").filter((line) => /^\s*grant /.test(line));
    assert.deepEqual(grants.map((line) => line.trim()), [
      "grant select on table public.policy_document_structures to authenticated;",
      "grant select, insert, update, delete on table public.policy_document_structures to service_role;",
    ]);
    assert.doesNotMatch(code(sql), /^\s*grant\b[^;]*\b(maintain|truncate|references|trigger|all)\b/m);
  });

  it("checks privileges with aclexplode, never information_schema.role_table_grants, and has no version branch", () => {
    assert.match(code(sql), /aclexplode/);
    assert.doesNotMatch(code(sql), /role_table_grants/);
    assert.doesNotMatch(code(rollback), /role_table_grants/);
    assert.doesNotMatch(code(sql), /server_version_num/);
    // The post-check's expected privilege list would include service_role:MAINTAIN on PostgreSQL 17
    // if the revoke had not removed it, so the migration itself fails closed there.
    assert.match(code(sql), /'authenticated:select,service_role:delete,service_role:insert,service_role:select,service_role:update'/);
  });

  it("keeps the migration free of explicit transaction control (the CLI runs each migration in one transaction)", () => {
    assert.doesNotMatch(code(sql), /^\s*(begin|commit|rollback)\s*;/m);
    assert.match(code(rollback), /^begin;/m);
    assert.match(code(rollback), /^commit;/m);
  });
});
