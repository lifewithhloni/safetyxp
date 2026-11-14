// Tests for migration 026 (policy-document table and Storage write lockdown) and its rollback.
// Applies the real migration files 001-026 and the real 026/025/024 rollbacks to an in-process
// Postgres (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never
// connects to a Supabase project or any other database, and writes nothing to disk.
// Run: npm run test:migrations
//
// What PGlite can establish: the policy_documents grants and policies and the storage.objects
// policies in the catalog, and what they allow for each role on the SQL that PostgREST and the
// Storage API run (upload = INSERT, upsert = INSERT ... ON CONFLICT DO UPDATE, update = UPDATE,
// remove = DELETE, download and signed URLs = SELECT).
// What it cannot: the real Storage API's exact policy requirements per HTTP call, the real
// storage.objects schema (stubbed with the (bucket_id, name) uniqueness and a version column standing
// in for the file content), bucket settings such as public/private and size limits, Supabase's real
// default grants, and MAINTAIN (PGlite is PostgreSQL 16; MAINTAIN exists from 17).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const rollbackNamed = (prefix) => readdirSync(ROLLBACKS_DIR).find((name) => name.startsWith(`${prefix}_`));

const REMOVED_TABLE_POLICY = "Admins can manage policy documents";
const REMOVED_STORAGE_POLICY = "Policy documents: admins can write own-company documents";
const CLIENT_WRITE_PRIVILEGES = ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
const PERMISSION_DENIED = /permission denied/;
const RLS_VIOLATION = /row-level security/;

const COMPANY_A = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN_A = "a0000000-0000-4000-8000-00000000000a";
const ADMIN_A2 = "a0000000-0000-4000-8000-0000000000a2";
const SUPER_A = "a0000000-0000-4000-8000-0000000000f1";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000b";
const EMPLOYEE_A = "a0000000-0000-4000-8000-0000000000e1";
const EMPLOYEE_B = "a0000000-0000-4000-8000-0000000000e3";
const POLICY_A = "b0000000-0000-4000-8000-00000000000a";
const POLICY_B = "b0000000-0000-4000-8000-00000000000b";
const DOCUMENT_A = "d0000000-0000-4000-8000-00000000000a";
const DOCUMENT_B = "d0000000-0000-4000-8000-00000000000b";

// The upload route stores documents at {companyId}/{policyId}/{sanitized file name}.
const PATH_A = `${COMPANY_A}/${POLICY_A}/handbook.pdf`;
const PATH_B = `${COMPANY_B}/${POLICY_B}/confidential.pdf`;
const UNRECORDED_PATH_A = `${COMPANY_A}/${POLICY_A}/unrecorded.pdf`;
const COMPANY_ASSET_PATH_A = `company/${COMPANY_A}/logo.png`;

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
  -- version stands in for the stored file content; (bucket_id, name) is unique as in Supabase.
  CREATE TABLE storage.objects (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid, version text,
    UNIQUE (bucket_id, name)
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

/** Applies migrations 001..through (inclusive) and seeds the same rows and objects every time. */
async function createDatabase(through = "026", { seedData = true } = {}) {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) {
    await db.exec(migrationSql(name));
  }
  if (seedData) {
    await seed(db);
  }
  return db;
}

async function applyMigration(db, prefix) {
  await db.exec(migrationSql(MIGRATIONS.find((name) => name.startsWith(`${prefix}_`))));
}

