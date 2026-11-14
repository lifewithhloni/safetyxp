// Tests for migration 031 (atomic claim for a manual policy document extraction retry) and its rollback.
// Applies the real migration files 001-031 and the real 031 rollback to an in-process Postgres
// (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never connects
// to a Supabase project or any other database, and writes nothing to disk.
// Run: node --test supabase/tests/policy-document-retry-claim.test.mjs (Jest runs it through the .ts wrapper)
//
// Times are set relative to the database clock (now()); boundary cases run inside one transaction so
// that now() is the same instant for the setup and the claim. No sleeps.
// What PGlite cannot establish: two truly concurrent sessions (it has one connection, so concurrent
// calls are serialised) and MAINTAIN (PGlite is PostgreSQL 16.4). The claim's concurrency rests on
// PostgreSQL's row lock and READ COMMITTED re-check of a single UPDATE, asserted statically below; a
// two-session test belongs to the local apply gate on PostgreSQL 17.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_031 = "031_policy_document_retry_claim.sql";
const ROLLBACK_031 = "031_policy_document_retry_claim.rollback.sql";
const CLAIM = "public.claim_policy_document_extraction(uuid, uuid, uuid)";

const COMPANY_A = "c0000000-0000-4000-8000-00000000000a";
const COMPANY_B = "c0000000-0000-4000-8000-00000000000b";
const POLICY_A = "b0000000-0000-4000-8000-00000000000a";
const POLICY_A2 = "b0000000-0000-4000-8000-0000000000a2";
const POLICY_B = "b0000000-0000-4000-8000-00000000000b";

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
const migration031 = () => readFileSync(new URL(MIGRATION_031, MIGRATIONS_DIR), "utf8");
const rollback031 = () => readFileSync(new URL(ROLLBACK_031, ROLLBACKS_DIR), "utf8");

/** Applies migrations 001..through (inclusive); `beforeLast` runs just before the last one. */
async function createDatabase(through = "031", { seedData = true, beforeLast = async () => {} } = {}) {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  const names = MIGRATIONS.filter((file) => file.slice(0, 3) <= through);
  for (const [index, name] of names.entries()) {
    if (index === names.length - 1) await beforeLast(db);
    await db.exec(migrationSql(name));
  }
  if (seedData) await seed(db);
  return db;
}

async function seed(db) {
  await db.exec(`
    INSERT INTO public.companies (id, name) VALUES ('${COMPANY_A}', 'A'), ('${COMPANY_B}', 'B');
    INSERT INTO public.policies (id, company_id, title) VALUES
      ('${POLICY_A}', '${COMPANY_A}', 'A'), ('${POLICY_A2}', '${COMPANY_A}', 'A2'), ('${POLICY_B}', '${COMPANY_B}', 'B');
  `);
}

