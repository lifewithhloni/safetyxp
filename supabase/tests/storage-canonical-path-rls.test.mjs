// Tests for migration 027 (company-bound path checks on the policy-document and certificate Storage
// read policies) and its rollback. Applies the real migration files 001-027 and the real 027/026/025/024
// rollbacks to an in-process Postgres (PGlite) on top of a minimal stub of the Supabase platform (roles,
// auth, storage). Never connects to a Supabase project or any other database, and writes nothing to disk.
// Run: npm run test:migrations
//
// Forged, company-mismatched and malformed rows are inserted as the superuser, standing in for rows a
// company admin could create before migration 024 (certificates) or 026 (policy documents).
//
// What PGlite can establish: the storage.objects policy catalog and what it allows for each role on the
// SELECT that downloads and signed URLs run. What it cannot: the real Storage API (object-name
// normalisation, which calls need which policies), the real storage.objects schema (stubbed with the
// (bucket_id, name) uniqueness and a version column), bucket settings, and the contents of live data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const rollbackNamed = (prefix) => readdirSync(ROLLBACKS_DIR).find((name) => name.startsWith(`${prefix}_`));

// 006 names the first policy "...own-company documents"; PostgreSQL stores it truncated to 63 bytes.
const ORIGINAL_POLICY_DOCUMENT_READ = "Policy documents: company members can read own-company document";
const ORIGINAL_CERTIFICATE_READ = "Certificates: owner or company admin can read";
const HARDENED_POLICY_DOCUMENT_READ = "Policy documents: members read company-bound paths";
const HARDENED_CERTIFICATE_READ = "Certificates: owner or company admin read company-bound paths";
const REPLACED = [ORIGINAL_POLICY_DOCUMENT_READ, ORIGINAL_CERTIFICATE_READ, HARDENED_POLICY_DOCUMENT_READ, HARDENED_CERTIFICATE_READ];

const COMPANY_A = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const ADMIN_A = "a0000000-0000-4000-8000-00000000000a";
const ADMIN_A2 = "a0000000-0000-4000-8000-0000000000a2";
const SUPER_A = "a0000000-0000-4000-8000-0000000000f1";
const ADMIN_B = "a0000000-0000-4000-8000-00000000000b";
const EMPLOYEE_A = "a0000000-0000-4000-8000-0000000000e1";
const EMPLOYEE_A2 = "a0000000-0000-4000-8000-0000000000e2";
const EMPLOYEE_B = "a0000000-0000-4000-8000-0000000000e3";
const POLICY_A = "b0000000-0000-4000-8000-00000000000a";
const POLICY_B = "b0000000-0000-4000-8000-00000000000b";
const CAMPAIGN_A = "f0000000-0000-4000-8000-00000000000a";
const CAMPAIGN_B = "f0000000-0000-4000-8000-00000000000b";
const CERTIFICATE_A = "f4000000-0000-4000-8000-00000000000a";
const CERTIFICATE_A2 = "f4000000-0000-4000-8000-0000000000a2";
const CERTIFICATE_B = "f4000000-0000-4000-8000-00000000000b";
const RUN = "1700000000000-deadbeef";

// Policy documents. Application format: {companyId}/{policyId}/{file}. Security-script format
// (scripts/security/live-rls-cleanup.mjs): company/{companyId}/policy-documents/{runId}-{id}.pdf.
const DOC = {
  appA: `${COMPANY_A}/${POLICY_A}/handbook.pdf`,
  scriptA: `company/${COMPANY_A}/policy-documents/${RUN}-${randomUUID()}.pdf`,
  appB: `${COMPANY_B}/${POLICY_B}/confidential.pdf`,
  scriptB: `company/${COMPANY_B}/policy-documents/${RUN}-${randomUUID()}.pdf`,
  // Objects that only forged or malformed company A rows point at.
  mismatchB: `${COMPANY_B}/${POLICY_A}/planted.pdf`,
  leadingSlash: `/${COMPANY_A}/${POLICY_A}/slash.pdf`,
  companyOnly: "company",
  companyEmpty: "company/",
  wrongCase: `Company/${COMPANY_A}/policy-documents/case.pdf`,
  suffixedCompany: `${COMPANY_A}x/${POLICY_A}/suffix.pdf`,
};

