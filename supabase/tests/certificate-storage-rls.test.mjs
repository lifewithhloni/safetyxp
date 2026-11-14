// Tests for migration 025 (certificate PDF storage write lockdown) and its rollback.
// Applies the real migration files 001-025 and the real 025/024/023 rollbacks to an in-process
// Postgres (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never
// connects to a Supabase project or any other database, and writes nothing to disk.
// Run: npm run test:migrations
//
// What PGlite can establish: the storage.objects RLS policies in the catalog, and what those
// policies allow for each role on the SQL operations the Storage API performs (upload = INSERT,
// upload with upsert = INSERT ... ON CONFLICT DO UPDATE, update/move = UPDATE, remove = DELETE,
// download and signed URLs = SELECT).
// What it cannot: the real Storage API (which rows and policy combinations each HTTP call needs),
// the real storage.objects schema (stubbed here with the (bucket_id, name) uniqueness and a version
// column standing in for the file content), storage.buckets settings such as whether the bucket is
// public, and the hosted platform's privileges on the storage schema.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const rollbackNamed = (prefix) => readdirSync(ROLLBACKS_DIR).find((name) => name.startsWith(`${prefix}_`));

const REMOVED_POLICY = "Certificates: admins can write own-company certificates";
const RLS_VIOLATION = /row-level security/;

const COMPANY_A = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN_A = "a0000000-0000-4000-8000-00000000000a";
const ADMIN_A2 = "a0000000-0000-4000-8000-0000000000a2";
const SUPER_A = "a0000000-0000-4000-8000-0000000000f1";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000b";
const EMPLOYEE_A = "a0000000-0000-4000-8000-0000000000e1";
const EMPLOYEE_A2 = "a0000000-0000-4000-8000-0000000000e2";
const EMPLOYEE_B = "a0000000-0000-4000-8000-0000000000e3";
const CAMPAIGN_A = "f0000000-0000-4000-8000-00000000000a";
const CAMPAIGN_B = "f0000000-0000-4000-8000-00000000000b";
const CERTIFICATE_A = "f4000000-0000-4000-8000-00000000000a";
const CERTIFICATE_A2 = "f4000000-0000-4000-8000-0000000000a2";
const CERTIFICATE_B = "f4000000-0000-4000-8000-00000000000b";
const POLICY_A = "b0000000-0000-4000-8000-00000000000a";
const POLICY_DOCUMENT_A = "d0000000-0000-4000-8000-00000000000a";