async function runRollback(db, prefix) {
  try {
    await db.exec(readFileSync(new URL(rollbackNamed(prefix), ROLLBACKS_DIR), "utf8"));
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
}

/** Runs a query as an API role, the way PostgREST and the Storage API do, then restores the superuser session. */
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

async function seed(db) {
  await db.exec(`
    INSERT INTO public.companies (id, name) VALUES ('${COMPANY_A}', 'A'), ('${COMPANY_B}', 'B');
    INSERT INTO auth.users (id) VALUES ('${ADMIN_A}'), ('${ADMIN_A2}'), ('${SUPER_A}'), ('${ADMIN_B}'),
      ('${EMPLOYEE_A}'), ('${EMPLOYEE_B}');
  `);
  // Profile inserts go through the service role, which the 023 identity rules expect.
  await asService(db, `
    INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES
      ('${ADMIN_A}', '${COMPANY_A}', 'a@a.test', 'A', 'Admin', 'admin'),
      ('${ADMIN_A2}', '${COMPANY_A}', 'a2@a.test', 'A2', 'Admin', 'admin'),
      ('${SUPER_A}', '${COMPANY_A}', 's@a.test', 'S', 'Super', 'super_admin'),
      ('${ADMIN_B}', '${COMPANY_B}', 'b@b.test', 'B', 'Admin', 'admin'),
      ('${EMPLOYEE_A}', '${COMPANY_A}', 'e@a.test', 'E', 'Employee', 'employee'),
      ('${EMPLOYEE_B}', '${COMPANY_B}', 'e3@b.test', 'E3', 'Employee', 'employee')`);
  await db.exec(`
    INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY_A}', '${COMPANY_A}', 'A'), ('${POLICY_B}', '${COMPANY_B}', 'B');
    INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, file_type, extracted_text, processing_status) VALUES
      ('${DOCUMENT_A}', '${POLICY_A}', '${COMPANY_A}', 'handbook.pdf', '${PATH_A}', 'application/pdf', 'genuine text A', 'ready'),
      ('${DOCUMENT_B}', '${POLICY_B}', '${COMPANY_B}', 'confidential.pdf', '${PATH_B}', 'application/pdf', 'confidential text B', 'ready');
    INSERT INTO storage.objects (bucket_id, name, version) VALUES
      ('policy-documents', '${PATH_A}', 'genuine'),
      ('policy-documents', '${PATH_B}', 'genuine'),
      ('company-assets', '${COMPANY_ASSET_PATH_A}', 'genuine');
  `);
}

/** Grants and policies that 026 changes or must leave alone. */
async function catalogState(db) {
  const grants = await db.query(`
    SELECT grantee, privilege_type FROM information_schema.role_table_grants
    WHERE table_schema = 'public' AND table_name = 'policy_documents' AND grantee IN ('anon', 'authenticated', 'service_role')
    ORDER BY 1, 2`);
  const columnGrants = await db.query(`
    SELECT column_name, grantee, privilege_type FROM information_schema.column_privileges
    WHERE table_schema = 'public' AND table_name = 'policy_documents' AND grantee IN ('anon', 'authenticated', 'service_role')
    ORDER BY 1, 2, 3`);
  const tablePolicies = await db.query(`
    SELECT policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'policy_documents' ORDER BY policyname`);
  return { grants: grants.rows, columnGrants: columnGrants.rows, tablePolicies: tablePolicies.rows, storagePolicies: await storagePolicies(db) };
}

async function storagePolicies(db) {
  const result = await db.query(`
    SELECT policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' ORDER BY policyname`);
  return result.rows;
}

const snapshot = async (db) => ({
  rows: (await db.query(`SELECT to_jsonb(d) AS r FROM public.policy_documents d ORDER BY id`)).rows,
  objects: (await db.query(`SELECT bucket_id, name, version FROM storage.objects ORDER BY bucket_id, name`)).rows,
});

// Storage API equivalents on the policy-documents bucket.
const upload = (path) => `INSERT INTO storage.objects (bucket_id, name, version) VALUES ('policy-documents', '${path}', 'forged') RETURNING name`;
const upsert = (path) => `INSERT INTO storage.objects (bucket_id, name, version) VALUES ('policy-documents', '${path}', 'forged')
  ON CONFLICT (bucket_id, name) DO UPDATE SET version = 'forged' RETURNING name`;
const update = (path) => `UPDATE storage.objects SET version = 'forged' WHERE bucket_id = 'policy-documents' AND name = '${path}' RETURNING name`;
const remove = (path) => `DELETE FROM storage.objects WHERE bucket_id = 'policy-documents' AND name = '${path}' RETURNING name`;
const read = (path) => `SELECT name FROM storage.objects WHERE bucket_id = 'policy-documents' AND name = '${path}'`;

const forgeRow = (path) => `INSERT INTO public.policy_documents (policy_id, company_id, file_name, storage_path)
  VALUES ('${POLICY_A}', '${COMPANY_A}', 'forged.pdf', '${path}') RETURNING id`;

/** Direct row writes on company A's document that no client may make. */
const ROW_WRITES = [
  ["INSERT a row pointing at company B's file", forgeRow(PATH_B)],
  ["INSERT an own-company row", forgeRow(UNRECORDED_PATH_A)],
  ["UPDATE storage_path to company B's file", `UPDATE public.policy_documents SET storage_path = '${PATH_B}' WHERE id = '${DOCUMENT_A}' RETURNING id`],
  ["UPDATE storage_path within the company", `UPDATE public.policy_documents SET storage_path = '${UNRECORDED_PATH_A}' WHERE id = '${DOCUMENT_A}' RETURNING id`],
  ["UPDATE extracted_text", `UPDATE public.policy_documents SET extracted_text = 'injected' WHERE id = '${DOCUMENT_A}' RETURNING id`],
  ["UPDATE processing_status", `UPDATE public.policy_documents SET processing_status = 'queued' WHERE id = '${DOCUMENT_A}' RETURNING id`],
  ["DELETE a row", `DELETE FROM public.policy_documents WHERE id = '${DOCUMENT_A}' RETURNING id`],
];

/** Asserts a Storage write is refused: inserts fail the policy check; UPDATE and DELETE find no rows. */
async function assertStorageRefused(run, sql, label) {
  let result;
  try {
    result = await run(sql);
  } catch (error) {
    assert.match(String(error.message), RLS_VIOLATION, label);
    return;
  }
  assert.equal(result.rows.length, 0, label);
}

const VIEWERS = [
  ["anon", null],
  ["employee A", EMPLOYEE_A],
  ["admin A", ADMIN_A],
  ["super admin A", SUPER_A],
  ["admin B", ADMIN_B],
  ["employee B", EMPLOYEE_B],
];

async function visibility(db) {
  const result = {};
  for (const [label, userId] of VIEWERS) {
    const role = userId ? "authenticated" : "anon";
    result[`${label} -> rows`] = (await runAs(db, role, userId, `SELECT id FROM public.policy_documents ORDER BY 1`)).rows.map((row) => row.id);
    result[`${label} -> objects`] = (await runAs(db, role, userId, `SELECT bucket_id || ':' || name AS k FROM storage.objects ORDER BY 1`)).rows.map((row) => row.k);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Migration 026 applied
// ---------------------------------------------------------------------------

describe("migration 026 applied after 001-025", () => {
  let db;

  before(async () => {
    db = await createDatabase("026");
  });

  after(async () => {
    await db?.close();
  });

  it("applies the 001-026 chain in order with no duplicate prefix", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.ok(MIGRATIONS.includes("026_policy_document_storage_write_lockdown.sql"));
    assert.deepEqual(prefixes.slice(23, 26), ["024", "025", "026"]);
  });

  it("leaves anon and authenticated only SELECT on policy_documents, with no column write grants", async () => {
    for (const role of ["anon", "authenticated"]) {
      const privileges = (await db.query(`
        SELECT privilege_type FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND table_name = 'policy_documents' AND grantee = $1 ORDER BY 1`, [role])).rows.map((row) => row.privilege_type);
      assert.deepEqual(privileges, ["SELECT"], role);
      for (const privilege of ["INSERT", "UPDATE", "REFERENCES"]) {
        const any = await db.query(`SELECT has_any_column_privilege($1, 'public.policy_documents', $2) AS ok`, [role, privilege]);
        assert.equal(any.rows[0].ok, false, `${role} column ${privilege}`);
      }
    }
    for (const privilege of ["SELECT", ...CLIENT_WRITE_PRIVILEGES]) {
      const result = await db.query(`SELECT has_table_privilege('service_role', 'public.policy_documents', $1) AS ok`, [privilege]);
      assert.equal(result.rows[0].ok, true, `service_role ${privilege}`);
    }
  });

  it("leaves only the company-scoped read policy and the 022 restrictive policy on policy_documents", async () => {
    const policies = (await db.query(`
      SELECT cmd || ':' || policyname AS p FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'policy_documents' ORDER BY policyname`)).rows.map((row) => row.p);
    assert.deepEqual(policies, ["ALL:Active users only", "SELECT:Users can read policy documents in their company"]);
  });

  it("removes only the policy-documents write policy from storage.objects", async () => {
    const policies = (await storagePolicies(db)).map((row) => `${row.cmd}:${row.policyname}`);
    assert.deepEqual(policies, [
      "ALL:Active users only",
      "SELECT:Certificates: owner or company admin can read",
      "ALL:Company assets: admins can write by company path",
      "SELECT:Company assets: company members can read by company path",
      // 006 names this policy "...own-company documents"; PostgreSQL truncates identifiers to 63 bytes.
      "SELECT:Policy documents: company members can read own-company document",
    ]);
  });

  it("leaves every other storage policy, the read policy and storage privileges exactly as under 025", async () => {
    const pre = await createDatabase("025", { seedData: false });
    try {
      const expected = (await storagePolicies(pre)).filter((row) => row.policyname !== REMOVED_STORAGE_POLICY);
      assert.equal(expected.length, (await storagePolicies(pre)).length - 1);
      assert.deepEqual(await storagePolicies(db), expected);

      const readPolicy = `SELECT qual FROM pg_policies WHERE schemaname = 'public' AND tablename = 'policy_documents' AND policyname = 'Users can read policy documents in their company'`;
      assert.deepEqual((await db.query(readPolicy)).rows, (await pre.query(readPolicy)).rows);

      const privileges = `SELECT grantee, privilege_type FROM information_schema.role_table_grants
        WHERE table_schema = 'storage' AND table_name = 'objects' ORDER BY 1, 2`;
      assert.deepEqual((await db.query(privileges)).rows, (await pre.query(privileges)).rows);
    } finally {
      await pre.close();
    }
  });

  it("refuses the cross-company attack: no forged row, no read, overwrite or delete of company B's file", async () => {
    const before = await snapshot(db);
    for (const actor of [ADMIN_A, SUPER_A]) {
      await assert.rejects(asUser(db, actor, forgeRow(PATH_B)), PERMISSION_DENIED, `${actor}: forge row`);
      await assert.rejects(asUser(db, actor, ROW_WRITES[2][1]), PERMISSION_DENIED, `${actor}: repoint row`);
      assert.deepEqual((await asUser(db, actor, read(PATH_B))).rows, [], `${actor}: read B`);
      for (const [operation, sql] of [["upsert", upsert(PATH_B)], ["update", update(PATH_B)], ["delete", remove(PATH_B)]]) {
        await assertStorageRefused((query) => asUser(db, actor, query), sql, `${actor}: ${operation} B`);
      }
    }
    assert.deepEqual((await asUser(db, EMPLOYEE_A, read(PATH_B))).rows, []);
    assert.deepEqual((await asUser(db, ADMIN_B, read(PATH_A))).rows, []);
    await assertStorageRefused((sql) => asUser(db, ADMIN_B, sql), upsert(PATH_A), "admin B: upsert A");
    assert.deepEqual(await snapshot(db), before);
  });

  it("refuses every same-company row write and file write by admins and super admins", async () => {
    const before = await snapshot(db);
    for (const actor of [ADMIN_A, SUPER_A]) {
      for (const [label, sql] of ROW_WRITES) {
        await assert.rejects(asUser(db, actor, sql), PERMISSION_DENIED, `${actor}: ${label}`);
      }
      const run = (sql) => asUser(db, actor, sql);
      await assertStorageRefused(run, upload(UNRECORDED_PATH_A), `${actor}: upload`);
      await assertStorageRefused(run, upsert(PATH_A), `${actor}: upsert own document`);
      await assertStorageRefused(run, update(PATH_A), `${actor}: update own document`);
      await assertStorageRefused(run, remove(PATH_A), `${actor}: delete own document`);
    }
    assert.deepEqual(await snapshot(db), before);
  });

  it("refuses employee and anonymous row and file writes, and anonymous reads", async () => {
    const before = await snapshot(db);
    const actors = [
      ["employee A", (sql) => asUser(db, EMPLOYEE_A, sql)],
      ["anon", (sql) => asAnon(db, sql)],
    ];
    for (const [label, run] of actors) {
      for (const [operation, sql] of ROW_WRITES) {
        await assert.rejects(run(sql), PERMISSION_DENIED, `${label}: ${operation}`);
      }
      for (const [operation, sql] of [["upload", upload(UNRECORDED_PATH_A)], ["upsert", upsert(PATH_A)], ["update", update(PATH_A)], ["delete", remove(PATH_A)]]) {
        await assertStorageRefused(run, sql, `${label}: ${operation}`);
      }
    }
    assert.deepEqual((await asAnon(db, `SELECT id FROM public.policy_documents`)).rows, []);
    assert.deepEqual((await asAnon(db, `SELECT name FROM storage.objects`)).rows, []);
    assert.deepEqual(await snapshot(db), before);
  });

  it("keeps company-scoped reads of rows and files for employees and admins", async () => {
    for (const actor of [EMPLOYEE_A, ADMIN_A, SUPER_A]) {
      assert.deepEqual((await asUser(db, actor, `SELECT id FROM public.policy_documents`)).rows, [{ id: DOCUMENT_A }], actor);
      assert.deepEqual((await asUser(db, actor, read(PATH_A))).rows, [{ name: PATH_A }], actor);
    }
    for (const actor of [EMPLOYEE_B, ADMIN_B]) {
      assert.deepEqual((await asUser(db, actor, `SELECT id FROM public.policy_documents`)).rows, [{ id: DOCUMENT_B }], actor);
      assert.deepEqual((await asUser(db, actor, read(PATH_B))).rows, [{ name: PATH_B }], actor);
    }
  });

  it("keeps the upload and extraction workflow for service_role", async () => {
    await db.exec("BEGIN");
    try {
      const documentId = randomUUID();
      const path = `${COMPANY_A}/${POLICY_A}/new-upload.pdf`;
      // Upload route: store the file (upsert: false), then insert the row.
      assert.equal((await asService(db, `INSERT INTO storage.objects (bucket_id, name, version) VALUES ('policy-documents', $1, 'uploaded') RETURNING name`, [path])).rows.length, 1);
      const inserted = await asService(db, `
        INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, file_type, file_size, processing_status)
        VALUES ($1, $2, $3, 'new-upload.pdf', $4, 'application/pdf', 1024, 'queued') RETURNING id`, [documentId, POLICY_A, COMPANY_A, path]);
      assert.equal(inserted.rows.length, 1);
      // Extraction: download, then persist the text and status.
      assert.equal((await asService(db, read(path))).rows.length, 1);
      assert.equal((await asService(db, `UPDATE public.policy_documents SET processing_status = 'extracting' WHERE id = $1 RETURNING id`, [documentId])).rows.length, 1);
      const extracted = await asService(db, `UPDATE public.policy_documents SET extracted_text = 'extracted', processing_status = 'ready' WHERE id = $1 RETURNING id`, [documentId]);
      assert.equal(extracted.rows.length, 1);
      // Cleanup after a failed row insert.
      assert.equal((await asService(db, remove(path))).rows.length, 1);
      // The new row is readable by the company through the unchanged read policy.
      assert.equal((await asUser(db, EMPLOYEE_A, `SELECT id FROM public.policy_documents WHERE id = $1`, [documentId])).rows.length, 1);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("blocks deactivated admins and employees, and restores reads on reactivation", async () => {
    for (const target of [ADMIN_A2, EMPLOYEE_A]) {
      await asService(db, `SELECT public.set_profile_active_state($1, $2, 'deactivate', 'left_company', $3)`, [target, SUPER_A, randomUUID()]);
    }
    try {
      for (const actor of [ADMIN_A2, EMPLOYEE_A]) {
        assert.deepEqual((await asUser(db, actor, `SELECT id FROM public.policy_documents`)).rows, [], actor);
        assert.deepEqual((await asUser(db, actor, `SELECT name FROM storage.objects`)).rows, [], actor);
        await assert.rejects(asUser(db, actor, ROW_WRITES[4][1]), PERMISSION_DENIED, `${actor}: row write`);
        await assertStorageRefused((sql) => asUser(db, actor, sql), upsert(PATH_A), `${actor}: upsert`);
      }
    } finally {
      for (const target of [ADMIN_A2, EMPLOYEE_A]) {
        await asService(db, `SELECT public.set_profile_active_state($1, $2, 'reactivate', null, $3)`, [target, SUPER_A, randomUUID()]);
      }
    }
    assert.deepEqual((await asUser(db, EMPLOYEE_A, read(PATH_A))).rows, [{ name: PATH_A }]);
  });

  it("leaves the company-assets admin write path unchanged", async () => {
    await db.exec("BEGIN");
    try {
      const asset = await asUser(db, ADMIN_A, `UPDATE storage.objects SET version = 'admin-edit' WHERE bucket_id = 'company-assets' AND name = $1 RETURNING name`, [COMPANY_ASSET_PATH_A]);
      assert.equal(asset.rows.length, 1);
    } finally {
      await db.exec("ROLLBACK");
    }
  });
});

describe("migration 026 preconditions", () => {
  it("refuses to apply when a read policy it relies on is missing", async () => {
    const db = await createDatabase("025", { seedData: false });
    try {
      await db.exec(`DROP POLICY "Users can read policy documents in their company" ON public.policy_documents`);
      await assert.rejects(applyMigration(db, "026"), /migration_026_refused: policy_documents read policy from migration 002 is missing/);
      const writePolicy = await db.query(`SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'policy_documents' AND policyname = $1`, [REMOVED_TABLE_POLICY]);
      assert.equal(writePolicy.rows.length, 1, "nothing was dropped");
    } finally {
      await db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Read access is identical before and after 026, and the attack was open before
// ---------------------------------------------------------------------------

describe("policy-document read access under 026 matches 001-025", () => {
  let before025;
  let after026;

  before(async () => {
    before025 = await createDatabase("025");
    after026 = await createDatabase("026");
  });

  after(async () => {
    await before025?.close();
    await after026?.close();
  });

  it("shows every viewer exactly the same rows and objects", async () => {
    const actual = await visibility(after026);
    assert.deepEqual(actual, await visibility(before025));
    assert.deepEqual(actual["employee A -> rows"], [DOCUMENT_A]);
    assert.deepEqual(actual["admin B -> rows"], [DOCUMENT_B]);
    assert.deepEqual(actual["anon -> objects"], []);
  });

  it("confirms the cross-company attack 026 closes was open under 025", async () => {
    await before025.exec("BEGIN");
    try {
      assert.equal((await asUser(before025, ADMIN_A, forgeRow(PATH_B))).rows.length, 1, "forged row");
      assert.deepEqual((await asUser(before025, EMPLOYEE_A, read(PATH_B))).rows, [{ name: PATH_B }], "employee A reads B");
      assert.equal((await asUser(before025, ADMIN_A, upsert(PATH_B))).rows.length, 1, "admin A overwrites B");
    } finally {
      await before025.exec("ROLLBACK");
    }
  });
});

// ---------------------------------------------------------------------------
// Rollback and reapplication
// ---------------------------------------------------------------------------

describe("rollback 026, reapplication and rollback order", () => {
  let reference025;
  let reference026;
  let db;

  before(async () => {
    const pre = await createDatabase("025", { seedData: false });
    reference025 = await catalogState(pre);
    await pre.close();
    const post = await createDatabase("026", { seedData: false });
    reference026 = await catalogState(post);
    await post.close();
    db = await createDatabase("026");
  });

  after(async () => {
    await db?.close();
  });

  it("refuses to run on a database where 026 is not applied, changing nothing", async () => {
    const pre = await createDatabase("025", { seedData: false });
    try {
      await assert.rejects(runRollback(pre, "026"), /rollback_026_refused: migration 026 is not applied/);
      assert.deepEqual(await catalogState(pre), reference025);
    } finally {
      await pre.close();
    }
  });

  it("restores exactly the 001-025 grants and policies, reopening the attack", async () => {
    assert.notDeepEqual(reference026, reference025);
    await runRollback(db, "026");
    assert.deepEqual(await catalogState(db), reference025);

    await db.exec("BEGIN");
    try {
      assert.equal((await asUser(db, ADMIN_A, forgeRow(PATH_B))).rows.length, 1);
      assert.equal((await asUser(db, ADMIN_A, upsert(PATH_B))).rows.length, 1);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("refuses a second rollback", async () => {
    await assert.rejects(runRollback(db, "026"), /rollback_026_refused: migration 026 is not applied/);
    assert.deepEqual(await catalogState(db), reference025);
  });

  it("reapplies 026 to the same grants and policies as a fresh 001-026 database", async () => {
    await applyMigration(db, "026");
    assert.deepEqual(await catalogState(db), reference026);
    await assert.rejects(asUser(db, ADMIN_A, forgeRow(PATH_B)), PERMISSION_DENIED);
  });

  it("rolls back 026, 025 and 024 in order", async () => {
    await runRollback(db, "026");
    assert.deepEqual(await catalogState(db), reference025);
    await runRollback(db, "025");
    await runRollback(db, "024");

    const restored = await db.query(`
      SELECT schemaname, policyname FROM pg_policies
      WHERE policyname IN ('Admins can manage policy documents', 'Certificates: admins can write own-company certificates', 'Admins can manage certificates')
      ORDER BY 1, 2`);
    assert.deepEqual(restored.rows, [
      { schemaname: "public", policyname: "Admins can manage certificates" },
      { schemaname: "public", policyname: "Admins can manage policy documents" },
      { schemaname: "storage", policyname: "Certificates: admins can write own-company certificates" },
    ]);
    // Neither 025's nor 024's rollback touches policy_documents.
    const state = await catalogState(db);
    assert.deepEqual({ grants: state.grants, columnGrants: state.columnGrants, tablePolicies: state.tablePolicies }, {
      grants: reference025.grants, columnGrants: reference025.columnGrants, tablePolicies: reference025.tablePolicies,
    });
  });
});