// Certificates. Application format: company/{companyId}/certificates/{certificateId}.pdf.
// Security-script format: company/{companyId}/certificates/{runId}-{id}.pdf.
const CERT = {
  appA: `company/${COMPANY_A}/certificates/${CERTIFICATE_A}.pdf`,
  scriptA: `company/${COMPANY_A}/certificates/${RUN}-${CERTIFICATE_A2}.pdf`,
  appB: `company/${COMPANY_B}/certificates/${CERTIFICATE_B}.pdf`,
  // Objects that only forged or malformed company A rows (owned by employee A) point at.
  mismatchB: `company/${COMPANY_B}/certificates/planted.pdf`,
  noPrefix: `${COMPANY_A}/certificates/no-prefix.pdf`,
  wrongFolder: `company/${COMPANY_A}/other/wrong-folder.pdf`,
  suffixedCompany: `company/${COMPANY_A}x/certificates/suffix.pdf`,
  wrongCase: `Company/${COMPANY_A}/certificates/case.pdf`,
};

// Every object a company A user could read only through a forged, mismatched or malformed row.
const UNBOUND = new Set([
  `policy-documents:${DOC.appB}`, `policy-documents:${DOC.scriptB}`, `policy-documents:${DOC.mismatchB}`,
  `policy-documents:${DOC.leadingSlash}`, `policy-documents:${DOC.companyOnly}`, `policy-documents:${DOC.companyEmpty}`,
  `policy-documents:${DOC.wrongCase}`, `policy-documents:${DOC.suffixedCompany}`,
  `certificates:${CERT.appB}`, `certificates:${CERT.mismatchB}`, `certificates:${CERT.noPrefix}`,
  `certificates:${CERT.wrongFolder}`, `certificates:${CERT.suffixedCompany}`, `certificates:${CERT.wrongCase}`,
]);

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
async function createDatabase(through = "027", { seedData = true } = {}) {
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
    INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY_A}', '${COMPANY_A}', 'A'), ('${POLICY_B}', '${COMPANY_B}', 'B');
    INSERT INTO public.campaigns (id, company_id, name, official_deadline, learning_deadline) VALUES
      ('${CAMPAIGN_A}', '${COMPANY_A}', 'A', now() + interval '30 days', now() + interval '28 days'),
      ('${CAMPAIGN_B}', '${COMPANY_B}', 'B', now() + interval '30 days', now() + interval '28 days');
  `);

  const documentRows = [
    // Genuine rows.
    [COMPANY_A, POLICY_A, DOC.appA], [COMPANY_A, POLICY_A, DOC.scriptA],
    [COMPANY_B, POLICY_B, DOC.appB], [COMPANY_B, POLICY_B, DOC.scriptB],
    // Forged company A rows pointing at company B's files, and a company A row whose path is in company B.
    [COMPANY_A, POLICY_A, DOC.appB], [COMPANY_A, POLICY_A, DOC.scriptB], [COMPANY_A, POLICY_A, DOC.mismatchB],
    // Malformed company A rows.
    [COMPANY_A, POLICY_A, DOC.leadingSlash], [COMPANY_A, POLICY_A, DOC.companyOnly], [COMPANY_A, POLICY_A, DOC.companyEmpty],
    [COMPANY_A, POLICY_A, DOC.wrongCase], [COMPANY_A, POLICY_A, DOC.suffixedCompany],
  ];
  for (const [companyId, policyId, path] of documentRows) {
    await db.query(`INSERT INTO public.policy_documents (policy_id, company_id, file_name, storage_path) VALUES ($1, $2, 'f.pdf', $3)`, [policyId, companyId, path]);
  }

  const certificateRows = [
    // Genuine rows: employee A's app-format PDF, employee A2's security-script-format PDF, employee B's PDF.
    [CERTIFICATE_A, COMPANY_A, EMPLOYEE_A, CAMPAIGN_A, CERT.appA],
    [CERTIFICATE_A2, COMPANY_A, EMPLOYEE_A2, CAMPAIGN_A, CERT.scriptA],
    [CERTIFICATE_B, COMPANY_B, EMPLOYEE_B, CAMPAIGN_B, CERT.appB],
    // Forged and mismatched company A rows owned by employee A.
    [randomUUID(), COMPANY_A, EMPLOYEE_A, CAMPAIGN_A, CERT.appB],
    [randomUUID(), COMPANY_A, EMPLOYEE_A, CAMPAIGN_A, CERT.mismatchB],
    // Malformed company A rows owned by employee A.
    [randomUUID(), COMPANY_A, EMPLOYEE_A, CAMPAIGN_A, CERT.noPrefix],
    [randomUUID(), COMPANY_A, EMPLOYEE_A, CAMPAIGN_A, CERT.wrongFolder],
    [randomUUID(), COMPANY_A, EMPLOYEE_A, CAMPAIGN_A, CERT.suffixedCompany],
    [randomUUID(), COMPANY_A, EMPLOYEE_A, CAMPAIGN_A, CERT.wrongCase],
  ];
  for (const [id, companyId, employeeId, campaignId, path] of certificateRows) {
    await db.query(
      `INSERT INTO public.certificates (id, company_id, employee_id, campaign_id, certificate_number, verification_code, status, issued_at, storage_path)
       VALUES ($1, $2, $3, $4, $5, $6, 'issued', now(), $7)`,
      [id, companyId, employeeId, campaignId, `N-${id}`, `VC-${id}`, path]
    );
  }

  for (const path of Object.values(DOC)) {
    await db.query(`INSERT INTO storage.objects (bucket_id, name, version) VALUES ('policy-documents', $1, 'genuine')`, [path]);
  }
  for (const path of Object.values(CERT)) {
    await db.query(`INSERT INTO storage.objects (bucket_id, name, version) VALUES ('certificates', $1, 'genuine')`, [path]);
  }
  await db.query(`INSERT INTO storage.objects (bucket_id, name, version) VALUES ('company-assets', $1, 'genuine')`, [`company/${COMPANY_A}/logo.png`]);
}

async function storagePolicies(db) {
  const result = await db.query(`
    SELECT policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' ORDER BY policyname`);
  return result.rows;
}