const certificatePath = (companyId, certificateId) => `company/${companyId}/certificates/${certificateId}.pdf`;
const PATH_A = certificatePath(COMPANY_A, CERTIFICATE_A);
const PATH_A2 = certificatePath(COMPANY_A, CERTIFICATE_A2);
const PATH_B = certificatePath(COMPANY_B, CERTIFICATE_B);
const UNRECORDED_PATH = certificatePath(COMPANY_A, "f4000000-0000-4000-8000-0000000000ff");
const POLICY_DOCUMENT_PATH_A = `${COMPANY_A}/${POLICY_DOCUMENT_A}.pdf`;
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
async function createDatabase(through = "025") {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) {
    await db.exec(migrationSql(name));
  }
  await seed(db);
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
      ('${EMPLOYEE_A}'), ('${EMPLOYEE_A2}'), ('${EMPLOYEE_B}');
  `);
  // Profile inserts go through the service role, which the 023 identity rules expect.
  await asService(db, `
    INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES
      ('${ADMIN_A}', '${COMPANY_A}', 'a@a.test', 'A', 'Admin', 'admin'),
      ('${ADMIN_A2}', '${COMPANY_A}', 'a2@a.test', 'A2', 'Admin', 'admin'),
      ('${SUPER_A}', '${COMPANY_A}', 's@a.test', 'S', 'Super', 'super_admin'),
      ('${ADMIN_B}', '${COMPANY_B}', 'b@b.test', 'B', 'Admin', 'admin'),
      ('${EMPLOYEE_A}', '${COMPANY_A}', 'e@a.test', 'E', 'Employee', 'employee'),
      ('${EMPLOYEE_A2}', '${COMPANY_A}', 'e2@a.test', 'E2', 'Employee', 'employee'),
      ('${EMPLOYEE_B}', '${COMPANY_B}', 'e3@b.test', 'E3', 'Employee', 'employee')`);
  await db.exec(`
    INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline) VALUES
      ('${CAMPAIGN_A}', '${COMPANY_A}', 'A', now() + interval '30 days', now() + interval '28 days'),
      ('${CAMPAIGN_B}', '${COMPANY_B}', 'B', now() + interval '30 days', now() + interval '28 days');
    INSERT INTO public.certificates (id, company_id, employee_id, campaign_id, certificate_number, verification_code, status, issued_at, storage_path) VALUES
      ('${CERTIFICATE_A}', '${COMPANY_A}', '${EMPLOYEE_A}', '${CAMPAIGN_A}', 'CERT-A', 'VC-A', 'issued', now(), '${PATH_A}'),
      ('${CERTIFICATE_A2}', '${COMPANY_A}', '${EMPLOYEE_A2}', '${CAMPAIGN_A}', 'CERT-A2', 'VC-A2', 'issued', now(), '${PATH_A2}'),
      ('${CERTIFICATE_B}', '${COMPANY_B}', '${EMPLOYEE_B}', '${CAMPAIGN_B}', 'CERT-B', 'VC-B', 'issued', now(), '${PATH_B}');
    INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY_A}', '${COMPANY_A}', 'A');
    INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path) VALUES
      ('${POLICY_DOCUMENT_A}', '${POLICY_A}', '${COMPANY_A}', 'p.pdf', '${POLICY_DOCUMENT_PATH_A}');
    INSERT INTO storage.objects (bucket_id, name, version) VALUES
      ('certificates', '${PATH_A}', 'genuine'),
      ('certificates', '${PATH_A2}', 'genuine'),
      ('certificates', '${PATH_B}', 'genuine'),
      ('policy-documents', '${POLICY_DOCUMENT_PATH_A}', 'genuine'),
      ('company-assets', '${COMPANY_ASSET_PATH_A}', 'genuine');
  `);
}

/** The full storage.objects policy catalog, as pg_policies reports it. */
async function storagePolicies(db) {
  const result = await db.query(`
    SELECT policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' ORDER BY policyname`);
  return result.rows;
}

const objectVersions = async (db) =>
  (await db.query(`SELECT bucket_id, name, version FROM storage.objects ORDER BY bucket_id, name`)).rows;

// Storage API equivalents on the certificates bucket.
const upload = (path) => `INSERT INTO storage.objects (bucket_id, name, version) VALUES ('certificates', '${path}', 'forged') RETURNING name`;
const upsert = (path) => `INSERT INTO storage.objects (bucket_id, name, version) VALUES ('certificates', '${path}', 'forged')
  ON CONFLICT (bucket_id, name) DO UPDATE SET version = 'forged' RETURNING name`;
const update = (path) => `UPDATE storage.objects SET version = 'forged' WHERE bucket_id = 'certificates' AND name = '${path}' RETURNING name`;
const remove = (path) => `DELETE FROM storage.objects WHERE bucket_id = 'certificates' AND name = '${path}' RETURNING name`;

/**
 * Asserts a write is refused: inserts fail the policy check, while UPDATE and DELETE find no rows
 * they may change (how RLS refuses those statements).
 */
async function assertRefused(run, sql, label) {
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
  ["employee A2", EMPLOYEE_A2],
  ["admin A", ADMIN_A],
  ["super admin A", SUPER_A],
  ["admin B", ADMIN_B],
  ["employee B", EMPLOYEE_B],
];

