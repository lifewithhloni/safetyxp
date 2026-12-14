// Tests for migration 039 (public-schema client privilege hardening, Stage R10.2-6) and its rollback.
// Applies the real migration files 001-039 and the real 039 rollback to an in-process Postgres
// (PGlite, PostgreSQL 16) on top of a minimal stub of the Supabase platform (roles, auth, storage,
// and the image's default privileges). Never connects to a Supabase project or any other database.
// The ACL snapshot used here is the migration's own snapshot query (read from the migration file).
// Run: node --test supabase/tests/public-client-privilege-hardening.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_039 = "039_public_client_privilege_hardening.sql";
const ROLLBACK_039 = "039_public_client_privilege_hardening.rollback.sql";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const USER = "a0000000-0000-4000-8000-00000000000a";
const POLICY = "b0000000-0000-4000-8000-00000000000a";
const CONTENT_TYPES = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];
const TEXT = "Section 1. Workers must wear protective equipment in every marked area of the site at all times.";
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

const TARGET_TABLES = [
  "achievements", "ai_usage_records", "audit_logs", "automation_rules", "campaigns", "companies",
  "content_reviews", "cron_job_locks", "departments", "employee_achievements", "employee_import_batches",
  "employee_import_errors", "employee_invitations", "flashcards", "generated_content", "learning_modules",
  "notification_deliveries", "notification_preferences", "notifications", "quiz_questions", "scenarios",
];
const FUNCTIONS = ["public.set_generated_content_sha256()", "public.prevent_generated_content_identity_changes()"];
const CLIENTS = ["anon", "authenticated"];

/** The exact 94 entries migration 039 removes (and its rollback restores), in snapshot notation. */
const EXPECTED_DELTA = [
  ...TARGET_TABLES.flatMap((t) => CLIENTS.flatMap((r) => ["REFERENCES", "TRIGGER"].map((p) => `table|public.${t}|${r}|${p}|postgres|false`))),
  ...FUNCTIONS.flatMap((f) => ["PUBLIC", ...CLIENTS].map((r) => `function|${f}|${r}|EXECUTE|postgres|false`)),
  ...CLIENTS.flatMap((r) => ["REFERENCES", "TRIGGER"].map((p) => `default|postgres|public|r|${r}|${p}|postgres|false`)),
].sort();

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
const migration039 = () => readFileSync(new URL(MIGRATION_039, MIGRATIONS_DIR), "utf8");
const rollback039 = () => readFileSync(new URL(ROLLBACK_039, ROLLBACKS_DIR), "utf8");

/** The migration's own snapshot query: every expanded ACL entry of public objects and all default privileges. */
const SNAPSHOT_SQL = (() => {
  const text = migration039();
  const start = text.indexOf("$q$") + 3;
  return text.slice(start, text.indexOf("$q$", start));
})();

async function createDatabase(through = "039") {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of MIGRATIONS.filter((file) => file.slice(0, 3) <= through)) {
    await db.exec(migrationSql(name));
    if (name.startsWith("001_")) {
      await db.exec(`
        INSERT INTO auth.users (id, email) VALUES ('${USER}', 'admin@example.test');
        INSERT INTO public.companies (id, name) VALUES ('${COMPANY}', 'A');
        INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${USER}', '${COMPANY}', 'admin@example.test', 'A', 'Admin', 'admin');
        INSERT INTO public.policies (id, company_id, title) VALUES ('${POLICY}', '${COMPANY}', 'Policy');
      `);
    }
  }
  return db;
}

async function as(db, sql, params = [], role = "service_role") {
  await db.exec(`SET ROLE ${role}`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("RESET ROLE");
  }
}

const snapshot = async (db) => Object.values((await db.query(SNAPSHOT_SQL)).rows[0])[0];
const setDiff = (a, b) => a.filter((x) => !b.includes(x)).sort();

