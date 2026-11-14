// Tests for migration 032 (model-aware AI usage cost accounting) and its rollback.
// Applies the real migration files 001-032 and the real 032 rollback to an in-process Postgres
// (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never connects
// to a Supabase project or any other database, and writes nothing to disk.
// Run: node --test supabase/tests/ai-usage-cost-basis.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_032 = "032_ai_usage_cost_basis.sql";
const ROLLBACK_032 = "032_ai_usage_cost_basis.rollback.sql";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const USER = "a0000000-0000-4000-8000-00000000000a";
const POLICY = "b0000000-0000-4000-8000-00000000000a";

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
const migration032 = () => readFileSync(new URL(MIGRATION_032, MIGRATIONS_DIR), "utf8");
const rollback032 = () => readFileSync(new URL(ROLLBACK_032, ROLLBACKS_DIR), "utf8");

/** Applies migrations 001..through; `beforeLast` runs just before the last one (e.g. to seed rows). */
async function createDatabase(through = "032", { beforeLast = async () => {} } = {}) {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  const names = MIGRATIONS.filter((file) => file.slice(0, 3) <= through);
  for (const [index, name] of names.entries()) {
    if (index === names.length - 1) {
      await seed(db);
      await beforeLast(db);
    }
    await db.exec(migrationSql(name));
  }
  return db;
}

async function seed(db) {
  await db.exec(`
    INSERT INTO auth.users (id, email) VALUES ('${USER}', 'admin@example.test');
    INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A');
    INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${USER}', '${COMPANY}', 'admin@example.test', 'A', 'Admin', 'admin');
    INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY}', '${COMPANY}', 'Policy');
  `);
}