async function visibleObjects(db) {
  const result = {};
  for (const [label, userId] of VIEWERS) {
    const rows = await runAs(db, userId ? "authenticated" : "anon", userId, `SELECT bucket_id || ':' || name AS k FROM storage.objects ORDER BY 1`);
    result[label] = rows.rows.map((row) => row.k);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Migration 025 applied
// ---------------------------------------------------------------------------

describe("migration 025 applied after 001-024", () => {
  let db;

  before(async () => {
    db = await createDatabase("025");
  });

  after(async () => {
    await db?.close();
  });

  it("applies the 001-025 chain in order with no duplicate prefix", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.ok(MIGRATIONS.includes("025_certificate_storage_write_lockdown.sql"));
    assert.deepEqual(prefixes.slice(23, 25), ["024", "025"]);
  });

  it("removes only the certificates write policy from storage.objects", async () => {
    const policies = (await storagePolicies(db)).map((row) => `${row.cmd}:${row.policyname}`);
    assert.deepEqual(policies, [
      "ALL:Active users only",
      "SELECT:Certificates: owner or company admin can read",
      "ALL:Company assets: admins can write by company path",
      "SELECT:Company assets: company members can read by company path",
      "ALL:Policy documents: admins can write own-company documents",
      // 006 names this policy "...own-company documents"; PostgreSQL truncates identifiers to 63 bytes.
      "SELECT:Policy documents: company members can read own-company document",
    ]);
  });

  it("leaves every other storage policy, and storage privileges, exactly as under 024", async () => {
    const pre = await createDatabase("024");
    try {
      const expected = (await storagePolicies(pre)).filter((row) => row.policyname !== REMOVED_POLICY);
      assert.equal(expected.length, (await storagePolicies(pre)).length - 1);
      assert.deepEqual(await storagePolicies(db), expected);

      const privileges = `SELECT grantee, privilege_type FROM information_schema.role_table_grants
        WHERE table_schema = 'storage' AND table_name = 'objects' ORDER BY 1, 2`;
      assert.deepEqual((await db.query(privileges)).rows, (await pre.query(privileges)).rows);
    } finally {
      await pre.close();
    }
  });

  it("refuses direct uploads, overwrites, updates and deletes by a same-company admin and super admin", async () => {
    const before = await objectVersions(db);
    for (const actor of [ADMIN_A, SUPER_A]) {
      const run = (sql) => asUser(db, actor, sql);
      await assertRefused(run, upload(UNRECORDED_PATH), `${actor}: upload at an unrecorded path`);
      await assertRefused(run, upsert(PATH_A), `${actor}: upsert over an issued PDF`);
      await assertRefused(run, update(PATH_A), `${actor}: update an issued PDF`);
      await assertRefused(run, remove(PATH_A2), `${actor}: delete an issued PDF`);
    }
    assert.deepEqual(await objectVersions(db), before);
  });

  it("refuses an admin re-upload at a recorded path after the PDF is gone", async () => {
    // No surrounding transaction: a refused INSERT would abort it before the next attempt runs.
    await asService(db, remove(PATH_A2));
    try {
      for (const actor of [ADMIN_A, SUPER_A]) {
        await assertRefused((sql) => asUser(db, actor, sql), upload(PATH_A2), `${actor}: re-upload`);
      }
      const remaining = await db.query(`SELECT 1 FROM storage.objects WHERE name = $1`, [PATH_A2]);
      assert.equal(remaining.rows.length, 0);
    } finally {
      await asService(db, `INSERT INTO storage.objects (bucket_id, name, version) VALUES ('certificates', $1, 'genuine')`, [PATH_A2]);
    }
  });

  it("refuses cross-company, employee and anonymous writes", async () => {
    const before = await objectVersions(db);
    const attempts = [
      ["admin B on company A", (sql) => asUser(db, ADMIN_B, sql), PATH_A],
      ["admin A on company B", (sql) => asUser(db, ADMIN_A, sql), PATH_B],
      ["employee A on own certificate", (sql) => asUser(db, EMPLOYEE_A, sql), PATH_A],
      ["employee A on colleague's certificate", (sql) => asUser(db, EMPLOYEE_A, sql), PATH_A2],
      ["anon", (sql) => asAnon(db, sql), PATH_A],
    ];
    for (const [label, run, path] of attempts) {
      for (const [operation, sql] of [["upload", upload(UNRECORDED_PATH)], ["upsert", upsert(path)], ["update", update(path)], ["delete", remove(path)]]) {
        await assertRefused(run, sql, `${label}: ${operation}`);
      }
    }
    assert.deepEqual(await objectVersions(db), before);
  });

  it("keeps certificate reads: owner and same-company admins, nobody else", async () => {
    const seen = await visibleObjects(db);
    const certificatesFor = (label) => seen[label].filter((key) => key.startsWith("certificates:"));
    assert.deepEqual(certificatesFor("employee A"), [`certificates:${PATH_A}`]);
    assert.deepEqual(certificatesFor("employee A2"), [`certificates:${PATH_A2}`]);
    assert.deepEqual(certificatesFor("admin A"), [`certificates:${PATH_A}`, `certificates:${PATH_A2}`].sort());
    assert.deepEqual(certificatesFor("super admin A"), certificatesFor("admin A"));
    assert.deepEqual(certificatesFor("admin B"), [`certificates:${PATH_B}`]);
    assert.deepEqual(certificatesFor("employee B"), [`certificates:${PATH_B}`]);
    assert.deepEqual(seen.anon, []);
  });

  it("blocks deactivated admins and employees, and restores access on reactivation", async () => {
    await asService(db, `SELECT public.set_profile_active_state($1, $2, 'deactivate', 'left_company', $3)`, [ADMIN_A2, SUPER_A, randomUUID()]);
    await asService(db, `SELECT public.set_profile_active_state($1, $2, 'deactivate', 'left_company', $3)`, [EMPLOYEE_A, SUPER_A, randomUUID()]);
    try {
      for (const actor of [ADMIN_A2, EMPLOYEE_A]) {
        const seen = await asUser(db, actor, `SELECT name FROM storage.objects`);
        assert.deepEqual(seen.rows, [], actor);
        await assertRefused((sql) => asUser(db, actor, sql), upsert(PATH_A), `${actor}: upsert`);
      }
    } finally {
      await asService(db, `SELECT public.set_profile_active_state($1, $2, 'reactivate', null, $3)`, [ADMIN_A2, SUPER_A, randomUUID()]);
      await asService(db, `SELECT public.set_profile_active_state($1, $2, 'reactivate', null, $3)`, [EMPLOYEE_A, SUPER_A, randomUUID()]);
    }
    const restored = await asUser(db, EMPLOYEE_A, `SELECT name FROM storage.objects WHERE bucket_id = 'certificates'`);
    assert.deepEqual(restored.rows, [{ name: PATH_A }]);
  });

  it("lets service_role upload, upsert, read and remove certificate PDFs", async () => {
    await db.exec("BEGIN");
    try {
      const newPath = certificatePath(COMPANY_A, randomUUID());
      assert.equal((await asService(db, upload(newPath))).rows.length, 1, "upload");
      assert.equal((await asService(db, upsert(PATH_A))).rows.length, 1, "upsert over an existing PDF");
      assert.equal((await asService(db, `SELECT name FROM storage.objects WHERE name = $1`, [PATH_A])).rows.length, 1, "read for a signed URL");
      assert.equal((await asService(db, remove(newPath))).rows.length, 1, "remove");
      const version = await db.query(`SELECT version FROM storage.objects WHERE name = $1`, [PATH_A]);
      assert.equal(version.rows[0].version, "forged");
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("leaves the policy-documents and company-assets write paths unchanged for admins", async () => {
    await db.exec("BEGIN");
    try {
      const policyDocument = await asUser(db, ADMIN_A, `UPDATE storage.objects SET version = 'admin-edit' WHERE bucket_id = 'policy-documents' AND name = $1 RETURNING name`, [POLICY_DOCUMENT_PATH_A]);
      assert.equal(policyDocument.rows.length, 1);
      const asset = await asUser(db, ADMIN_A, `UPDATE storage.objects SET version = 'admin-edit' WHERE bucket_id = 'company-assets' AND name = $1 RETURNING name`, [COMPANY_ASSET_PATH_A]);
      assert.equal(asset.rows.length, 1);
    } finally {
      await db.exec("ROLLBACK");
    }
  });
});

// ---------------------------------------------------------------------------
// Read access is identical before and after 025
// ---------------------------------------------------------------------------

describe("storage read access under 025 matches 001-024", () => {
  let before024;
  let after025;

  before(async () => {
    before024 = await createDatabase("024");
    after025 = await createDatabase("025");
  });

  after(async () => {
    await before024?.close();
    await after025?.close();
  });

  it("shows every viewer exactly the same objects in all three buckets", async () => {
    assert.deepEqual(await visibleObjects(after025), await visibleObjects(before024));
  });

  it("confirms the write 025 closes was open under 024", async () => {
    await before024.exec("BEGIN");
    try {
      const overwritten = await asUser(before024, ADMIN_A, upsert(PATH_A));
      assert.equal(overwritten.rows.length, 1);
    } finally {
      await before024.exec("ROLLBACK");
    }
  });
});

// ---------------------------------------------------------------------------
// Rollback and reapplication
// ---------------------------------------------------------------------------

describe("rollback 025, reapplication and rollback order", () => {
  let reference024;
  let reference025;
  let db;

  before(async () => {
    const pre = await createDatabase("024");
    reference024 = await storagePolicies(pre);
    await pre.close();
    const post = await createDatabase("025");
    reference025 = await storagePolicies(post);
    await post.close();
    db = await createDatabase("025");
  });

  after(async () => {
    await db?.close();
  });

  it("refuses to run on a database where 025 is not applied, changing nothing", async () => {
    const pre = await createDatabase("024");
    try {
      await assert.rejects(runRollback(pre, "025"), /rollback_025_refused: migration 025 is not applied/);
      assert.deepEqual(await storagePolicies(pre), reference024);
    } finally {
      await pre.close();
    }
  });

  it("restores exactly the 001-024 storage policy catalog, reopening the admin overwrite", async () => {
    assert.notDeepEqual(reference025, reference024);
    await runRollback(db, "025");
    assert.deepEqual(await storagePolicies(db), reference024);

    await db.exec("BEGIN");
    try {
      assert.equal((await asUser(db, ADMIN_A, upsert(PATH_A))).rows.length, 1);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("refuses a second rollback", async () => {
    await assert.rejects(runRollback(db, "025"), /rollback_025_refused: migration 025 is not applied/);
    assert.deepEqual(await storagePolicies(db), reference024);
  });

  it("reapplies 025 to the same catalog as a fresh 001-025 database", async () => {
    await applyMigration(db, "025");
    assert.deepEqual(await storagePolicies(db), reference025);
    await assertRefused((sql) => asUser(db, ADMIN_A, sql), upsert(PATH_A), "admin upsert after reapplication");
  });

  it("rolls back 025, 024 and 023 in order", async () => {
    await runRollback(db, "025");
    assert.deepEqual(await storagePolicies(db), reference024);
    await runRollback(db, "024");
    await runRollback(db, "023");

    const restored = await db.query(`
      SELECT tablename, policyname FROM pg_policies
      WHERE schemaname = 'public' AND policyname IN ('Admins can manage certificates', 'Admins can manage company profiles')
      ORDER BY 1`);
    assert.deepEqual(restored.rows, [
      { tablename: "certificates", policyname: "Admins can manage certificates" },
      { tablename: "profiles", policyname: "Admins can manage company profiles" },
    ]);
    // Neither 024's nor 023's rollback touches storage policies.
    assert.deepEqual(await storagePolicies(db), reference024);
  });
});