const catalog = async (db) => ({
  triggers: (await db.query(`SELECT c.relname || '.' || t.tgname || ':'|| t.tgenabled::text || ':' || pg_get_triggerdef(t.oid) AS d FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND c.relnamespace IN ('public'::regnamespace, 'storage'::regnamespace) ORDER BY 1`)).rows.map((r) => r.d),
  policies: (await db.query(`SELECT schemaname || '.' || tablename || '.' || policyname || ':' || permissive || ':' || array_to_string(roles, ',') || ':' || cmd || ':' || coalesce(qual, '') || ':' || coalesce(with_check, '') AS d
    FROM pg_policies ORDER BY 1`)).rows.map((r) => r.d),
  functions: (await db.query(`SELECT p.oid::regprocedure::text || '=' || md5(p.prosrc) || ':' || p.prosecdef || ':' || p.provolatile::text || ':' || coalesce(p.proconfig::text, '') || ':' || p.proowner::regrole AS d
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`)).rows.map((r) => r.d),
  owners: (await db.query(`SELECT relname || ':' || relowner::regrole || ':' || relrowsecurity || ':' || relforcerowsecurity AS d FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') ORDER BY 1`)).rows.map((r) => r.d),
});

const clientTriggerTables = async (db) => (await db.query(`
  SELECT DISTINCT c.relname FROM pg_class c, unnest(ARRAY['anon', 'authenticated']) r
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
    AND (has_table_privilege(r, c.oid, 'TRIGGER') OR has_table_privilege(r, c.oid, 'REFERENCES')) ORDER BY 1`)).rows.map((r) => r.relname);

