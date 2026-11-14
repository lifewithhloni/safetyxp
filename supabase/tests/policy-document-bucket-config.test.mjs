// Tests for migration 029 (configuration of the 'policy-documents' Storage bucket) and its rollback.
// Applies the real migration files 001-029 and the real 029 rollback to an in-process Postgres
// (PGlite) on top of a minimal stub of the Supabase platform (roles, auth, storage). Never connects to
// a Supabase project or any other database, and writes nothing to disk.
// Run: node --test supabase/tests/policy-document-bucket-config.test.mjs
//
// What PGlite can establish: the stored bucket row, that objects and policies are untouched, and the
// migration's refusals. What it cannot: whether the Storage API enforces file_size_limit and
// allowed_mime_types on upload (that is Storage's behaviour, not SQL), and the real storage schema
// (stubbed with the columns 029 reads and writes, a foreign key from objects to buckets, and extra
// columns standing in for settings 029 must not change).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_029 = MIGRATIONS.find((name) => name.startsWith("029_"));
const ROLLBACK_029 = readdirSync(ROLLBACKS_DIR).find((name) => name.startsWith("029_"));

const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const FOUR_MIB = 4 * 1024 * 1024;
const HARDENED_READ = "Policy documents: members read company-bound paths";
const REMOVED_WRITE = "Policy documents: admins can write own-company documents";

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
  -- The columns 029 uses, plus owner, avif_autodetection and type, which it must leave alone.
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

const rollbackSql = () => readFileSync(new URL(ROLLBACK_029, ROLLBACKS_DIR), "utf8");

/** Applies 001..through, after running `before` on the bare platform (to pre-create buckets). */
async function createDatabase(through, before = async () => {}) {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  await before(db);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) {
    await db.exec(migrationSql(name));
  }
  return db;
}

const apply029 = (db) => db.exec(migrationSql(MIGRATION_029));
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const bucket = async (db, id = "policy-documents") =>
  (await rows(db, `SELECT id, name, owner, created_at, public, avif_autodetection, file_size_limit, allowed_mime_types, type FROM storage.buckets WHERE id = $1`, [id]))[0];
const allBuckets = (db) => rows(db, `SELECT * FROM storage.buckets ORDER BY id`);
const allObjects = (db) => rows(db, `SELECT * FROM storage.objects ORDER BY bucket_id, name`);
const storagePolicies = (db) =>
  rows(db, `SELECT policyname, cmd, permissive, roles::text, qual, with_check FROM pg_catalog.pg_policies WHERE schemaname = 'storage' ORDER BY policyname`);
const publicPolicies = (db) =>
  rows(db, `SELECT tablename, policyname, cmd, permissive, roles::text, qual, with_check FROM pg_catalog.pg_policies WHERE schemaname = 'public' ORDER BY tablename, policyname`);
const tableGrants = (db) =>
  rows(db, `SELECT table_schema, table_name, grantee, privilege_type FROM information_schema.role_table_grants WHERE table_schema IN ('public', 'storage') ORDER BY 1, 2, 3, 4`);

/** The pre-029 state of the local stack: private, 20 MiB, no MIME restriction, with real-looking objects. */
async function localPre029State(db) {
  await db.exec(`
    INSERT INTO storage.buckets (id, name, owner, created_at, updated_at, public, file_size_limit, allowed_mime_types)
    VALUES ('policy-documents', 'policy-documents', NULL, '2026-11-06T06:05:08Z', '2026-11-06T06:05:08Z', false, 20971520, NULL),
           ('certificates', 'certificates', NULL, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', false, 10485760, ARRAY['application/pdf']),
           ('company-assets', 'company-assets', NULL, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', true, NULL, NULL);
    INSERT INTO storage.objects (bucket_id, name, version, metadata) VALUES
      ('policy-documents', 'c0000000-0000-4000-8000-00000000000a/b0000000-0000-4000-8000-00000000000a/handbook.pdf', 'v1', '{"size": 4177, "mimetype": "${PDF}"}'),
      ('policy-documents', 'c0000000-0000-4000-8000-00000000000a/b0000000-0000-4000-8000-00000000000a/procedure.docx', 'v1', '{"size": 1981, "mimetype": "${DOCX}"}'),
      ('policy-documents', 'c0000000-0000-4000-8000-00000000000a/b0000000-0000-4000-8000-00000000000a/large-8MiB.pdf', 'v1', '{"size": 8465955, "mimetype": "${PDF}"}'),
      ('policy-documents', 'c0000000-0000-4000-8000-00000000000a/b0000000-0000-4000-8000-00000000000a/legacy.txt', 'v1', '{"size": 10, "mimetype": "text/plain"}'),
      ('certificates', 'company/c0000000-0000-4000-8000-00000000000a/certificates/x.pdf', 'v1', '{"size": 900, "mimetype": "${PDF}"}'),
      ('company-assets', 'company/c0000000-0000-4000-8000-00000000000a/logo.png', 'v1', '{"size": 300, "mimetype": "image/png"}');
  `);
}

