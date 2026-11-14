// Tests for migration 033 (cost qualification for AI usage records) and its rollback.
// Applies the real migration files 001-033 and the real 033 (and 032) rollbacks to an in-process
// Postgres (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never
// connects to a Supabase project or any other database, and writes nothing to disk.
// Run: node --test supabase/tests/ai-usage-cost-qualifier.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_033 = "033_ai_usage_cost_qualifier.sql";
const ROLLBACK_033 = "033_ai_usage_cost_qualifier.rollback.sql";
const ROLLBACK_032 = "032_ai_usage_cost_basis.rollback.sql";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const USER = "a0000000-0000-4000-8000-00000000000a";
const POLICY = "b0000000-0000-4000-8000-00000000000a";

const UNPRICED_REASONS = [
  "unknown_model", "invalid_usage", "invalid_rate", "missing_cached_rate",
  "estimated_tokens", "incomplete_usage", "unsupported_cache_writes", "missing_cache_write_data",
];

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
const migration033 = () => readFileSync(new URL(MIGRATION_033, MIGRATIONS_DIR), "utf8");
const rollback = (name) => readFileSync(new URL(name, ROLLBACKS_DIR), "utf8");

/** Applies migrations 001..through; `beforeLast` runs just before the last one (e.g. to seed rows). */
async function createDatabase(through = "033", { beforeLast = async () => {} } = {}) {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  const names = MIGRATIONS.filter((file) => file.slice(0, 3) <= through);
  for (const [index, name] of names.entries()) {
    if (index === names.length - 1) {
      await db.exec(`
        INSERT INTO auth.users (id, email) VALUES ('${USER}', 'admin@example.test');
        INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${USER}', '${COMPANY}', 'admin@example.test', 'A', 'Admin', 'admin');
        INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY}', '${COMPANY}', 'Policy');
      `);
      await beforeLast(db);
    }
    await db.exec(migrationSql(name));
  }
  return db;
}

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
const security = async (db) => ({
  acl: (await db.query(`SELECT relacl::text AS acl, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.ai_usage_records'::regclass`)).rows,
  policies: (await db.query(`SELECT policyname, permissive, roles::text, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ai_usage_records' ORDER BY policyname`)).rows,
  indexes: (await db.query(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'ai_usage_records' ORDER BY indexname`)).rows,
});

// ---------------------------------------------------------------------------------------------

describe("migration 033: files", () => {
  it("follows migration 032, with a rollback", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.deepEqual(prefixes, [...prefixes].sort());
    assert.ok(MIGRATIONS.includes(MIGRATION_033));
    assert.equal(prefixes.indexOf("033"), prefixes.indexOf("032") + 1);
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_033));
  });
});

describe("migration 033: existing data and schema", () => {
  it("keeps every existing (legacy) row exactly, with no qualifier", async () => {
    let before;
    const db = await createDatabase("033", {
      beforeLast: async (d) => {
        await insertUsage(d, { estimated_cost: 0.00195 });
        await insertUsage(d, { operation: "generate_content", estimated_cost: 12.345678 });
        await insertUsage(d); // a pre-2D writer after 032: legacy, default cost 0
        before = await rowsOf(d);
      },
    });
    const after = await rowsOf(db);
    assert.equal(after.length, 3);
    assert.deepEqual(after.map((row) => without(row, ["cost_qualifier"])), before);
    assert.ok(after.every((row) => row.cost_qualifier === null && row.cost_basis === "legacy_flat_rate"));
  });

  it("adds a nullable text cost_qualifier without a default; other columns unchanged", async () => {
    let beforeColumns;
    const db = await createDatabase("033", { beforeLast: async (d) => { beforeColumns = await columns(d); } });
    const after = await columns(db);
    assert.deepEqual(after.find((column) => column.name === "cost_qualifier"), { name: "cost_qualifier", type: "text", not_null: false, default: null });
    assert.deepEqual(after.filter((column) => column.name !== "cost_qualifier"), beforeColumns);
  });

  it("keeps migration 032's constraints and adds exactly one", async () => {
    let beforeConstraints;
    const db = await createDatabase("033", { beforeLast: async (d) => { beforeConstraints = await constraints(d); } });
    const after = await constraints(db);
    assert.deepEqual(after.filter((c) => c.name !== "ai_usage_records_cost_qualifier_check"), beforeConstraints);
    assert.equal(after.length, beforeConstraints.length + 1);
  });

  it("leaves privileges, RLS, policies and indexes unchanged", async () => {
    let beforeSecurity;
    const db = await createDatabase("033", { beforeLast: async (d) => { beforeSecurity = await security(d); } });
    assert.deepEqual(await security(db), beforeSecurity);
  });

  it("refuses (changing nothing) when rows written by Stage 2D code already exist", async () => {
    let beforeRows;
    const applied = [];
    await assert.rejects(createDatabase("033", {
      beforeLast: async (d) => {
        await insertUsage(d, { cost_basis: "unpriced", estimated_cost: null, pricing_version: "2026-11-13.unverified" });
        beforeRows = await rowsOf(d);
        applied.push(d);
      },
    }), /migration_033_refused: rate_card or unpriced rows exist/);
    const db = applied[0];
    assert.deepEqual(await rowsOf(db), beforeRows);
    assert.ok(!(await columns(db)).some((column) => column.name === "cost_qualifier"));
  });

  it("refuses to run twice or before migration 032", async () => {
    const applied = await createDatabase("033");
    await assert.rejects(applied.exec(migration033()), /migration_033_refused: ai_usage_records.cost_qualifier already exists/);
    const early = await createDatabase("031");
    await assert.rejects(early.exec(migration033()), /migration_033_refused: migration 032 is not applied/);
  });
});

describe("migration 033: constraints", () => {
  it("accepts a legacy row without a qualifier, both rate-card qualifiers and every unpriced reason", async () => {
    const db = await createDatabase("033");
    await insertUsage(db); // a pre-2D writer: legacy, no qualifier
    await insertUsage(db, { cost_basis: "rate_card", estimated_cost: 0.0042, pricing_version: "v1", cost_qualifier: "exact" });
    await insertUsage(db, { cost_basis: "rate_card", estimated_cost: 0.0042, pricing_version: "v1", cost_qualifier: "upper_bound" });
    for (const reason of UNPRICED_REASONS) {
      await insertUsage(db, { cost_basis: "unpriced", estimated_cost: null, pricing_version: "2026-11-13.unverified", cost_qualifier: reason });
    }
    const rows = await rowsOf(db);
    assert.equal(rows.length, 3 + UNPRICED_REASONS.length);
    assert.deepEqual(rows.filter((row) => row.cost_basis === "unpriced").map((row) => [row.cost_qualifier, row.estimated_cost]), UNPRICED_REASONS.map((reason) => [reason, null]));
  });

  const invalid = [
    ["a legacy row with a qualifier", { cost_qualifier: "exact" }],
    ["a rate-card row without a qualifier (a Stage 2D writer)", { cost_basis: "rate_card", estimated_cost: 0.1, pricing_version: "v1" }],
    ["a rate-card row with an unpriced reason", { cost_basis: "rate_card", estimated_cost: 0.1, pricing_version: "v1", cost_qualifier: "unknown_model" }],
    ["an unpriced row without a reason (a Stage 2D writer)", { cost_basis: "unpriced", estimated_cost: null }],
    ["an unpriced row qualified as exact", { cost_basis: "unpriced", estimated_cost: null, cost_qualifier: "exact" }],
    ["an unknown qualifier", { cost_basis: "unpriced", estimated_cost: null, cost_qualifier: "guessed" }],
  ];
  for (const [label, columns] of invalid) {
    it(`rejects ${label}`, async () => {
      const db = await createDatabase("033");
      await assert.rejects(insertUsage(db, columns), /ai_usage_records_cost_qualifier_check/);
    });
  }

  it("still enforces migration 032: an unpriced row cannot carry a cost, whatever its qualifier", async () => {
    const db = await createDatabase("033");
    await assert.rejects(insertUsage(db, { cost_basis: "unpriced", estimated_cost: 0, cost_qualifier: "estimated_tokens" }), /ai_usage_records_cost_matches_basis_check/);
  });
});

describe("migration 033: rollback", () => {
  it("restores the post-032 schema and keeps every row when no cost is an upper bound", async () => {
    let beforeColumns, beforeConstraints, beforeSecurity;
    const db = await createDatabase("033", {
      beforeLast: async (d) => {
        await insertUsage(d, { estimated_cost: 0.25 });
        beforeColumns = await columns(d);
        beforeConstraints = await constraints(d);
        beforeSecurity = await security(d);
      },
    });
    await insertUsage(db, { cost_basis: "rate_card", estimated_cost: 0.0042, pricing_version: "v1", cost_qualifier: "exact" });
    await insertUsage(db, { cost_basis: "unpriced", estimated_cost: null, pricing_version: "v1", cost_qualifier: "incomplete_usage" });
    const beforeRollback = await rowsOf(db);

    await db.exec(rollback(ROLLBACK_033));

    assert.deepEqual(await columns(db), beforeColumns);
    assert.deepEqual(await constraints(db), beforeConstraints);
    assert.deepEqual(await security(db), beforeSecurity);
    assert.deepEqual(await rowsOf(db), beforeRollback.map((row) => without(row, ["cost_qualifier"])));
  });

  it("refuses, changing nothing, while an upper-bound cost exists", async () => {
    const db = await createDatabase("033");
    await insertUsage(db, { cost_basis: "rate_card", estimated_cost: 0.0042, pricing_version: "v1", cost_qualifier: "upper_bound" });
    const before = { rows: await rowsOf(db), columns: await columns(db), constraints: await constraints(db) };
    await assert.rejects(db.exec(rollback(ROLLBACK_033)), /rollback_033_refused: upper_bound rate-card rows exist/);
    await db.exec("ROLLBACK");
    assert.deepEqual({ rows: await rowsOf(db), columns: await columns(db), constraints: await constraints(db) }, before);
  });

  it("refuses when migration 033 is not applied", async () => {
    const db = await createDatabase("032");
    await assert.rejects(db.exec(rollback(ROLLBACK_033)), /rollback_033_refused: migration 033 is not applied/);
  });

  it("chains with the 032 rollback back to the pre-032 schema (legacy and exact rate-card rows only)", async () => {
    let pre032;
    const db = new PGlite();
    await db.exec(SUPABASE_STUB);
    const names = MIGRATIONS.filter((file) => file.slice(0, 3) <= "033");
    for (const name of names) {
      if (name.startsWith("032_")) {
        await db.exec(`
          INSERT INTO auth.users (id, email) VALUES ('${USER}', 'admin@example.test');
          INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A');
          INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${USER}', '${COMPANY}', 'admin@example.test', 'A', 'Admin', 'admin');
          INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY}', '${COMPANY}', 'Policy');
        `);
        await insertUsage(db, { estimated_cost: 0.5 });
        pre032 = { columns: await columns(db), constraints: await constraints(db) };
      }
      await db.exec(migrationSql(name));
    }
    await insertUsage(db, { cost_basis: "rate_card", estimated_cost: 0.0042, pricing_version: "v1", cost_qualifier: "exact" });

    await db.exec(rollback(ROLLBACK_033));
    await db.exec(rollback(ROLLBACK_032));

    assert.deepEqual({ columns: await columns(db), constraints: await constraints(db) }, pre032);
    assert.deepEqual((await rowsOf(db)).map((row) => row.estimated_cost), [0.5, 0.0042]);
  });
});