/** Storage policies plus the policies and grants on the two tables whose paths the read policies trust. */
async function catalogState(db) {
  const tablePolicies = await db.query(`
    SELECT tablename, policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies
    WHERE schemaname = 'public' AND tablename IN ('policy_documents', 'certificates') ORDER BY 1, 2`);
  const grants = await db.query(`
    SELECT table_schema, table_name, grantee, privilege_type FROM information_schema.role_table_grants
    WHERE ((table_schema = 'public' AND table_name IN ('policy_documents', 'certificates')) OR (table_schema = 'storage' AND table_name = 'objects'))
      AND grantee IN ('anon', 'authenticated', 'service_role')
    ORDER BY 1, 2, 3, 4`);
  return { storagePolicies: await storagePolicies(db), tablePolicies: tablePolicies.rows, grants: grants.rows };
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

const canRead = async (db, userId, bucket, path) =>
  (await asUser(db, userId, `SELECT 1 FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [bucket, path])).rows.length === 1;

// ---------------------------------------------------------------------------
// Migration 027 applied
// ---------------------------------------------------------------------------

describe("migration 027 applied after 001-026", () => {
  let db;

  before(async () => {
    db = await createDatabase("027");
  });

  after(async () => {
    await db?.close();
  });

  it("applies the 001-027 chain in order with no duplicate prefix", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.ok(MIGRATIONS.includes("027_storage_canonical_path_read_hardening.sql"));
    assert.deepEqual(prefixes.slice(23, 27), ["024", "025", "026", "027"]);
  });

  it("replaces only the two read policies on storage.objects", async () => {
    const policies = (await storagePolicies(db)).map((row) => `${row.cmd}:${row.policyname}`);
    assert.deepEqual(policies, [
      "ALL:Active users only",
      `SELECT:${HARDENED_CERTIFICATE_READ}`,
      "ALL:Company assets: admins can write by company path",
      "SELECT:Company assets: company members can read by company path",
      `SELECT:${HARDENED_POLICY_DOCUMENT_READ}`,
    ]);
    for (const row of await storagePolicies(db)) {
      if (row.policyname.endsWith("company-bound paths")) {
        assert.equal(row.permissive, "PERMISSIVE");
        assert.equal(row.roles, "{public}");
        assert.equal(row.with_check, null);
      }
    }
  });

  it("leaves every other storage policy, the table policies and all grants exactly as under 026", async () => {
    const pre = await createDatabase("026", { seedData: false });
    try {
      const without = (state) => ({ ...state, storagePolicies: state.storagePolicies.filter((row) => !REPLACED.includes(row.policyname)) });
      assert.deepEqual(without(await catalogState(db)), without(await catalogState(pre)));
      assert.equal((await storagePolicies(pre)).filter((row) => REPLACED.includes(row.policyname)).length, 2);
    } finally {
      await pre.close();
    }
  });

  it("refuses company A users company B's policy documents through forged rows, and keeps company B's access", async () => {
    for (const actor of [EMPLOYEE_A, ADMIN_A, SUPER_A]) {
      for (const path of [DOC.appB, DOC.scriptB, DOC.mismatchB]) {
        assert.equal(await canRead(db, actor, "policy-documents", path), false, `${actor} -> ${path}`);
      }
    }
    for (const actor of [EMPLOYEE_B, ADMIN_B]) {
      assert.equal(await canRead(db, actor, "policy-documents", DOC.appB), true, actor);
      assert.equal(await canRead(db, actor, "policy-documents", DOC.scriptB), true, actor);
    }
  });

  it("keeps genuine policy-document reads in both path formats, and refuses malformed paths", async () => {
    for (const actor of [EMPLOYEE_A, EMPLOYEE_A2, ADMIN_A, SUPER_A]) {
      assert.equal(await canRead(db, actor, "policy-documents", DOC.appA), true, `${actor} app format`);
      assert.equal(await canRead(db, actor, "policy-documents", DOC.scriptA), true, `${actor} script format`);
      for (const path of [DOC.leadingSlash, DOC.companyOnly, DOC.companyEmpty, DOC.wrongCase, DOC.suffixedCompany]) {
        assert.equal(await canRead(db, actor, "policy-documents", path), false, `${actor} -> ${JSON.stringify(path)}`);
      }
    }
  });

  it("refuses company A users company B's certificate through forged rows, and keeps company B's access", async () => {
    for (const actor of [EMPLOYEE_A, ADMIN_A, SUPER_A]) {
      assert.equal(await canRead(db, actor, "certificates", CERT.appB), false, actor);
      assert.equal(await canRead(db, actor, "certificates", CERT.mismatchB), false, actor);
    }
    assert.equal(await canRead(db, EMPLOYEE_B, "certificates", CERT.appB), true);
    assert.equal(await canRead(db, ADMIN_B, "certificates", CERT.appB), true);
  });

  it("keeps genuine owner and same-company admin certificate reads in both path formats", async () => {
    assert.equal(await canRead(db, EMPLOYEE_A, "certificates", CERT.appA), true, "owner, app format");
    assert.equal(await canRead(db, EMPLOYEE_A2, "certificates", CERT.scriptA), true, "owner, script format");
    for (const actor of [ADMIN_A, ADMIN_A2, SUPER_A]) {
      assert.equal(await canRead(db, actor, "certificates", CERT.appA), true, `${actor} app format`);
      assert.equal(await canRead(db, actor, "certificates", CERT.scriptA), true, `${actor} script format`);
    }
    // The owner check is unchanged: employees cannot read colleagues' certificates.
    assert.equal(await canRead(db, EMPLOYEE_A2, "certificates", CERT.appA), false);
    assert.equal(await canRead(db, EMPLOYEE_A, "certificates", CERT.scriptA), false);
    assert.equal(await canRead(db, ADMIN_B, "certificates", CERT.appA), false);
  });

  it("refuses certificate paths without a company/{companyId}/certificates/ structure", async () => {
    for (const path of [CERT.noPrefix, CERT.wrongFolder, CERT.suffixedCompany, CERT.wrongCase]) {
      for (const actor of [EMPLOYEE_A, ADMIN_A]) {
        assert.equal(await canRead(db, actor, "certificates", path), false, `${actor} -> ${path}`);
      }
    }
  });

  it("blocks deactivated users and restores their reads on reactivation", async () => {
    for (const target of [ADMIN_A2, EMPLOYEE_A]) {
      await asService(db, `SELECT public.set_profile_active_state($1, $2, 'deactivate', 'left_company', $3)`, [target, SUPER_A, randomUUID()]);
    }
    try {
      for (const actor of [ADMIN_A2, EMPLOYEE_A]) {
        assert.deepEqual((await asUser(db, actor, `SELECT name FROM storage.objects`)).rows, [], actor);
      }
    } finally {
      for (const target of [ADMIN_A2, EMPLOYEE_A]) {
        await asService(db, `SELECT public.set_profile_active_state($1, $2, 'reactivate', null, $3)`, [target, SUPER_A, randomUUID()]);
      }
    }
    assert.equal(await canRead(db, EMPLOYEE_A, "certificates", CERT.appA), true);
    assert.equal(await canRead(db, ADMIN_A2, "policy-documents", DOC.appA), true);
  });

  it("leaves service-role upload, extraction, signed-URL reads and removal unaffected", async () => {
    await db.exec("BEGIN");
    try {
      const documentPath = `${COMPANY_A}/${POLICY_A}/new-upload.pdf`;
      assert.equal((await asService(db, `INSERT INTO storage.objects (bucket_id, name, version) VALUES ('policy-documents', $1, 'uploaded') RETURNING name`, [documentPath])).rows.length, 1);
      const documentId = (await asService(db, `INSERT INTO public.policy_documents (policy_id, company_id, file_name, storage_path, processing_status) VALUES ($1, $2, 'new-upload.pdf', $3, 'queued') RETURNING id`, [POLICY_A, COMPANY_A, documentPath])).rows[0].id;
      assert.equal((await asService(db, `SELECT 1 FROM storage.objects WHERE bucket_id = 'policy-documents' AND name = $1`, [documentPath])).rows.length, 1, "extraction download");
      assert.equal((await asService(db, `UPDATE public.policy_documents SET extracted_text = 'text', processing_status = 'ready' WHERE id = $1 RETURNING id`, [documentId])).rows.length, 1);
      assert.equal(await canRead(db, EMPLOYEE_A, "policy-documents", documentPath), true, "new upload readable by the company");

      // Certificate signed URLs: the service role reads any object, including unbound ones.
      for (const path of [CERT.appA, CERT.appB, CERT.noPrefix]) {
        assert.equal((await asService(db, `SELECT 1 FROM storage.objects WHERE bucket_id = 'certificates' AND name = $1`, [path])).rows.length, 1, path);
      }
      const certificatePath = `company/${COMPANY_A}/certificates/${randomUUID()}.pdf`;
      assert.equal((await asService(db, `INSERT INTO storage.objects (bucket_id, name, version) VALUES ('certificates', $1, 'pdf') RETURNING name`, [certificatePath])).rows.length, 1);
      assert.equal((await asService(db, `DELETE FROM storage.objects WHERE bucket_id = 'certificates' AND name = $1 RETURNING name`, [certificatePath])).rows.length, 1);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("leaves the company-assets read and write paths unchanged", async () => {
    await db.exec("BEGIN");
    try {
      assert.equal(await canRead(db, EMPLOYEE_A, "company-assets", `company/${COMPANY_A}/logo.png`), true);
      const updated = await asUser(db, ADMIN_A, `UPDATE storage.objects SET version = 'admin-edit' WHERE bucket_id = 'company-assets' RETURNING name`);
      assert.equal(updated.rows.length, 1);
    } finally {
      await db.exec("ROLLBACK");
    }
  });
});

describe("migration 027 preconditions", () => {
  it("refuses to apply twice, changing nothing", async () => {
    const db = await createDatabase("027", { seedData: false });
    try {
      const before = await catalogState(db);
      await assert.rejects(applyMigration(db, "027"), /migration_027_refused: policy-documents Storage read policy from migration 006 is missing/);
      assert.deepEqual(await catalogState(db), before);
    } finally {
      await db.close();
    }
  });

  it("refuses to apply when the certificates read policy is missing, changing nothing", async () => {
    const db = await createDatabase("026", { seedData: false });
    try {
      await db.exec(`DROP POLICY "${ORIGINAL_CERTIFICATE_READ}" ON storage.objects`);
      const before = await catalogState(db);
      await assert.rejects(applyMigration(db, "027"), /migration_027_refused: certificates Storage read policy from migration 006 is missing/);
      assert.deepEqual(await catalogState(db), before);
    } finally {
      await db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Reads before and after 027: only unbound objects disappear
// ---------------------------------------------------------------------------

describe("storage reads under 027 compared with 001-026", () => {
  let before026;
  let after027;

  before(async () => {
    before026 = await createDatabase("026");
    after027 = await createDatabase("027");
  });

  after(async () => {
    await before026?.close();
    await after027?.close();
  });

  it("removes exactly the forged, mismatched and malformed objects from company A reads, and nothing else", async () => {
    const pre = await visibleObjects(before026);
    const post = await visibleObjects(after027);
    // UNBOUND objects are reachable only through company A rows; company B keeps its own genuine files.
    const companyA = new Set(["employee A", "employee A2", "admin A", "super admin A"]);
    for (const [label] of VIEWERS) {
      const expected = companyA.has(label) ? pre[label].filter((key) => !UNBOUND.has(key)) : pre[label];
      assert.deepEqual(post[label], expected, label);
    }
    assert.ok(post["admin B"].includes(`policy-documents:${DOC.appB}`));
    assert.ok(post["employee B"].includes(`certificates:${CERT.appB}`));
  });

  it("confirms the forged rows granted cross-company reads under 026", async () => {
    const pre = await visibleObjects(before026);
    assert.ok(pre["employee A"].includes(`policy-documents:${DOC.appB}`));
    assert.ok(pre["employee A"].includes(`policy-documents:${DOC.scriptB}`));
    assert.ok(pre["admin A"].includes(`policy-documents:${DOC.appB}`));
    assert.ok(pre["employee A"].includes(`certificates:${CERT.appB}`));
    assert.ok(pre["admin A"].includes(`certificates:${CERT.appB}`));
    // Every unbound object was readable by someone in company A before 027.
    const readableInA = new Set([...pre["employee A"], ...pre["admin A"]]);
    for (const key of UNBOUND) {
      assert.ok(readableInA.has(key), key);
    }
  });
});

// ---------------------------------------------------------------------------
// Rollback and reapplication
// ---------------------------------------------------------------------------

describe("rollback 027, reapplication and rollback order", () => {
  let reference026;
  let reference027;
  let db;

  before(async () => {
    const pre = await createDatabase("026", { seedData: false });
    reference026 = await catalogState(pre);
    await pre.close();
    const post = await createDatabase("027", { seedData: false });
    reference027 = await catalogState(post);
    await post.close();
    db = await createDatabase("027");
  });

  after(async () => {
    await db?.close();
  });

  it("refuses to run on a database where 027 is not applied, changing nothing", async () => {
    const pre = await createDatabase("026", { seedData: false });
    try {
      await assert.rejects(runRollback(pre, "027"), /rollback_027_refused: migration 027 is not applied/);
      assert.deepEqual(await catalogState(pre), reference026);
    } finally {
      await pre.close();
    }
  });

  it("restores exactly the 001-026 catalog, reopening forged-row reads", async () => {
    assert.notDeepEqual(reference027, reference026);
    await runRollback(db, "027");
    assert.deepEqual(await catalogState(db), reference026);
    assert.equal(await canRead(db, EMPLOYEE_A, "policy-documents", DOC.appB), true);
    assert.equal(await canRead(db, EMPLOYEE_A, "certificates", CERT.appB), true);
  });

  it("refuses a second rollback", async () => {
    await assert.rejects(runRollback(db, "027"), /rollback_027_refused: migration 027 is not applied/);
    assert.deepEqual(await catalogState(db), reference026);
  });

  it("reapplies 027 to the same catalog as a fresh 001-027 database", async () => {
    await applyMigration(db, "027");
    assert.deepEqual(await catalogState(db), reference027);
    assert.equal(await canRead(db, EMPLOYEE_A, "policy-documents", DOC.appB), false);
    assert.equal(await canRead(db, EMPLOYEE_A, "certificates", CERT.appA), true);
  });

  it("rolls back 027, 026, 025 and 024 in order", async () => {
    await runRollback(db, "027");
    assert.deepEqual(await catalogState(db), reference026);
    await runRollback(db, "026");
    await runRollback(db, "025");
    await runRollback(db, "024");

    const restored = await db.query(`
      SELECT schemaname, policyname FROM pg_policies
      WHERE policyname IN ($1, $2, 'Admins can manage policy documents', 'Admins can manage certificates',
        'Policy documents: admins can write own-company documents', 'Certificates: admins can write own-company certificates')
      ORDER BY 1, 2`, [ORIGINAL_POLICY_DOCUMENT_READ, ORIGINAL_CERTIFICATE_READ]);
    assert.deepEqual(restored.rows, [
      { schemaname: "public", policyname: "Admins can manage certificates" },
      { schemaname: "public", policyname: "Admins can manage policy documents" },
      { schemaname: "storage", policyname: "Certificates: admins can write own-company certificates" },
      { schemaname: "storage", policyname: ORIGINAL_CERTIFICATE_READ },
      { schemaname: "storage", policyname: "Policy documents: admins can write own-company documents" },
      { schemaname: "storage", policyname: ORIGINAL_POLICY_DOCUMENT_READ },
    ]);
  });
});