describe("migration 029 file", () => {
  it("is the single migration numbered 029 and follows 028", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(MIGRATIONS.filter((name) => name.startsWith("029_")).length, 1);
    assert.equal(MIGRATION_029, "029_policy_document_bucket_configuration.sql");
    assert.deepEqual(prefixes.slice(26, 29), ["027", "028", "029"]);
    assert.deepEqual(prefixes, [...prefixes].sort());
    assert.equal(new Set(prefixes).size, prefixes.length);
  });

  it("only touches storage.buckets: no policy, grant, delete or schema statement outside comments", () => {
    const code = migrationSql(MIGRATION_029).replace(/--[^\n]*/g, "");
    assert.doesNotMatch(code, /\b(create|drop|alter)\s+(policy|table|function|schema|role|trigger)\b/i);
    assert.doesNotMatch(code, /\b(grant|revoke|truncate|delete)\b/i);
    assert.doesNotMatch(code, /storage\.objects/i);
    assert.match(code, /insert into storage\.buckets/i);
    assert.match(code, /on conflict \(id\) do update/i);
  });
});

describe("migration 029 on an existing bucket (the local pre-029 state)", () => {
  it("sets private, 4 MiB and exactly PDF and DOCX, keeping the bucket's identity and other columns", async () => {
    const db = await createDatabase("028", localPre029State);
    const before = await bucket(db);
    await apply029(db);
    const after = await bucket(db);

    assert.equal(after.public, false);
    assert.equal(Number(after.file_size_limit), FOUR_MIB);
    assert.equal(Number(after.file_size_limit), 4194304);
    assert.deepEqual(after.allowed_mime_types, [PDF, DOCX]);
    assert.equal(after.id, before.id);
    assert.equal(after.name, before.name);
    assert.deepEqual(after.created_at, before.created_at);
    assert.equal(after.owner, before.owner);
    assert.equal(after.avif_autodetection, before.avif_autodetection);
    assert.equal(after.type, before.type);
  });

  it("leaves every object, including ones over 4 MiB or of another type, exactly as it was", async () => {
    const db = await createDatabase("028", localPre029State);
    const before = await allObjects(db);
    await apply029(db);
    assert.deepEqual(await allObjects(db), before);
    assert.equal(before.filter((o) => o.bucket_id === "policy-documents").length, 4);
  });

  it("leaves the other buckets unchanged", async () => {
    const db = await createDatabase("028", localPre029State);
    const others = (await allBuckets(db)).filter((b) => b.id !== "policy-documents");
    await apply029(db);
    assert.deepEqual((await allBuckets(db)).filter((b) => b.id !== "policy-documents"), others);
  });

  it("leaves every Storage and application policy and every grant unchanged", async () => {
    const db = await createDatabase("028", localPre029State);
    const storage = await storagePolicies(db);
    const app = await publicPolicies(db);
    const grants = await tableGrants(db);
    await apply029(db);

    assert.deepEqual(await storagePolicies(db), storage);
    assert.deepEqual(await publicPolicies(db), app);
    assert.deepEqual(await tableGrants(db), grants);
    const names = (await storagePolicies(db)).map((p) => p.policyname);
    assert.ok(names.includes(HARDENED_READ), "027 company-bound read policy is present");
    assert.ok(!names.includes(REMOVED_WRITE), "026-removed admin write policy is not restored");
    assert.ok(!(await storagePolicies(db)).some((p) => p.cmd !== "SELECT" && /policy-documents/.test(`${p.qual} ${p.with_check}`)),
      "no client write policy covers the policy-documents bucket");
  });

  it("makes a public bucket with other MIME types private and PDF/DOCX-only", async () => {
    const db = await createDatabase("028", async (d) => {
      await d.exec(`INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
                    VALUES ('policy-documents', 'policy-documents', true, NULL, ARRAY['image/png', '${PDF}', 'text/plain'])`);
    });
    await apply029(db);
    const after = await bucket(db);
    assert.equal(after.public, false);
    assert.equal(Number(after.file_size_limit), FOUR_MIB);
    assert.deepEqual(after.allowed_mime_types, [PDF, DOCX]);
  });

  it("is idempotent: applying it again changes nothing but updated_at", async () => {
    const db = await createDatabase("029", localPre029State);
    const once = await bucket(db);
    const objects = await allObjects(db);
    await apply029(db);
    assert.deepEqual(await bucket(db), once);
    assert.deepEqual(await allObjects(db), objects);
  });
});

