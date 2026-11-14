// Tests for migration 028 (policies table write lockdown) and its rollback.
// Applies the real migration files 001-028 and the real 028/027 rollbacks to an in-process Postgres
// (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never connects
// to a Supabase project or any other database, and writes nothing to disk.
// Run: npm run test:migrations
//
// What PGlite can establish: the policies grants and policies in the catalog, and what they allow
// for each role on the SQL that PostgREST runs (insert = INSERT, update = UPDATE, delete = DELETE,
// select = SELECT).
// What it cannot: Supabase's real default grants (stubbed below as in the other suites) and
// MAINTAIN (PGlite is PostgreSQL 16; MAINTAIN exists from 17).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const rollbackNamed = (prefix) => readdirSync(ROLLBACKS_DIR).find((name) => name.startsWith(`${prefix}_`));

const REMOVED_POLICY = "Admins can manage company policies";
const READ_POLICY = "Users can read company policies";
const CLIENT_WRITE_PRIVILEGES = ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
const PERMISSION_DENIED = /permission denied/;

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

/** Applies migrations 001..through (inclusive) and seeds the same rows every time. */
async function createDatabase(through = "028", { seedData = true } = {}) {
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
    INSERT INTO public.policies (id, company_id, title, created_by) VALUES
      ('${POLICY_A}', '${COMPANY_A}', 'Fire Safety A', '${ADMIN_A}'),
      ('${POLICY_B}', '${COMPANY_B}', 'Fire Safety B', '${ADMIN_B}');
    INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path) VALUES
      ('${DOCUMENT_A}', '${POLICY_A}', '${COMPANY_A}', 'handbook.pdf', '${COMPANY_A}/${POLICY_A}/handbook.pdf');
  `);
}

/** Grants and policies that 028 changes or must leave alone. */
async function catalogState(db) {
  const grants = await db.query(`
    SELECT grantee, privilege_type, is_grantable FROM information_schema.role_table_grants
    WHERE table_schema = 'public' AND table_name = 'policies' AND grantee IN ('anon', 'authenticated', 'service_role')
    ORDER BY 1, 2`);
  const columnGrants = await db.query(`
    SELECT column_name, grantee, privilege_type FROM information_schema.column_privileges
    WHERE table_schema = 'public' AND table_name = 'policies' AND grantee IN ('anon', 'authenticated', 'service_role')
    ORDER BY 1, 2, 3`);
  const policies = await db.query(`
    SELECT policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'policies' ORDER BY policyname`);
  return { grants: grants.rows, columnGrants: columnGrants.rows, policies: policies.rows };
}

/** Every policy, grant and RLS flag outside public.policies, to prove 028 touches nothing else. */
async function everythingElse(db) {
  const policies = await db.query(`
    SELECT schemaname, tablename, policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies
    WHERE NOT (schemaname = 'public' AND tablename = 'policies') ORDER BY 1, 2, 3`);
  const grants = await db.query(`
    SELECT table_schema, table_name, grantee, privilege_type FROM information_schema.role_table_grants
    WHERE grantee IN ('anon', 'authenticated', 'service_role') AND NOT (table_schema = 'public' AND table_name = 'policies')
    ORDER BY 1, 2, 3, 4`);
  const rls = await db.query(`
    SELECT n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND n.nspname IN ('public', 'storage') ORDER BY 1, 2`);
  return { policies: policies.rows, grants: grants.rows, rls: rls.rows };
}

const snapshot = async (db) => (await db.query(`SELECT to_jsonb(p) AS r FROM public.policies p ORDER BY id`)).rows;

const insertPolicy = (companyId, createdBy = ADMIN_A) => `INSERT INTO public.policies (company_id, title, created_by)
  VALUES ('${companyId}', 'Forged', '${createdBy}') RETURNING id`;

/** Direct client writes on public.policies that no client may make after 028. */
const CLIENT_WRITES = [
  ["INSERT an own-company policy", insertPolicy(COMPANY_A)],
  ["INSERT an own-company policy with forged created_by", insertPolicy(COMPANY_A, ADMIN_B)],
  ["INSERT a policy for another company", insertPolicy(COMPANY_B)],
  ["UPDATE the title", `UPDATE public.policies SET title = 'Changed' WHERE id = '${POLICY_A}' RETURNING id`],
  ["UPDATE the status", `UPDATE public.policies SET status = 'active' WHERE id = '${POLICY_A}' RETURNING id`],
  ["UPDATE created_by", `UPDATE public.policies SET created_by = '${ADMIN_B}' WHERE id = '${POLICY_A}' RETURNING id`],
  ["UPDATE company_id", `UPDATE public.policies SET company_id = '${COMPANY_B}' WHERE id = '${POLICY_A}' RETURNING id`],
  ["DELETE an own-company policy", `DELETE FROM public.policies WHERE id = '${POLICY_A}' RETURNING id`],
  ["DELETE another company's policy", `DELETE FROM public.policies WHERE id = '${POLICY_B}' RETURNING id`],
  ["TRUNCATE", `TRUNCATE public.policies CASCADE`],
];

const ACTORS = [
  ["admin A", (db, sql) => asUser(db, ADMIN_A, sql)],
  ["super admin A", (db, sql) => asUser(db, SUPER_A, sql)],
  ["admin B", (db, sql) => asUser(db, ADMIN_B, sql)],
  ["employee A", (db, sql) => asUser(db, EMPLOYEE_A, sql)],
  ["anon", (db, sql) => asAnon(db, sql)],
];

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
    result[label] = (await runAs(db, role, userId, `SELECT id FROM public.policies ORDER BY 1`)).rows.map((row) => row.id);
  }
  return result;
}

const deactivate = (db, target) => asService(db, `SELECT public.set_profile_active_state($1, $2, 'deactivate', 'left_company', $3)`, [target, SUPER_A, randomUUID()]);
const reactivate = (db, target) => asService(db, `SELECT public.set_profile_active_state($1, $2, 'reactivate', null, $3)`, [target, SUPER_A, randomUUID()]);

// ---------------------------------------------------------------------------
// Migration 028 applied
// ---------------------------------------------------------------------------

describe("migration 028 applied after 001-027", () => {
  let db;

  before(async () => {
    db = await createDatabase("028");
  });

  after(async () => {
    await db?.close();
  });

  it("applies the 001-028 chain in order with no duplicate prefix", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.ok(MIGRATIONS.includes("028_policy_write_lockdown.sql"));
    assert.deepEqual(prefixes.slice(23, 28), ["024", "025", "026", "027", "028"]);
  });

  it("leaves anon and authenticated only SELECT on policies, with no column write grants", async () => {
    for (const role of ["anon", "authenticated"]) {
      const privileges = (await db.query(`
        SELECT privilege_type FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND table_name = 'policies' AND grantee = $1 ORDER BY 1`, [role])).rows.map((row) => row.privilege_type);
      assert.deepEqual(privileges, ["SELECT"], role);
      for (const privilege of CLIENT_WRITE_PRIVILEGES) {
        const table = await db.query(`SELECT has_table_privilege($1, 'public.policies', $2) AS ok`, [role, privilege]);
        assert.equal(table.rows[0].ok, false, `${role} ${privilege}`);
      }
      for (const privilege of ["INSERT", "UPDATE", "REFERENCES"]) {
        const any = await db.query(`SELECT has_any_column_privilege($1, 'public.policies', $2) AS ok`, [role, privilege]);
        assert.equal(any.rows[0].ok, false, `${role} column ${privilege}`);
      }
    }
  });

  it("keeps every privilege for service_role", async () => {
    for (const privilege of ["SELECT", ...CLIENT_WRITE_PRIVILEGES]) {
      const result = await db.query(`SELECT has_table_privilege('service_role', 'public.policies', $1) AS ok`, [privilege]);
      assert.equal(result.rows[0].ok, true, `service_role ${privilege}`);
    }
  });

  it("leaves only the company-scoped read policy and the 022 restrictive policy on policies", async () => {
    const policies = (await db.query(`
      SELECT cmd || ':' || permissive || ':' || policyname AS p FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'policies' ORDER BY policyname`)).rows.map((row) => row.p);
    assert.deepEqual(policies, ["ALL:RESTRICTIVE:Active users only", `SELECT:PERMISSIVE:${READ_POLICY}`]);
  });

  it("leaves the read policy, the restrictive policy and everything outside policies exactly as under 027", async () => {
    const pre = await createDatabase("027", { seedData: false });
    try {
      const preState = await catalogState(pre);
      const postState = await catalogState(db);
      assert.deepEqual(postState.policies, preState.policies.filter((row) => row.policyname !== REMOVED_POLICY));
      assert.equal(postState.policies.length, preState.policies.length - 1);
      assert.deepEqual(postState.grants.filter((row) => row.grantee === "service_role"), preState.grants.filter((row) => row.grantee === "service_role"));
      assert.deepEqual(
        postState.grants.filter((row) => row.privilege_type === "SELECT"),
        preState.grants.filter((row) => row.privilege_type === "SELECT"),
      );
      assert.deepEqual(await everythingElse(db), await everythingElse(pre));
    } finally {
      await pre.close();
    }
  });

  it("keeps RLS enabled on policies", async () => {
    const result = await db.query(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.policies'::regclass`);
    assert.equal(result.rows[0].relrowsecurity, true);
  });

  it("refuses every direct client write by admins, super admins, employees and anon", async () => {
    const before = await snapshot(db);
    for (const [label, run] of ACTORS) {
      for (const [operation, sql] of CLIENT_WRITES) {
        await assert.rejects(run(db, sql), PERMISSION_DENIED, `${label}: ${operation}`);
      }
    }
    assert.deepEqual(await snapshot(db), before);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM public.policy_documents`)).rows[0].n, 1, "no cascade ran");
  });

  it("keeps same-company reads and blocks cross-company and anonymous reads", async () => {
    const seen = await visibility(db);
    assert.deepEqual(seen["employee A"], [POLICY_A]);
    assert.deepEqual(seen["admin A"], [POLICY_A]);
    assert.deepEqual(seen["super admin A"], [POLICY_A]);
    assert.deepEqual(seen["admin B"], [POLICY_B]);
    assert.deepEqual(seen["employee B"], [POLICY_B]);
    assert.deepEqual(seen.anon, []);
    assert.deepEqual((await asUser(db, ADMIN_A, `SELECT id FROM public.policies WHERE id = $1`, [POLICY_B])).rows, [], "IDOR by id");
    assert.deepEqual((await asUser(db, EMPLOYEE_B, `SELECT id FROM public.policies WHERE id = $1`, [POLICY_A])).rows, [], "IDOR by id");
  });

  it("keeps blocking deactivated admins and employees, and restores reads on reactivation", async () => {
    for (const target of [ADMIN_A2, EMPLOYEE_A]) {
      await deactivate(db, target);
    }
    try {
      for (const actor of [ADMIN_A2, EMPLOYEE_A]) {
        assert.deepEqual((await asUser(db, actor, `SELECT id FROM public.policies`)).rows, [], actor);
        await assert.rejects(asUser(db, actor, insertPolicy(COMPANY_A, actor)), PERMISSION_DENIED, `${actor}: insert`);
      }
    } finally {
      for (const target of [ADMIN_A2, EMPLOYEE_A]) {
        await reactivate(db, target);
      }
    }
    assert.deepEqual((await asUser(db, EMPLOYEE_A, `SELECT id FROM public.policies`)).rows, [{ id: POLICY_A }]);
  });

  it("keeps service-role policy creation, updates and lifecycle deletes", async () => {
    await db.exec("BEGIN");
    try {
      // The planned C3 route: company and creator come from the verified admin profile.
      const created = await asService(db, `
        INSERT INTO public.policies (company_id, title, description, status, created_by)
        VALUES ($1, 'Working at Height', 'Ladders and platforms', 'draft', $2) RETURNING id, status`, [COMPANY_A, ADMIN_A]);
      assert.equal(created.rows.length, 1);
      assert.equal(created.rows[0].status, "draft");
      const newPolicyId = created.rows[0].id;

      // Visible to its own company through the unchanged read policy, and not to company B.
      assert.equal((await asUser(db, EMPLOYEE_A, `SELECT id FROM public.policies WHERE id = $1`, [newPolicyId])).rows.length, 1);
      assert.equal((await asUser(db, ADMIN_B, `SELECT id FROM public.policies WHERE id = $1`, [newPolicyId])).rows.length, 0);

      // The upload route can attach a document to the new policy.
      const document = await asService(db, `
        INSERT INTO public.policy_documents (policy_id, company_id, file_name, storage_path)
        VALUES ($1, $2, 'height.pdf', $3) RETURNING id`, [newPolicyId, COMPANY_A, `${COMPANY_A}/${newPolicyId}/height.pdf`]);
      assert.equal(document.rows.length, 1);

      assert.equal((await asService(db, `UPDATE public.policies SET status = 'active' WHERE id = $1 RETURNING id`, [newPolicyId])).rows.length, 1);

      // Foreign-key behaviour is unchanged: deleting the policy still cascades to its documents.
      assert.equal((await asService(db, `DELETE FROM public.policies WHERE id = $1 RETURNING id`, [newPolicyId])).rows.length, 1);
      assert.equal((await db.query(`SELECT count(*)::int AS n FROM public.policy_documents WHERE policy_id = $1`, [newPolicyId])).rows[0].n, 0);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  it("accepts the C3 service's exact policy and audit inserts as the service role, and refuses them from clients", async () => {
    // Mirrors services/admin/policy-management.service.ts createCompanyPolicy.
    const policyInsert = `INSERT INTO public.policies (company_id, created_by, title, description, status)
      VALUES ($1, $2, $3, $4, 'draft') RETURNING id, title, description, status, created_at`;
    const auditInsert = `INSERT INTO public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
      VALUES ($1, $2, 'Policy Created', 'policy', $3, $4::jsonb) RETURNING id`;
    await db.exec("BEGIN");
    try {
      const created = await asService(db, policyInsert, [COMPANY_A, ADMIN_A, "Lifting Operations", null]);
      assert.equal(created.rows.length, 1);
      assert.equal(created.rows[0].status, "draft");
      const policyId = created.rows[0].id;
      const audit = await asService(db, auditInsert, [COMPANY_A, ADMIN_A, policyId, JSON.stringify({ policyId, companyId: COMPANY_A, createdBy: ADMIN_A })]);
      assert.equal(audit.rows.length, 1);
      assert.deepEqual((await asUser(db, ADMIN_A, `SELECT id FROM public.policies WHERE id = $1`, [policyId])).rows, [{ id: policyId }]);
    } finally {
      await db.exec("ROLLBACK");
    }
    for (const actor of [ADMIN_A, SUPER_A]) {
      await assert.rejects(asUser(db, actor, policyInsert, [COMPANY_A, actor, "Direct", null]), PERMISSION_DENIED, actor);
    }
  });

  it("still enforces the policies table constraints for the service role", async () => {
    await assert.rejects(asService(db, `INSERT INTO public.policies (company_id, title, status) VALUES ($1, 'Bad', 'published')`, [COMPANY_A]), /check constraint/);
    await assert.rejects(asService(db, `INSERT INTO public.policies (company_id) VALUES ($1)`, [COMPANY_A]), /not-null|null value/);
    await assert.rejects(asService(db, `INSERT INTO public.policies (company_id, title) VALUES ($1, 'Orphan')`, [randomUUID()]), /foreign key/);
  });

  it("is idempotent: reapplying 028 changes nothing", async () => {
    const before = await catalogState(db);
    await applyMigration(db, "028");
    assert.deepEqual(await catalogState(db), before);
  });
});

// ---------------------------------------------------------------------------
// Preconditions
// ---------------------------------------------------------------------------

describe("migration 028 preconditions", () => {
  it("refuses to apply when the read policy it relies on is missing, changing nothing", async () => {
    const db = await createDatabase("027", { seedData: false });
    try {
      await db.exec(`DROP POLICY "${READ_POLICY}" ON public.policies`);
      const before = await catalogState(db);
      await assert.rejects(applyMigration(db, "028"), /migration_028_refused: policies read policy from migration 002 is missing/);
      assert.deepEqual(await catalogState(db), before, "nothing was dropped or revoked");
    } finally {
      await db.close();
    }
  });

  it("refuses to apply when the restrictive active-user policy is missing, changing nothing", async () => {
    const db = await createDatabase("027", { seedData: false });
    try {
      await db.exec(`DROP POLICY "Active users only" ON public.policies`);
      const before = await catalogState(db);
      await assert.rejects(applyMigration(db, "028"), /migration_028_refused: policies restrictive active-user policy from migration 022 is missing/);
      assert.deepEqual(await catalogState(db), before, "nothing was dropped or revoked");
    } finally {
      await db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Read access is identical before and after 028, and the direct-write gap was open before
// ---------------------------------------------------------------------------

describe("policies read access under 028 matches 001-027", () => {
  let before027;
  let after028;

  before(async () => {
    before027 = await createDatabase("027");
    after028 = await createDatabase("028");
  });

  after(async () => {
    await before027?.close();
    await after028?.close();
  });

  it("shows every viewer exactly the same policies", async () => {
    assert.deepEqual(await visibility(after028), await visibility(before027));
  });

  it("confirms the direct-write gap 028 closes was open under 027, with company isolation holding", async () => {
    await before027.exec("BEGIN");
    try {
      assert.equal((await asUser(before027, ADMIN_A, insertPolicy(COMPANY_A, ADMIN_B))).rows.length, 1, "forged created_by");
      assert.equal((await asUser(before027, SUPER_A, `UPDATE public.policies SET status = 'archived' WHERE id = '${POLICY_A}' RETURNING id`)).rows.length, 1, "status change");
      assert.equal((await asUser(before027, ADMIN_A, `DELETE FROM public.policies WHERE id = '${POLICY_A}' RETURNING id`)).rows.length, 1, "delete");
      assert.equal((await before027.query(`SELECT count(*)::int AS n FROM public.policy_documents`)).rows[0].n, 0, "delete cascaded");
    } finally {
      await before027.exec("ROLLBACK");
    }
    // Company isolation held even then. (Outside the transaction: a rejected statement aborts it.)
    const before = await snapshot(before027);
    await assert.rejects(asUser(before027, ADMIN_A, insertPolicy(COMPANY_B)), /row-level security/);
    assert.equal((await asUser(before027, ADMIN_A, `DELETE FROM public.policies WHERE id = '${POLICY_B}' RETURNING id`)).rows.length, 0);
    await assert.rejects(asUser(before027, EMPLOYEE_A, insertPolicy(COMPANY_A, EMPLOYEE_A)), /row-level security/);
    assert.deepEqual(await snapshot(before027), before);
  });
});

// ---------------------------------------------------------------------------
// Rollback and reapplication
// ---------------------------------------------------------------------------

describe("rollback 028, reapplication and rollback order", () => {
  let reference027;
  let reference028;
  let db;

  before(async () => {
    const pre = await createDatabase("027", { seedData: false });
    reference027 = await catalogState(pre);
    await pre.close();
    const post = await createDatabase("028", { seedData: false });
    reference028 = await catalogState(post);
    await post.close();
    db = await createDatabase("028");
  });

  after(async () => {
    await db?.close();
  });

  it("refuses to run on a database where 028 is not applied, changing nothing", async () => {
    const pre = await createDatabase("027", { seedData: false });
    try {
      await assert.rejects(runRollback(pre, "028"), /rollback_028_refused: migration 028 is not applied/);
      assert.deepEqual(await catalogState(pre), reference027);
    } finally {
      await pre.close();
    }
  });

  it("refuses to run when the read policies are not in the expected state", async () => {
    const broken = await createDatabase("028", { seedData: false });
    try {
      await broken.exec(`DROP POLICY "${READ_POLICY}" ON public.policies`);
      const before = await catalogState(broken);
      await assert.rejects(runRollback(broken, "028"), /rollback_028_refused: policies read policies are not in the expected state/);
      assert.deepEqual(await catalogState(broken), before);
    } finally {
      await broken.close();
    }
  });

  it("restores exactly the 001-027 grants and policies, reopening direct writes", async () => {
    assert.notDeepEqual(reference028, reference027);
    await runRollback(db, "028");
    assert.deepEqual(await catalogState(db), reference027);

    const restored = await db.query(`SELECT qual, with_check, cmd, roles::text AS roles FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'policies' AND policyname = $1`, [REMOVED_POLICY]);
    assert.equal(restored.rows.length, 1);
    assert.equal(restored.rows[0].cmd, "ALL");
    assert.equal(restored.rows[0].qual, restored.rows[0].with_check);

    await db.exec("BEGIN");
    try {
      assert.equal((await asUser(db, ADMIN_A, insertPolicy(COMPANY_A))).rows.length, 1);
    } finally {
      await db.exec("ROLLBACK");
    }
    // Company isolation is restored with it. (Outside the transaction: a rejected statement aborts it.)
    await assert.rejects(asUser(db, ADMIN_A, insertPolicy(COMPANY_B)), /row-level security/);
  });

  it("refuses a second rollback", async () => {
    await assert.rejects(runRollback(db, "028"), /rollback_028_refused: migration 028 is not applied/);
    assert.deepEqual(await catalogState(db), reference027);
  });

  it("reapplies 028 to the same grants and policies as a fresh 001-028 database", async () => {
    await applyMigration(db, "028");
    assert.deepEqual(await catalogState(db), reference028);
    await assert.rejects(asUser(db, ADMIN_A, insertPolicy(COMPANY_A)), PERMISSION_DENIED);
  });

  it("rolls back 028 and then 027 in order, leaving policies at the 027 state", async () => {
    await runRollback(db, "028");
    assert.deepEqual(await catalogState(db), reference027);
    await runRollback(db, "027");
    // 027's rollback only touches storage read policies.
    assert.deepEqual(await catalogState(db), reference027);
  });
});