async function insertDocument(db, text = TEXT) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, processing_status, extracted_text, extraction_version, text_sha256, parser_versions)
     VALUES ($1, $2, $3, 'policy.pdf', $4, 'ready', $5, 2, $6, '{"test-parser":"1.0.0"}'::jsonb)`,
    [id, POLICY, COMPANY, `${COMPANY}/${POLICY}/${id}.pdf`, text, sha(text)],
  );
  return id;
}

/** A generated package through the real worker completion path (its inserts fire the 018 hash trigger). */
async function completedPackage(db) {
  const documentId = await insertDocument(db);
  const token = randomUUID();
  const job = (await db.query(
    `INSERT INTO public.ai_generation_jobs (company_id, policy_id, policy_document_id, created_by, status, attempt_count, worker_token,
       claimed_at, lease_expires_at, generation_requested_at, source_text_sha256, source_extraction_version)
     VALUES ($1, $2, $3, $4, 'GENERATING', 1, $5, now(), now() + interval '10 minutes', now(), $6, 2) RETURNING id`,
    [COMPANY, POLICY, documentId, USER, token, sha(TEXT)])).rows[0].id;
  const contents = CONTENT_TYPES.map((type) => ({
    content_type: type,
    content: {
      version: 1, generated_at: "2026-11-20T08:00:00.000Z", prompt_version: "1.3", source_text_sha256: sha(TEXT), source_extraction_version: 2,
      data: type === "grounding"
        ? { grounded: true, confidence: 0.92, issues: [], sourceReferences: [{ sourceDocumentId: documentId, sourceSection: "S1", sourcePage: 1, sourceExcerpt: "Workers must wear", sourceReference: "S1" }] }
        : { type },
    },
  }));
  const result = await as(db, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [job, token, JSON.stringify(contents)]);
  assert.equal(result.rows[0].r, "completed");
  return job;
}

const digestOf = async (db, jobId) => {
  const rows = (await db.query(`SELECT content_type, content_sha256 FROM public.generated_content WHERE job_id = $1`, [jobId])).rows;
  const byType = Object.fromEntries(rows.map((r) => [r.content_type, r.content_sha256]));
  return sha(`${jobId}\n${CONTENT_TYPES.map((t) => `${t}:${byType[t]}\n`).join("")}`);
};

/** Behaviour that migration 039 must not change: 018 triggers, 020 guards, 037 lockdown, 038 decisions. */
async function assertProtectionsWork(db) {
  const jobId = await completedPackage(db);
  const rows = (await db.query(`SELECT id, content, content_sha256 FROM public.generated_content WHERE job_id = $1`, [jobId])).rows;
  assert.equal(rows.length, 9);
  for (const row of rows) {
    // 018 hash trigger fired on insert (the value is recomputed here independently).
    const recomputed = (await db.query(`SELECT encode(sha256(convert_to(content::text, 'UTF8')), 'hex') AS h FROM public.generated_content WHERE id = $1`, [row.id])).rows[0].h;
    assert.equal(row.content_sha256, recomputed);
  }
  const lessons = (await db.query(`SELECT id, content_sha256 FROM public.generated_content WHERE job_id = $1 AND content_type = 'lessons'`, [jobId])).rows[0];
  await assert.rejects(as(db, `UPDATE public.generated_content SET content = '{}'::jsonb WHERE id = $1`, [lessons.id]), /generated_content_immutable/);
  await assert.rejects(as(db, `UPDATE public.generated_content SET status = 'APPROVED' WHERE id = $1`, [lessons.id]), /generated_content_status_change_not_allowed/);
  await assert.rejects(as(db, `DELETE FROM public.generated_content WHERE id = $1`, [lessons.id]), /generated_content_delete_not_allowed/);
  await assert.rejects(as(db, `SELECT public.review_generated_content($1, $2, 'approve', $3, NULL, $4)`, [lessons.id, USER, lessons.content_sha256, randomUUID()]), /legacy_review_disabled/);
  const approved = await as(db, `SELECT public.review_ai_generation_package($1, $2, 'approve', $3, NULL, NULL, NULL, $4) AS r`, [jobId, USER, await digestOf(db, jobId), randomUUID()]);
  assert.equal(approved.rows[0].r.status, "APPROVED");
  const audit = (await db.query(`SELECT id FROM public.audit_logs WHERE entity_type = 'ai_generation_package' AND entity_id = $1`, [jobId])).rows[0];
  await assert.rejects(as(db, `UPDATE public.audit_logs SET action = 'x' WHERE id = $1`, [audit.id]), /audit_logs_append_only/);
  const second = await completedPackage(db);
  const rejected = await as(db, `SELECT public.review_ai_generation_package($1, $2, 'reject', $3, NULL, NULL, 'Not usable for training at all.', $4) AS r`, [second, USER, await digestOf(db, second), randomUUID()]);
  assert.equal(rejected.rows[0].r.status, "REJECTED");
}

/** As authenticated, inside a rolled-back transaction: can a trigger be attached to audit_logs? */
async function tryCreateTrigger(db, functionSql) {
  await db.exec("BEGIN");
  try {
    await db.exec("SET LOCAL ROLE authenticated");
    if (functionSql.startsWith("CREATE")) await db.exec(functionSql);
    const fn = functionSql.startsWith("CREATE") ? "pg_temp.r1026_probe()" : functionSql;
    await db.exec(`CREATE TRIGGER r1026_probe BEFORE INSERT ON public.audit_logs FOR EACH ROW EXECUTE FUNCTION ${fn}`);
    return "created";
  } catch (error) {
    return `refused: ${error.message}`;
  } finally {
    await db.exec("ROLLBACK");
  }
}
const TEMP_FUNCTION = "CREATE FUNCTION pg_temp.r1026_probe() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN new; END $$";

// ---------------------------------------------------------------------------------------------

describe("migration 039: files", () => {
  it("follows migration 038, with a rollback", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.equal(prefixes.indexOf("039"), prefixes.indexOf("038") + 1);
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_039));
    assert.equal(EXPECTED_DELTA.length, 94);
  });
});

describe("migration 039: forward", () => {
  it("1. the audited inventory is exact: before 039, exactly these 21 public tables grant TRIGGER or REFERENCES to a client role", async () => {
    const db = await createDatabase("038");
    assert.deepEqual(await clientTriggerTables(db), [...TARGET_TABLES].sort());
  });

  it("2 + 3 + 4 + 5 + 10. removes exactly the 94 approved entries and nothing else (tables, columns, functions, all default ACLs)", async () => {
    const db = await createDatabase("038");
    const before = await snapshot(db);
    await db.exec(migration039());
    const after = await snapshot(db);
    assert.deepEqual(setDiff(before, after), EXPECTED_DELTA);
    assert.deepEqual(setDiff(after, before), []);
    assert.deepEqual(await clientTriggerTables(db), []);
    for (const t of TARGET_TABLES) {
      for (const r of CLIENTS) {
        for (const p of ["TRIGGER", "REFERENCES"]) {
          assert.equal((await db.query(`SELECT has_table_privilege($1, $2, $3) AS v`, [r, `public.${t}`, p])).rows[0].v, false, `${r} ${p} ${t}`);
        }
      }
    }
  });

  it("2 + 3. client roles keep every other privilege they had on the target tables", async () => {
    const db = await createDatabase("038");
    const privileges = async () => (await db.query(`
      SELECT c.relname || ':' || r || ':' || p AS v FROM pg_class c, unnest(ARRAY['anon', 'authenticated']) r,
        unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND has_table_privilege(r, c.oid, p) ORDER BY 1`)).rows.map((x) => x.v);
    const before = await privileges();
    await db.exec(migration039());
    assert.deepEqual(await privileges(), before);
    assert.ok(before.includes("companies:authenticated:SELECT") && before.includes("notifications:authenticated:UPDATE"));
  });

  it("5 + 6. PUBLIC, anon and authenticated lose EXECUTE on both trigger functions; service_role and postgres keep it", async () => {
    const db = await createDatabase("038");
    await db.exec("CREATE ROLE r1026_unprivileged NOLOGIN");
    const execute = async (role) => Promise.all(FUNCTIONS.map(async (f) => (await db.query(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS v`, [role, f])).rows[0].v));
    assert.deepEqual(await execute("r1026_unprivileged"), [true, true], "PUBLIC grants EXECUTE before 039");
    await db.exec(migration039());
    for (const role of ["anon", "authenticated", "r1026_unprivileged"]) assert.deepEqual(await execute(role), [false, false], role);
    for (const role of ["service_role", "postgres"]) assert.deepEqual(await execute(role), [true, true], role);
    const publicEntries = (await db.query(`SELECT count(*)::int AS n FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = ANY($1::regprocedure[]) AND a.grantee = 0`, [FUNCTIONS])).rows[0].n;
    assert.equal(publicEntries, 0);
  });

  it("7 + 8. triggers, RLS policies, function definitions, owners and RLS flags are unchanged", async () => {
    const db = await createDatabase("038");
    const before = await catalog(db);
    await db.exec(migration039());
    assert.deepEqual(await catalog(db), before);
  });

  it("9 + 10. a table created afterwards by postgres in public gets every default privilege except TRIGGER and REFERENCES for client roles", async () => {
    const probe = async (db) => {
      await db.exec("CREATE TABLE public.r1026_future (id int)");
      const rows = (await db.query(`SELECT r || ':' || string_agg(p, ',' ORDER BY p) AS v FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r,
        unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p WHERE has_table_privilege(r, 'public.r1026_future', p) GROUP BY r ORDER BY 1`)).rows.map((x) => x.v);
      await db.exec("DROP TABLE public.r1026_future");
      return rows;
    };
    const before = await probe(await createDatabase("038"));
    assert.deepEqual(before, ["anon:DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE", "authenticated:DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE", "service_role:DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE"]);
    const after = await probe(await createDatabase("039"));
    assert.deepEqual(after, ["anon:DELETE,INSERT,SELECT,TRUNCATE,UPDATE", "authenticated:DELETE,INSERT,SELECT,TRUNCATE,UPDATE", "service_role:DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE"]);
  });

  it("14 + 15 + 16. the 018 triggers, 020 guards, 037 lockdown and 038 package decisions all still work", async () => {
    await assertProtectionsWork(await createDatabase("039"));
  });

  it("negative: authenticated could attach triggers to audit_logs before 039 (018 function and a pg_temp function) and cannot after", async () => {
    // Real PostgreSQL (and Supabase) databases grant TEMPORARY to PUBLIC by default ('=Tc'); PGlite's
    // template1 does not, so it is granted here to reproduce the real default for the pg_temp case.
    const grantTemp = (db) => db.exec(`DO $$ BEGIN EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO authenticated', current_database()); END $$`);
    const before = await createDatabase("038");
    await grantTemp(before);
    assert.equal(await tryCreateTrigger(before, "public.set_generated_content_sha256()"), "created");
    assert.equal(await tryCreateTrigger(before, TEMP_FUNCTION), "created");
    const after = await createDatabase("039");
    await grantTemp(after);
    assert.equal(await tryCreateTrigger(after, "public.set_generated_content_sha256()"), "refused: permission denied for table audit_logs");
    assert.equal(await tryCreateTrigger(after, TEMP_FUNCTION), "refused: permission denied for table audit_logs");
    // Even with TRIGGER on the table, the 018 functions are no longer executable by the client role.
    await after.exec("GRANT TRIGGER ON public.audit_logs TO authenticated");
    assert.equal(await tryCreateTrigger(after, "public.set_generated_content_sha256()"), "refused: permission denied for function public.set_generated_content_sha256");
    assert.equal((await after.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'r1026_probe'`)).rows[0].n, 0);
  });
});

describe("migration 039: preconditions", () => {
  const drifts = [
    ["an extra table granting TRIGGER to a client role", "GRANT TRIGGER ON public.profiles TO anon", /another public table grants TRIGGER or REFERENCES/],
    ["a target table missing one audited grant", "REVOKE TRIGGER ON public.companies FROM anon", /public\.companies does not grant exactly TRIGGER and REFERENCES to anon/],
    ["a grant option on a target table", "GRANT SELECT ON public.notifications TO authenticated WITH GRANT OPTION", /public\.notifications has an unexpected grant option or grantor for authenticated/],
    ["a target table owned by another role", "CREATE ROLE r1026_owner; ALTER TABLE public.flashcards OWNER TO r1026_owner", /public\.flashcards is not owned by postgres/],
    ["an altered trigger function body", "CREATE OR REPLACE FUNCTION public.set_generated_content_sha256() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$ BEGIN RETURN new; END $$", /trigger function is missing or altered/],
    ["a trigger function without the PUBLIC grant", "REVOKE EXECUTE ON FUNCTION public.prevent_generated_content_identity_changes() FROM PUBLIC", /not executable by PUBLIC, anon and authenticated as audited/],
    ["a trigger function with an extra grantee", "CREATE ROLE r1026_extra; GRANT EXECUTE ON FUNCTION public.set_generated_content_sha256() TO r1026_extra", /unexpected grantee/],
    ["a disabled 018 trigger", "ALTER TABLE public.generated_content DISABLE TRIGGER set_generated_content_sha256", /the migration 018 triggers are missing, disabled or altered/],
    ["drifted default privileges", "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE TRUNCATE ON TABLES FROM anon", /default table privileges for anon in schema public are not as audited/],
    ["a missing target table", "ALTER TABLE public.cron_job_locks RENAME TO cron_job_locks_x", /table public\.cron_job_locks is missing/],
  ];
  for (const [label, sql, expected] of drifts) {
    it(`11. refuses with ${label}, and changes nothing`, async () => {
      const db = await createDatabase("038");
      await db.exec(sql);
      const before = await snapshot(db);
      await assert.rejects(db.exec(migration039()), expected);
      assert.deepEqual(await snapshot(db), before);
    });
  }

  it("13. refuses to apply twice", async () => {
    const db = await createDatabase("039");
    const before = await snapshot(db);
    await assert.rejects(db.exec(migration039()), /migration_039_refused/);
    assert.deepEqual(await snapshot(db), before);
  });

  it("refuses without migrations 037 and 038", async () => {
    const db = await createDatabase("036");
    await assert.rejects(db.exec(migration039()), /migration_039_refused: migrations 037 and 038 are not installed/);
  });
});

describe("rollback 039", () => {
  it("12. restores exactly the original ACL entries (set-equal to the pre-039 snapshot)", async () => {
    const db = await createDatabase("038");
    const original = await snapshot(db);
    const originalCatalog = await catalog(db);
    await db.exec(migration039());
    await db.exec(rollback039());
    assert.deepEqual(setDiff(original, await snapshot(db)), []);
    assert.deepEqual(setDiff(await snapshot(db), original), []);
    assert.deepEqual(await catalog(db), originalCatalog);
    assert.deepEqual(await clientTriggerTables(db), [...TARGET_TABLES].sort());
  });

  it("13. migration 039 can be re-applied after the rollback, with the same result", async () => {
    const db = await createDatabase("039");
    const hardened = await snapshot(db);
    await db.exec(rollback039());
    await db.exec(migration039());
    assert.deepEqual(setDiff(hardened, await snapshot(db)), []);
    assert.deepEqual(setDiff(await snapshot(db), hardened), []);
  });

  it("refuses unless migration 039 is applied (and when run twice), changing nothing", async () => {
    for (const setup of [async () => createDatabase("038"), async () => { const db = await createDatabase("039"); await db.exec(rollback039()); return db; }]) {
      const db = await setup();
      const before = await snapshot(db);
      await assert.rejects(db.exec(rollback039()), /rollback_039_refused/);
      await db.exec("ROLLBACK");
      assert.deepEqual(await snapshot(db), before);
    }
  });

  it("14 + 15 + 16. after the rollback the 018 triggers, 020 guards, 037 lockdown and 038 decisions still work", async () => {
    const db = await createDatabase("039");
    await db.exec(rollback039());
    await assertProtectionsWork(db);
  });
});