describe("migration 029 on a database without the bucket", () => {
  it("creates the bucket with the intended configuration as part of 001-029", async () => {
    const db = await createDatabase("029");
    const created = await bucket(db);
    assert.equal(created.name, "policy-documents");
    assert.equal(created.public, false);
    assert.equal(Number(created.file_size_limit), FOUR_MIB);
    assert.deepEqual(created.allowed_mime_types, [PDF, DOCX]);
    assert.equal((await allBuckets(db)).length, 1);
  });
});

describe("migration 029 refusals", () => {
  it("refuses when storage.buckets does not exist", async () => {
    const db = await createDatabase("028");
    await db.exec(`ALTER TABLE storage.objects DROP CONSTRAINT objects_bucket_id_fkey; DROP TABLE storage.buckets;`);
    await assert.rejects(apply029(db), /migration_029_refused: storage\.buckets does not exist/);
  });

  it("refuses when the 027 company-bound read policy is missing", async () => {
    const db = await createDatabase("026", localPre029State);
    await assert.rejects(apply029(db), /migration_029_refused: policy-documents Storage read policy from migration 027 is missing/);
    assert.equal(Number((await bucket(db)).file_size_limit), 20971520);
  });

  it("refuses when the admin write policy removed by 026 is present", async () => {
    const db = await createDatabase("028", localPre029State);
    await db.exec(`CREATE POLICY "${REMOVED_WRITE}" ON storage.objects FOR ALL USING (bucket_id = 'policy-documents')`);
    await assert.rejects(apply029(db), /migration_029_refused: the policy-documents Storage write policy removed by migration 026 is present/);
  });

  it("refuses when another bucket already uses the name", async () => {
    const db = await createDatabase("028", async (d) => {
      await d.exec(`INSERT INTO storage.buckets (id, name) VALUES ('legacy-id', 'policy-documents')`);
    });
    await assert.rejects(apply029(db), /migration_029_refused: another bucket already uses the name policy-documents/);
  });
});

describe("rollback 029", () => {
  it("refuses unless 029 is applied", async () => {
    const db = await createDatabase("028", localPre029State);
    await assert.rejects(db.exec(rollbackSql()), /rollback_029_refused: migration 029 is not applied/);
  });

  it("clears the bucket-level limits, keeps the bucket private, and leaves objects, other buckets and policies alone", async () => {
    const db = await createDatabase("029", localPre029State);
    const objects = await allObjects(db);
    const others = (await allBuckets(db)).filter((b) => b.id !== "policy-documents");
    const policies = await storagePolicies(db);

    await db.exec(rollbackSql());
    const after = await bucket(db);
    assert.equal(after.public, false);
    assert.equal(after.file_size_limit, null);
    assert.equal(after.allowed_mime_types, null);
    assert.deepEqual(await allObjects(db), objects);
    assert.deepEqual((await allBuckets(db)).filter((b) => b.id !== "policy-documents"), others);
    assert.deepEqual(await storagePolicies(db), policies);

    await assert.rejects(db.exec(rollbackSql()), /rollback_029_refused/);
    // The refused script stops inside its own BEGIN; psql -v ON_ERROR_STOP=1 would end the session.
    await db.exec("ROLLBACK");
    assert.equal((await bucket(db)).file_size_limit, null);
    await apply029(db);
    assert.equal(Number((await bucket(db)).file_size_limit), FOUR_MIB);
  });
});