/** Inserts a usage row with only the given columns set (others take their defaults). */
async function insertUsage(db, columns = {}) {
  const row = { id: randomUUID(), company_id: COMPANY, user_id: USER, policy_id: POLICY, operation: "generate_content:provider_reported", model: "gpt-test", input_tokens: 1000, output_tokens: 500, ...columns };
  const names = Object.keys(row);
  await db.query(`INSERT INTO public.ai_usage_records (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
  return row.id;
}
const rowsOf = async (db) => (await db.query(`SELECT to_jsonb(r) AS r FROM public.ai_usage_records r ORDER BY created_at, id`)).rows.map((row) => row.r);
const without = (row, keys) => Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)));

const columns = async (db) => (await db.query(`
  SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
         pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS "default"
  FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = 'public.ai_usage_records'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`)).rows;
const constraints = async (db) => (await db.query(`
  SELECT conname AS name, contype AS type, pg_catalog.pg_get_constraintdef(oid) AS definition
  FROM pg_catalog.pg_constraint WHERE conrelid = 'public.ai_usage_records'::regclass ORDER BY conname`)).rows;
/** Privileges, RLS and policies of the table: must be identical before 032, after it and after the rollback. */
const security = async (db) => ({
  acl: (await db.query(`SELECT relacl::text AS acl, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.ai_usage_records'::regclass`)).rows,
  policies: (await db.query(`SELECT policyname, permissive, roles::text, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ai_usage_records' ORDER BY policyname`)).rows,
  indexes: (await db.query(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'ai_usage_records' ORDER BY indexname`)).rows,
});

async function rejects(db, sql, params, pattern) {
  await assert.rejects(db.query(sql, params), pattern);
}

// ---------------------------------------------------------------------------------------------

describe("migration 032: files", () => {
  it("is the next migration, with a rollback", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.deepEqual(prefixes, [...prefixes].sort());
    assert.ok(MIGRATIONS.includes(MIGRATION_032));
    assert.equal(prefixes.indexOf("032"), prefixes.indexOf("031") + 1);
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_032));
  });
});

describe("migration 032: existing data and schema", () => {
  it("keeps every existing row exactly, marking it legacy_flat_rate with no pricing version", async () => {
    let before;
    const db = await createDatabase("032", {
      beforeLast: async (d) => {
        await insertUsage(d, { estimated_cost: 0.00195 });
        await insertUsage(d, { operation: "generate_content", estimated_cost: 0 });
        await insertUsage(d, { operation: "generate_content_failed:provider_reported", estimated_cost: 12.345678 });
        await insertUsage(d); // legacy default cost 0
        before = await rowsOf(d);
      },
    });
    const after = await rowsOf(db);
    assert.equal(after.length, 4);
    assert.deepEqual(after.map((row) => without(row, ["cost_basis", "pricing_version"])), before);
    for (const row of after) {
      assert.equal(row.cost_basis, "legacy_flat_rate");
      assert.equal(row.pricing_version, null);
      assert.notEqual(row.estimated_cost, null);
    }
  });

  it("adds cost_basis (NOT NULL, default legacy_flat_rate) and pricing_version, and makes estimated_cost nullable", async () => {
    let beforeColumns;
    const db = await createDatabase("032", { beforeLast: async (d) => { beforeColumns = await columns(d); } });
    const after = await columns(db);
    const byName = Object.fromEntries(after.map((column) => [column.name, column]));
    assert.deepEqual(byName.estimated_cost, { name: "estimated_cost", type: "numeric", not_null: false, default: "0" });
    assert.deepEqual(byName.cost_basis, { name: "cost_basis", type: "text", not_null: true, default: "'legacy_flat_rate'::text" });
    assert.deepEqual(byName.pricing_version, { name: "pricing_version", type: "text", not_null: false, default: null });
    // Every other column is unchanged.
    const unchanged = (list) => list.filter((column) => !["estimated_cost", "cost_basis", "pricing_version"].includes(column.name));
    assert.deepEqual(unchanged(after), unchanged(beforeColumns));
  });

  it("leaves privileges, RLS, policies and indexes unchanged", async () => {
    let beforeSecurity;
    const db = await createDatabase("032", { beforeLast: async (d) => { beforeSecurity = await security(d); } });
    assert.deepEqual(await security(db), beforeSecurity);
  });

  it("still refuses client writes and allows service_role to write the new columns", async () => {
    const db = await createDatabase("032");
    await db.exec("SET ROLE authenticated");
    await assert.rejects(insertUsage(db, { cost_basis: "unpriced", estimated_cost: null }), /permission denied/);
    await db.exec("RESET ROLE");
    await db.exec("SET ROLE service_role");
    await insertUsage(db, { cost_basis: "unpriced", estimated_cost: null, pricing_version: "2026-11-13.unverified" });
    await db.exec("RESET ROLE");
    assert.equal((await rowsOf(db)).length, 1);
  });

  it("refuses to run twice or before migration 031", async () => {
    const applied = await createDatabase("032");
    await assert.rejects(applied.exec(migration032()), /migration_032_refused: ai_usage_records.cost_basis or pricing_version already exists/);
    const early = await createDatabase("030");
    await assert.rejects(early.exec(migration032()), /migration_032_refused: migration 031 is not applied/);
  });
});

describe("migration 032: constraints", () => {
  it("accepts the three legitimate shapes", async () => {
    const db = await createDatabase("032");
    await insertUsage(db, { cost_basis: "rate_card", estimated_cost: 0.0042, pricing_version: "2026-12-01.1" });
    await insertUsage(db, { cost_basis: "rate_card", estimated_cost: 0, pricing_version: "v1" });
    await insertUsage(db, { cost_basis: "unpriced", estimated_cost: null, pricing_version: "2026-11-13.unverified" });
    await insertUsage(db, { cost_basis: "unpriced", estimated_cost: null });
    await insertUsage(db, { cost_basis: "legacy_flat_rate", estimated_cost: 0.5 });
    await insertUsage(db); // a writer that does not know about 032: legacy flat rate, default cost 0
    const rows = await rowsOf(db);
    assert.deepEqual(rows.map((row) => [row.cost_basis, row.estimated_cost, row.pricing_version]), [
      ["rate_card", 0.0042, "2026-12-01.1"],
      ["rate_card", 0, "v1"],
      ["unpriced", null, "2026-11-13.unverified"],
      ["unpriced", null, null],
      ["legacy_flat_rate", 0.5, null],
      ["legacy_flat_rate", 0, null],
    ]);
  });

  it("keeps a NULL cost NULL (never zero)", async () => {
    const db = await createDatabase("032");
    const id = await insertUsage(db, { cost_basis: "unpriced", estimated_cost: null });
    const row = (await db.query(`SELECT estimated_cost, estimated_cost IS NULL AS is_null FROM public.ai_usage_records WHERE id = $1`, [id])).rows[0];
    assert.deepEqual(row, { estimated_cost: null, is_null: true });
  });

  const insertSql = `INSERT INTO public.ai_usage_records (company_id, user_id, policy_id, operation, model, input_tokens, output_tokens, estimated_cost, cost_basis, pricing_version)
                     VALUES ('${COMPANY}', '${USER}', '${POLICY}', 'generate_content:provider_reported', 'gpt-test', 1, 1, $1, $2, $3)`;
  const invalid = [
    ["an unknown cost basis", [0.1, "guessed", null], /ai_usage_records_cost_basis_check/],
    ["an explicit NULL cost basis", [0.1, null, null], /null value in column "cost_basis"/],
    ["an unpriced row with a cost", [0, "unpriced", null], /ai_usage_records_cost_matches_basis_check/],
    ["a rate-card row without a cost", [null, "rate_card", "v1"], /ai_usage_records_cost_matches_basis_check/],
    ["a rate-card row without a pricing version", [0.1, "rate_card", null], /ai_usage_records_cost_matches_basis_check/],
    ["a rate-card row with a negative cost", [-0.1, "rate_card", "v1"], /ai_usage_records_cost_matches_basis_check/],
    ["a legacy row without a cost", [null, "legacy_flat_rate", null], /ai_usage_records_cost_matches_basis_check/],
    ["a legacy row with a pricing version", [0.1, "legacy_flat_rate", "v1"], /ai_usage_records_cost_matches_basis_check/],
    ["a malformed pricing version", [null, "unpriced", "v 1; drop table"], /ai_usage_records_pricing_version_check/],
    ["an over-long pricing version", [null, "unpriced", "v".repeat(65)], /ai_usage_records_pricing_version_check/],
  ];
  for (const [label, params, pattern] of invalid) {
    it(`rejects ${label}`, async () => {
      const db = await createDatabase("032");
      await rejects(db, insertSql, params, pattern);
    });
  }

  it("rejects an unpriced row that relies on the legacy default cost of 0", async () => {
    const db = await createDatabase("032");
    await assert.rejects(insertUsage(db, { cost_basis: "unpriced" }), /ai_usage_records_cost_matches_basis_check/);
  });
});

describe("migration 032: rollback", () => {
  it("restores the pre-032 schema and keeps every row and cost when all rows are priced", async () => {
    let beforeColumns, beforeConstraints, beforeSecurity;
    const db = await createDatabase("032", {
      beforeLast: async (d) => {
        await insertUsage(d, { estimated_cost: 0.25 });
        beforeColumns = await columns(d);
        beforeConstraints = await constraints(d);
        beforeSecurity = await security(d);
      },
    });
    await insertUsage(db, { cost_basis: "rate_card", estimated_cost: 0.0042, pricing_version: "v1" });
    const beforeRollback = await rowsOf(db);

    await db.exec(rollback032());

    assert.deepEqual(await columns(db), beforeColumns);
    assert.deepEqual(await constraints(db), beforeConstraints);
    assert.deepEqual(await security(db), beforeSecurity);
    assert.deepEqual(await rowsOf(db), beforeRollback.map((row) => without(row, ["cost_basis", "pricing_version"])));
    // And 032 applies again cleanly afterwards.
    await db.exec(migration032());
    assert.ok((await rowsOf(db)).every((row) => row.cost_basis === "legacy_flat_rate"));
  });

  it("refuses, changing nothing, while an unpriced row exists", async () => {
    const db = await createDatabase("032");
    await insertUsage(db, { cost_basis: "unpriced", estimated_cost: null });
    const before = { rows: await rowsOf(db), columns: await columns(db), constraints: await constraints(db) };
    await assert.rejects(db.exec(rollback032()), /rollback_032_refused: unpriced usage rows/);
    await db.exec("ROLLBACK");
    assert.deepEqual({ rows: await rowsOf(db), columns: await columns(db), constraints: await constraints(db) }, before);
  });

  it("refuses when migration 032 is not applied", async () => {
    const db = await createDatabase("031");
    await assert.rejects(db.exec(rollback032()), /rollback_032_refused: migration 032 is not \(fully\) applied/);
  });
});

// Stage 2D.3.1: the 032 rollback must not run while migration 033 is applied. Dropping cost_basis
// would silently drop 033's constraint and leave cost_qualifier behind, unconstrained.
describe("migration 032 rollback: ordering with migration 033", () => {
  const migration033 = () => readFileSync(new URL("033_ai_usage_cost_qualifier.sql", MIGRATIONS_DIR), "utf8");
  const rollback033 = () => readFileSync(new URL("033_ai_usage_cost_qualifier.rollback.sql", ROLLBACKS_DIR), "utf8");

  /** 001-032 with a legacy row seeded before 032, then 033, then a priced (exact) row. */
  async function createPost033Database() {
    let pre032;
    const db = await createDatabase("032", {
      beforeLast: async (d) => {
        await insertUsage(d, { estimated_cost: 0.25 });
        pre032 = { columns: await columns(d), constraints: await constraints(d), security: await security(d) };
      },
    });
    await db.exec(migration033());
    await insertUsage(db, { cost_basis: "rate_card", estimated_cost: 0.0042, pricing_version: "v1", cost_qualifier: "exact" });
    return { db, pre032 };
  }

  it("refuses out of order (033 still applied), changing nothing", async () => {
    const { db } = await createPost033Database();
    const before = { rows: await rowsOf(db), columns: await columns(db), constraints: await constraints(db), security: await security(db) };

    await assert.rejects(db.exec(rollback032()), /rollback_032_refused: migration 033 is still applied \(ai_usage_records.cost_qualifier exists\)\. Roll back 033 first\./);
    await db.exec("ROLLBACK");

    const after = { rows: await rowsOf(db), columns: await columns(db), constraints: await constraints(db), security: await security(db) };
    assert.deepEqual(after, before);
    const names = after.columns.map((column) => column.name);
    for (const name of ["cost_basis", "pricing_version", "cost_qualifier"]) assert.ok(names.includes(name), `${name} must remain`);
    assert.deepEqual(after.constraints.filter((c) => c.type === "c").map((c) => c.name), [
      "ai_usage_records_cost_basis_check",
      "ai_usage_records_cost_matches_basis_check",
      "ai_usage_records_cost_qualifier_check",
      "ai_usage_records_pricing_version_check",
    ]);
    assert.deepEqual(after.rows.map((row) => [row.cost_basis, row.estimated_cost, row.cost_qualifier]), [
      ["legacy_flat_rate", 0.25, null],
      ["rate_card", 0.0042, "exact"],
    ]);
  });

  it("restores the pre-032 schema in the correct order: roll back 033, then 032", async () => {
    const { db, pre032 } = await createPost033Database();

    await db.exec(rollback033());
    await db.exec(rollback032());

    assert.deepEqual({ columns: await columns(db), constraints: await constraints(db), security: await security(db) }, pre032);
    assert.deepEqual((await rowsOf(db)).map((row) => row.estimated_cost), [0.25, 0.0042]);
  });
});