async function runRollback(db) {
  try {
    await db.exec(rollback031());
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
}

/** Runs a query as an API role, the way PostgREST does, then restores the superuser session. */
async function runAs(db, role, sql, params = []) {
  await db.exec(`SET ROLE ${role}`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("RESET ROLE");
  }
}
const claim = (db, documentId, companyId = COMPANY_A, policyId = POLICY_A) =>
  runAs(db, "service_role", `SELECT * FROM ${CLAIM.replace("(uuid, uuid, uuid)", "($1, $2, $3)")}`, [documentId, companyId, policyId]);

/**
 * Inserts a document whose created_at / processing_started_at are given as SQL expressions relative to
 * now() (e.g. "now() - interval '11 minutes'"), so they use the database clock.
 */
async function insertDocument(db, { status, createdAt = "now()", startedAt = "NULL", companyId = COMPANY_A, policyId = POLICY_A, id = randomUUID() }) {
  await db.query(
    `INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, file_type, file_size, processing_status, created_at, processing_started_at)
     VALUES ($1, $2, $3, 'p.pdf', $4, 'application/pdf', 1024, $5, ${createdAt}, ${startedAt})`,
    [id, policyId, companyId, `${companyId}/${policyId}/${id}.pdf`, status]);
  return id;
}
const rowOf = async (db, id) => (await db.query(`SELECT to_jsonb(d) AS r FROM public.policy_documents d WHERE id = $1`, [id])).rows[0]?.r;

// ---------------------------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------------------------

describe("migration 031 schema", () => {
  it("adds only a nullable processing_started_at with no default, and leaves existing rows unchanged", async () => {
    const db = await createDatabase("031", {
      beforeLast: async (pre) => {
        await seed(pre);
        await pre.query(`INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, processing_status, created_at)
          VALUES ('d0000000-0000-4000-8000-000000000001', $1, $2, 'old.pdf', 'x', 'ready', '2026-01-01T00:00:00Z')`, [POLICY_A, COMPANY_A]);
      },
      seedData: false,
    });
    try {
      const columns = await db.query(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'policy_documents' AND column_name = 'processing_started_at'`);
      assert.deepEqual(columns.rows, [{ column_name: "processing_started_at", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null }]);
      const row = (await db.query(`SELECT processing_status, created_at, processing_started_at FROM public.policy_documents`)).rows[0];
      assert.equal(row.processing_status, "ready");
      assert.equal(row.created_at.toISOString(), "2026-01-01T00:00:00.000Z");
      assert.equal(row.processing_started_at, null);
    } finally {
      await db.close();
    }
  });

  it("defines the claim as one SQL UPDATE ... RETURNING, SECURITY INVOKER, with an empty search_path", async () => {
    const db = await createDatabase("031", { seedData: false });
    try {
      const { rows } = await db.query(`SELECT l.lanname, p.prosecdef, p.provolatile, p.proconfig, pg_get_function_result(p.oid) AS result, p.prosrc
        FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = '${CLAIM}'::regprocedure`);
      assert.equal(rows[0].lanname, "sql");
      assert.equal(rows[0].prosecdef, false);
      assert.equal(rows[0].provolatile, "v");
      assert.deepEqual(rows[0].proconfig, ['search_path=""']);
      assert.equal(rows[0].result, "TABLE(policy_document_id uuid, processing_started_at timestamp with time zone)");
      const body = rows[0].prosrc.replace(/\s+/g, " ").trim().toLowerCase();
      assert.match(body, /^update public\.policy_documents as d set processing_status = 'extracting', processing_started_at = pg_catalog\.now\(\) where /);
      assert.match(body, /returning d\.id, d\.processing_started_at;?$/);
      assert.equal((body.match(/\bupdate\b/g) ?? []).length, 1);
      assert.doesNotMatch(body, /\binsert\b|\bdelete\b|\bselect pg_sleep|for update skip locked/);
    } finally {
      await db.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Claim eligibility
// ---------------------------------------------------------------------------------------------

describe("claim_policy_document_extraction eligibility", () => {
  let db;
  before(async () => { db = await createDatabase(); });
  after(async () => { await db?.close(); });

  it("does not claim a fresh queued document with a null processing_started_at", async () => {
    const id = await insertDocument(db, { status: "queued" });
    const before = await rowOf(db, id);
    assert.deepEqual((await claim(db, id)).rows, []);
    assert.deepEqual(await rowOf(db, id), before);
  });

  it("claims a queued document interrupted on its first attempt (null processing_started_at, old created_at)", async () => {
    const id = await insertDocument(db, { status: "queued", createdAt: "now() - interval '11 minutes'" });
    const { rows } = await claim(db, id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].policy_document_id, id);
    const after = await rowOf(db, id);
    assert.equal(after.processing_status, "extracting");
    assert.ok(after.processing_started_at);
    assert.ok(new Date(after.processing_started_at) > new Date(after.created_at));
  });

  it("claims an interrupted extracting document", async () => {
    const id = await insertDocument(db, { status: "extracting", createdAt: "now() - interval '3 days'" });
    assert.equal((await claim(db, id)).rows.length, 1);
  });

  it("measures a later attempt from processing_started_at, not created_at", async () => {
    const running = await insertDocument(db, { status: "extracting", createdAt: "now() - interval '3 days'", startedAt: "now() - interval '1 minute'" });
    assert.deepEqual((await claim(db, running)).rows, []);
    const stale = await insertDocument(db, { status: "extracting", createdAt: "now() - interval '3 days'", startedAt: "now() - interval '11 minutes'" });
    assert.equal((await claim(db, stale)).rows.length, 1);
  });

  it("claims a failed document at once, whatever its age", async () => {
    const id = await insertDocument(db, { status: "failed" });
    const { rows } = await claim(db, id);
    assert.equal(rows.length, 1);
    assert.equal((await rowOf(db, id)).processing_status, "extracting");
  });

  it("does not claim exactly at the 10-minute boundary, only beyond it (one transaction, one now())", async () => {
    const exact = await insertDocument(db, { status: "extracting" });
    const beyond = await insertDocument(db, { status: "extracting" });
    const inside = await insertDocument(db, { status: "queued" });
    const results = await db.transaction(async (tx) => {
      await tx.query(`UPDATE public.policy_documents SET created_at = now() - interval '10 minutes' WHERE id = $1`, [exact]);
      await tx.query(`UPDATE public.policy_documents SET created_at = now() - interval '10 minutes 0.000001 seconds' WHERE id = $1`, [beyond]);
      await tx.query(`UPDATE public.policy_documents SET created_at = now() - interval '9 minutes 59.999999 seconds' WHERE id = $1`, [inside]);
      await tx.query(`SET LOCAL ROLE service_role`);
      const run = async (id) => (await tx.query(`SELECT * FROM public.claim_policy_document_extraction($1, $2, $3)`, [id, COMPANY_A, POLICY_A])).rows.length;
      return { exact: await run(exact), beyond: await run(beyond), inside: await run(inside) };
    });
    assert.deepEqual(results, { exact: 0, beyond: 1, inside: 0 });
  });

  it("refuses a ready document, however old, and changes nothing", async () => {
    const id = await insertDocument(db, { status: "ready", createdAt: "now() - interval '30 days'" });
    const before = await rowOf(db, id);
    assert.deepEqual((await claim(db, id)).rows, []);
    assert.deepEqual(await rowOf(db, id), before);
  });

  it("refuses the wrong company, the wrong policy, a missing document and null arguments, changing nothing", async () => {
    const id = await insertDocument(db, { status: "failed" });
    const before = await rowOf(db, id);
    assert.deepEqual((await claim(db, id, COMPANY_B, POLICY_A)).rows, []);
    assert.deepEqual((await claim(db, id, COMPANY_A, POLICY_A2)).rows, []);
    assert.deepEqual((await claim(db, id, COMPANY_B, POLICY_B)).rows, []);
    assert.deepEqual((await claim(db, randomUUID())).rows, []);
    assert.deepEqual((await claim(db, null)).rows, []);
    assert.deepEqual((await claim(db, id, null, null)).rows, []);
    assert.deepEqual(await rowOf(db, id), before);
  });

  it("refuses a document whose policy belongs to another company (a forged row)", async () => {
    const id = await insertDocument(db, { status: "failed", companyId: COMPANY_A, policyId: POLICY_B });
    assert.deepEqual((await claim(db, id, COMPANY_A, POLICY_B)).rows, []);
  });

  it("changes only processing_status and processing_started_at (no text, hash or metadata change)", async () => {
    const id = randomUUID();
    const text = "Synthetic text that was saved before the document was later marked failed.";
    await db.query(`INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, file_type, file_size, processing_status,
        extracted_text, extraction_version, text_sha256, parser_versions, page_count)
      VALUES ($1, $2, $3, 'p.pdf', 'x', 'application/pdf', 10, 'failed', $4, 2, encode(sha256(convert_to($4, 'UTF8')), 'hex'), '{"pdf-parse":"2.4.5"}', 1)`,
      [id, POLICY_A, COMPANY_A, text]);
    const before = await rowOf(db, id);
    assert.equal((await claim(db, id)).rows.length, 1);
    const after = await rowOf(db, id);
    const strip = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => !["processing_status", "processing_started_at"].includes(k)));
    assert.deepEqual(strip(after), strip(before));
  });
});

// ---------------------------------------------------------------------------------------------
// Concurrency and repeated claims
// ---------------------------------------------------------------------------------------------

describe("claim_policy_document_extraction concurrency", () => {
  let db;
  before(async () => { db = await createDatabase(); });
  after(async () => { await db?.close(); });

  it("lets exactly one of two simultaneous claims win (PGlite serialises them; see the header)", async () => {
    const id = await insertDocument(db, { status: "failed" });
    const results = await Promise.all([claim(db, id), claim(db, id)]);
    assert.deepEqual(results.map((r) => r.rows.length).sort(), [0, 1]);
  });

  it("refuses a second claim after a successful one, and the refusal changes nothing", async () => {
    const id = await insertDocument(db, { status: "extracting", createdAt: "now() - interval '1 hour'" });
    assert.equal((await claim(db, id)).rows.length, 1);
    const claimed = await rowOf(db, id);
    assert.deepEqual((await claim(db, id)).rows, []);
    assert.deepEqual(await rowOf(db, id), claimed);
  });
});

// ---------------------------------------------------------------------------------------------
// Privileges
// ---------------------------------------------------------------------------------------------

describe("claim_policy_document_extraction privileges", () => {
  let db;
  before(async () => { db = await createDatabase(); });
  after(async () => { await db?.close(); });

  it("is executable by service_role only (aclexplode)", async () => {
    const { rows } = await db.query(`SELECT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS grantee, a.privilege_type
      FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = '${CLAIM}'::regprocedure AND a.grantee <> p.proowner`);
    assert.deepEqual(rows, [{ grantee: "service_role", privilege_type: "EXECUTE" }]);
    for (const [role, allowed] of [["public", false], ["anon", false], ["authenticated", false], ["service_role", true]]) {
      const result = await db.query(`SELECT has_function_privilege($1, '${CLAIM}', 'EXECUTE') AS ok`, [role]);
      assert.equal(result.rows[0].ok, allowed, role);
    }
  });

  it("refuses anon and authenticated callers", async () => {
    const id = await insertDocument(db, { status: "failed" });
    for (const role of ["anon", "authenticated"]) {
      await assert.rejects(runAs(db, role, `SELECT * FROM public.claim_policy_document_extraction($1, $2, $3)`, [id, COMPANY_A, POLICY_A]), /permission denied/, role);
    }
    assert.equal((await rowOf(db, id)).processing_status, "failed");
  });

  it("leaves policy_documents' policies and table privileges as migration 030 left them", async () => {
    const reference = await createDatabase("030", { seedData: false });
    try {
      const state = async (target) => ({
        policies: (await target.query(`SELECT policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies
          WHERE schemaname = 'public' AND tablename = 'policy_documents' ORDER BY policyname`)).rows,
        acl: (await target.query(`SELECT relacl::text AS acl FROM pg_class WHERE oid = 'public.policy_documents'::regclass`)).rows,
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

describe("migration 031 guards", () => {
  async function expectRefusal(prepare, pattern, through = "030") {
    const db = await createDatabase(through, { seedData: false });
    try {
      await prepare(db);
      const catalogBefore = await catalog(db);
      await assert.rejects(db.exec(migration031()), pattern);
      // A refused migration changes nothing at all.
      assert.deepEqual(await catalog(db), catalogBefore);
    } finally {
      await db.close();
    }
  }

  it("refuses before migration 030", async () => {
    await expectRefusal(async () => {}, /migration_031_refused: policy_documents is not in the expected post-030 state/, "029");
  });

  it("refuses when the column already exists", async () => {
    await expectRefusal((db) => db.exec(`ALTER TABLE public.policy_documents ADD COLUMN processing_started_at timestamptz`), /processing_started_at already exists/);
  });

  it("refuses when the function already exists", async () => {
    await expectRefusal((db) => db.exec(`CREATE FUNCTION public.claim_policy_document_extraction(uuid, uuid, uuid) RETURNS void LANGUAGE sql AS $$ SELECT $$`),
      /claim_policy_document_extraction\(uuid, uuid, uuid\) already exists/);
  });

  it("refuses to run twice", async () => {
    const db = await createDatabase("031", { seedData: false });
    try {
      await assert.rejects(db.exec(migration031()), /processing_started_at already exists/);
    } finally {
      await db.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------------------------

/** Every catalog fact about public and storage that 031 or its rollback could touch. */
async function catalog(db) {
  const q = async (sql) => (await db.query(sql)).rows;
  return {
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

describe("migration 031 rollback", () => {
  it("removes only the function and the column, restoring the migration 030 catalog and keeping every row", async () => {
    const reference = await createDatabase("030", { seedData: false });
    const db = await createDatabase("031");
    try {
      const claimed = await insertDocument(db, { status: "failed" });
      const untouched = await insertDocument(db, { status: "ready", createdAt: "now() - interval '1 day'" });
      assert.equal((await claim(db, claimed)).rows.length, 1);
      const columnsWithout = `id, policy_id, company_id, file_name, storage_path, file_type, file_size, page_count, extracted_text, processing_status,
        created_at, extraction_version, text_sha256, parser_versions`;
      const rowsBefore = (await db.query(`SELECT ${columnsWithout} FROM public.policy_documents ORDER BY id`)).rows;

      await runRollback(db);

      assert.deepEqual((await db.query(`SELECT ${columnsWithout} FROM public.policy_documents ORDER BY id`)).rows, rowsBefore);
      assert.equal(rowsBefore.find((r) => r.id === claimed).processing_status, "extracting");
      assert.equal(rowsBefore.find((r) => r.id === untouched).processing_status, "ready");
      assert.deepEqual(await catalog(db), await catalog(reference));
    } finally {
      await reference.close();
      await db.close();
    }
  });

  it("refuses when migration 031 is not applied, and when run twice", async () => {
    const db030 = await createDatabase("030", { seedData: false });
    try {
      await assert.rejects(runRollback(db030), /rollback_031_refused: migration 031 is not \(fully\) applied/);
    } finally {
      await db030.close();
    }
    const db = await createDatabase("031", { seedData: false });
    try {
      await runRollback(db);
      await assert.rejects(runRollback(db), /rollback_031_refused: migration 031 is not \(fully\) applied/);
    } finally {
      await db.close();
    }
  });

  it("can apply 031 again after a rollback", async () => {
    const db = await createDatabase("031");
    try {
      await runRollback(db);
      await db.exec(migration031());
      const id = await insertDocument(db, { status: "failed" });
      assert.equal((await claim(db, id)).rows.length, 1);
    } finally {
      await db.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Static checks (PostgreSQL 17 compatibility; PGlite is 16.4)
// ---------------------------------------------------------------------------------------------

describe("migration 031 static checks", () => {
  const code = (text) => text.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").toLowerCase();
  const sql = code(migration031());
  const rollback = code(rollback031());

  it("revokes execute from PUBLIC and every API role before granting it to service_role only", () => {
    assert.match(sql, /revoke all on function public\.claim_policy_document_extraction\(uuid, uuid, uuid\) from public, anon, authenticated, service_role;/);
    assert.deepEqual(sql.split("\n").filter((line) => /^\s*grant /.test(line)).map((line) => line.trim()),
      ["grant execute on function public.claim_policy_document_extraction(uuid, uuid, uuid) to service_role;"]);
  });

  it("uses only the database clock, adds no default, no backfill, no policy and no table grant", () => {
    assert.doesNotMatch(sql, /p_now|clock_timestamp|statement_timestamp|default now|set default/);
    assert.doesNotMatch(sql, /update public\.policy_documents set processing_started_at/);
    assert.doesNotMatch(sql, /create policy|alter policy|grant [^;]* on table|security definer/);
    assert.doesNotMatch(sql, /server_version_num|role_table_grants/);
  });

  it("keeps the migration free of transaction control and the rollback inside one", () => {
    assert.doesNotMatch(sql, /^\s*(begin|commit|rollback)\s*;/m);
    assert.match(rollback, /^begin;/m);
    assert.match(rollback, /^commit;/m);
  });
});
