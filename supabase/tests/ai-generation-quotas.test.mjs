// Tests for migration 035 (atomic daily AI attempt quotas, global and per company) and its rollback.
// Applies the real migration files 001-035 and the real 035 rollback to an in-process Postgres
// (PGlite) on top of a minimal stub of the Supabase platform. Never connects to a Supabase project or
// any other database, and writes nothing to disk.
//
// PGlite is a single connection: these tests prove the SQL logic (limits, all-or-nothing
// reservations, skipping, date keys, privileges, rollback), not real multi-session concurrency.
// Run: node --test supabase/tests/ai-generation-quotas.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_035 = "035_ai_generation_quotas.sql";
const ROLLBACK_035 = "035_ai_generation_quotas.rollback.sql";
const GLOBAL = 10;
const COMPANY = 3;
const CONTENT_TYPES = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const TEXT = "Section 1. Workers must wear protective equipment in every marked area of the site at all times.";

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
const migration035 = () => readFileSync(new URL(MIGRATION_035, MIGRATIONS_DIR), "utf8");
const rollback035 = () => readFileSync(new URL(ROLLBACK_035, ROLLBACKS_DIR), "utf8");

/** Five companies, each with an admin and a policy. Seeded before the last migration applied. */
const COMPANIES = ["a", "b", "c", "d", "e"].map((letter) => ({
  id: `c0000000-0000-4000-8000-00000000000${letter}`,
  user: `a0000000-0000-4000-8000-00000000000${letter}`,
  policy: `b0000000-0000-4000-8000-00000000000${letter}`,
}));

async function seed(db) {
  for (const c of COMPANIES) {
    await db.exec(`
      INSERT INTO auth.users (id, email) VALUES ('${c.user}', 'admin-${c.id.slice(-1)}@example.test');
      INSERT INTO public.companies (id, name) VALUES ('${c.id}', 'Company ${c.id.slice(-1)}');
      INSERT INTO public.profiles (id, company_id, email, first_name, last_name, role) VALUES ('${c.user}', '${c.id}', 'admin-${c.id.slice(-1)}@example.test', 'A', 'Admin', 'admin');
      INSERT INTO public.policies (id, company_id, title) VALUES ('${c.policy}', '${c.id}', 'Policy');
    `);
  }
}

/** Applies migrations 001..through; `beforeLast` runs just before the last one. */
async function createDatabase(through = "035", { beforeLast = async () => {} } = {}) {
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

async function asRole(db, role, sql, params = []) {
  await db.exec(`SET ROLE ${role}`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("RESET ROLE");
  }
}
const asService = (db, sql, params) => asRole(db, "service_role", sql, params);

let createdAt = 0;
/** A ready extraction-v2 document and a requested (or held) QUEUED job for company `c`, oldest first. */
async function insertJob(db, c, { requested = true, attempts = 0 } = {}) {
  const doc = randomUUID();
  const job = randomUUID();
  createdAt += 1;
  await db.query(
    `INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path, processing_status, extracted_text, extraction_version, text_sha256, parser_versions)
     VALUES ($1, $2, $3, 'p.pdf', $4, 'ready', $5, 2, $6, '{"t":"1"}'::jsonb)`,
    [doc, c.policy, c.id, `${c.id}/${c.policy}/${doc}.pdf`, TEXT, sha(TEXT)],
  );
  await db.query(
    `INSERT INTO public.ai_generation_jobs (id, company_id, policy_id, policy_document_id, created_by, status, attempt_count, generation_requested_at, created_at, source_text_sha256, source_extraction_version)
     VALUES ($1, $2, $3, $4, $5, 'QUEUED', $6, CASE WHEN $7::boolean THEN now() END, now() - make_interval(secs => 100000 - $8), $9, 2)`,
    [job, c.id, c.policy, doc, c.user, attempts, requested, createdAt, sha(TEXT)],
  );
  return job;
}

async function claim(db, { globalLimit = GLOBAL, companyLimit = COMPANY, token = randomUUID() } = {}) {
  const { rows } = await asService(db, `SELECT public.claim_ai_generation_jobs($1, 1, 600, $2, $3) AS r`, [token, globalLimit, companyLimit]);
  return { ...rows[0].r, token };
}
async function counters(db) {
  const { rows } = await db.query(`SELECT scope, company_id, quota_date::text AS day, attempts_claimed FROM public.ai_generation_quota_counters ORDER BY scope, company_id NULLS FIRST, quota_date`);
  return rows;
}
const todayUtc = async (db) => (await db.query(`SELECT ((now() AT TIME ZONE 'UTC')::date)::text AS d`)).rows[0].d;
const jobRow = async (db, id) => (await db.query(`SELECT * FROM public.ai_generation_jobs WHERE id = $1`, [id])).rows[0];
const counterOf = (rows, company) => rows.find((r) => r.scope === "company" && r.company_id === company)?.attempts_claimed ?? 0;
const globalOf = (rows) => rows.find((r) => r.scope === "global")?.attempts_claimed ?? 0;
async function functionState(db, signature) {
  const { rows } = await db.query(`
    SELECT pg_catalog.pg_get_functiondef(p.oid) AS definition, p.proacl::text AS acl, p.prosecdef AS definer, p.proconfig::text AS config
    FROM pg_catalog.pg_proc p WHERE p.oid = to_regprocedure($1)`, [signature]);
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------------------------

describe("migration 035: files and preconditions", () => {
  it("follows migration 034, with a rollback", () => {
    const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
    assert.equal(new Set(prefixes).size, prefixes.length);
    assert.equal(prefixes.indexOf("035"), prefixes.indexOf("034") + 1);
    assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_035));
  });

  it("keeps every existing job exactly and refuses to run twice or before 034", async () => {
    let before;
    const db = await createDatabase("035", {
      beforeLast: async (d) => {
        await insertJob(d, COMPANIES[0]);
        await insertJob(d, COMPANIES[1], { requested: false });
        before = (await d.query(`SELECT to_jsonb(j) AS r FROM public.ai_generation_jobs j ORDER BY id`)).rows;
      },
    });
    assert.deepEqual((await db.query(`SELECT to_jsonb(j) AS r FROM public.ai_generation_jobs j ORDER BY id`)).rows, before);
    await assert.rejects(db.exec(migration035()), /migration_035_refused: quota objects already exist|migration_035_refused: public.claim_ai_generation_jobs\(uuid, integer, integer\) is missing/);
    const early = await createDatabase("033");
    await assert.rejects(early.exec(migration035()), /migration_035_refused: migration 034 is not applied/);
  });
});

describe("migration 035: security", () => {
  it("removes the claim without quotas; the new claim and the reservation run with fixed search paths", async () => {
    const db = await createDatabase("035");
    assert.equal(await functionState(db, "public.claim_ai_generation_jobs(uuid, integer, integer)"), null);
    const claimFn = await functionState(db, "public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer)");
    const reserveFn = await functionState(db, "public.reserve_ai_generation_attempt(uuid, date, integer, integer)");
    assert.equal(claimFn.definer, false);
    assert.equal(reserveFn.definer, true);
    assert.equal(claimFn.config, '{"search_path=\\"\\""}');
    assert.equal(reserveFn.config, '{"search_path=\\"\\""}');
  });

  it("only service_role can execute the claim and the reservation", async () => {
    const db = await createDatabase("035");
    for (const signature of ["public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer)", "public.reserve_ai_generation_attempt(uuid, date, integer, integer)"]) {
      for (const [role, expected] of [["anon", false], ["authenticated", false], ["service_role", true]]) {
        const { rows } = await db.query(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`, [role, signature]);
        assert.equal(rows[0].ok, expected, `${role} on ${signature}`);
      }
    }
    await assert.rejects(asRole(db, "authenticated", `SELECT public.claim_ai_generation_jobs($1, 1, 600, 10, 3)`, [randomUUID()]), /permission denied/);
  });

  it("no API role (service_role included) can read or write the counters directly; RLS is on", async () => {
    const db = await createDatabase("035");
    for (const role of ["anon", "authenticated", "service_role"]) {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
        const { rows } = await db.query(`SELECT has_table_privilege($1, 'public.ai_generation_quota_counters', $2) AS ok`, [role, privilege]);
        assert.equal(rows[0].ok, false, `${role} ${privilege}`);
      }
    }
    const { rows } = await db.query(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ai_generation_quota_counters'::regclass`);
    assert.equal(rows[0].relrowsecurity, true);
    await assert.rejects(asService(db, `INSERT INTO public.ai_generation_quota_counters (scope, quota_date) VALUES ('global', current_date)`), /permission denied/);
    await assert.rejects(asRole(db, "authenticated", `SELECT * FROM public.ai_generation_quota_counters`), /permission denied/);
  });

  it("refuses missing, zero or negative limits without touching any counter", async () => {
    const db = await createDatabase("035");
    await insertJob(db, COMPANIES[0]);
    for (const [g, c] of [[null, 3], [10, null], [0, 3], [10, 0], [-1, 3], [10, -5]]) {
      await assert.rejects(asService(db, `SELECT public.claim_ai_generation_jobs($1, 1, 600, $2, $3)`, [randomUUID(), g, c]), /Daily attempt limits must be positive integers/);
    }
    assert.deepEqual(await counters(db), []);
  });

  it("refuses invalid limits even when no job is queued (fails closed, never an empty success)", async () => {
    const db = await createDatabase("035");
    for (const [g, c] of [[0, 3], [10, null]]) {
      await assert.rejects(asService(db, `SELECT public.claim_ai_generation_jobs($1, 1, 600, $2, $3)`, [randomUUID(), g, c]), /Daily attempt limits must be positive integers/);
    }
  });
});

describe("migration 035: quota enforcement", () => {
  it("never exceeds the global limit (10) or any company limit (3); companies share the global quota", async () => {
    const db = await createDatabase("035");
    for (const c of COMPANIES) for (let i = 0; i < 3; i += 1) await insertJob(db, c); // 15 eligible jobs
    const claimedBy = {};
    let last;
    for (let i = 0; i < 20; i += 1) {
      last = await claim(db);
      if (last.jobs.length === 0) break;
      const company = (await jobRow(db, last.jobs[0].id)).company_id;
      claimedBy[company] = (claimedBy[company] ?? 0) + 1;
    }
    const total = Object.values(claimedBy).reduce((a, b) => a + b, 0);
    assert.equal(total, GLOBAL);
    assert.ok(Object.values(claimedBy).every((n) => n <= COMPANY));
    assert.equal(last.global_quota_exhausted, true);
    const rows = await counters(db);
    assert.equal(globalOf(rows), GLOBAL);
    for (const c of COMPANIES) assert.equal(counterOf(rows, c.id), claimedBy[c.id] ?? 0);
  });

  it("skips an exhausted company and claims another company's job", async () => {
    const db = await createDatabase("035");
    const [a, b] = COMPANIES;
    for (let i = 0; i < 4; i += 1) await insertJob(db, a); // a's four jobs are the oldest
    const bJob = await insertJob(db, b);
    for (let i = 0; i < 3; i += 1) assert.equal((await claim(db)).jobs.length, 1);
    const fourth = await claim(db);
    assert.equal(fourth.company_quota_skips, 1);
    assert.equal(fourth.global_quota_exhausted, false);
    assert.deepEqual(fourth.jobs, [{ id: bJob }]);
    const rows = await counters(db);
    assert.equal(counterOf(rows, a.id), 3);
    assert.equal(counterOf(rows, b.id), 1);
    assert.equal(globalOf(rows), 4);
    const empty = await claim(db);
    assert.deepEqual(empty.jobs, []);
    assert.equal(empty.company_quota_skips, 1); // a's fourth job is still skipped, not claimed
  });

  it("an exhausted global quota blocks every claim and leaves no partial increment", async () => {
    const db = await createDatabase("035");
    await insertJob(db, COMPANIES[0]);
    await db.query(`INSERT INTO public.ai_generation_quota_counters (scope, quota_date, attempts_claimed) VALUES ('global', (now() AT TIME ZONE 'UTC')::date, $1)`, [GLOBAL]);
    const result = await claim(db);
    assert.deepEqual(result.jobs, []);
    assert.equal(result.global_quota_exhausted, true);
    const rows = await counters(db);
    assert.equal(globalOf(rows), GLOBAL);
    assert.equal(counterOf(rows, COMPANIES[0].id), 0);
  });

  it("an exhausted company leaves the global counter untouched (all or nothing)", async () => {
    const db = await createDatabase("035");
    await insertJob(db, COMPANIES[0]);
    await db.query(`INSERT INTO public.ai_generation_quota_counters (scope, company_id, quota_date, attempts_claimed) VALUES ('company', $1, (now() AT TIME ZONE 'UTC')::date, $2)`, [COMPANIES[0].id, COMPANY]);
    await db.query(`INSERT INTO public.ai_generation_quota_counters (scope, quota_date, attempts_claimed) VALUES ('global', (now() AT TIME ZONE 'UTC')::date, 5)`);
    const result = await claim(db);
    assert.deepEqual(result.jobs, []);
    assert.equal(result.company_quota_skips, 1);
    assert.equal(globalOf(await counters(db)), 5);
  });

  it("an automatic retry consumes another attempt", async () => {
    const db = await createDatabase("035");
    const job = await insertJob(db, COMPANIES[0]);
    const first = await claim(db);
    await asService(db, `SELECT public.fail_ai_generation_job($1, $2, 'retry', true, 0)`, [job, first.token]);
    const second = await claim(db);
    assert.deepEqual(second.jobs, [{ id: job }]);
    assert.equal((await jobRow(db, job)).attempt_count, 2);
    assert.equal(counterOf(await counters(db), COMPANIES[0].id), 2);
  });

  it("a lease recovery consumes another attempt", async () => {
    const db = await createDatabase("035");
    const job = await insertJob(db, COMPANIES[0]);
    await claim(db);
    await db.query(`UPDATE public.ai_generation_jobs SET lease_expires_at = now() - interval '1 minute' WHERE id = $1`, [job]);
    const recovery = await claim(db);
    assert.deepEqual(recovery.jobs, [{ id: job }]);
    const row = await jobRow(db, job);
    assert.equal(row.attempt_count, 2);
    assert.equal(row.lease_expiry_count, 1);
    assert.equal(counterOf(await counters(db), COMPANIES[0].id), 2);
  });

  it("held jobs, unclaimed jobs and jobs that used all three attempts consume nothing", async () => {
    const db = await createDatabase("035");
    await insertJob(db, COMPANIES[0], { requested: false });
    await insertJob(db, COMPANIES[1], { attempts: 3 });
    assert.deepEqual(await counters(db), []); // created, not claimed: nothing counted
    const result = await claim(db);
    assert.deepEqual(result.jobs, []);
    assert.equal(result.global_quota_exhausted, false);
    assert.equal(result.company_quota_skips, 0);
    assert.deepEqual(await counters(db), []);
  });

  it("counters are keyed by the database's UTC date; another day's counters are ignored", async () => {
    const db = await createDatabase("035");
    const today = await todayUtc(db);
    await db.query(`INSERT INTO public.ai_generation_quota_counters (scope, quota_date, attempts_claimed) VALUES ('global', $1::date - 1, $2)`, [today, GLOBAL]);
    await db.query(`INSERT INTO public.ai_generation_quota_counters (scope, company_id, quota_date, attempts_claimed) VALUES ('company', $1, $2::date - 1, $3)`, [COMPANIES[0].id, today, COMPANY]);
    await insertJob(db, COMPANIES[0]);
    const result = await claim(db);
    assert.equal(result.jobs.length, 1);
    const rows = await counters(db);
    assert.deepEqual(rows.filter((r) => r.day === today).map((r) => [r.scope, r.attempts_claimed]), [["company", 1], ["global", 1]]);
    assert.equal(rows.filter((r) => r.day !== today).length, 2); // yesterday's rows unchanged
  });

  it("claims stay compatible with source pinning: a claimed pinned job completes, an unpinned one cannot", async () => {
    const db = await createDatabase("035");
    const job = await insertJob(db, COMPANIES[0]);
    const { token } = await claim(db);
    await asService(db, `SELECT public.advance_ai_generation_job($1, $2, 'GENERATING', 'gen', 600)`, [job, token]);
    const contents = JSON.stringify(CONTENT_TYPES.map((t) => ({ content_type: t, content: { version: 1, source_text_sha256: sha(TEXT), source_extraction_version: 2, data: { t } } })));
    const done = await asService(db, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [job, token, contents]);
    assert.equal(done.rows[0].r, "completed");

    const unpinnedDoc = randomUUID();
    const unpinned = randomUUID();
    await db.query(`INSERT INTO public.policy_documents (id, policy_id, company_id, file_name, storage_path) VALUES ($1, $2, $3, 'x.pdf', 'x')`, [unpinnedDoc, COMPANIES[1].policy, COMPANIES[1].id]);
    await db.query(`INSERT INTO public.ai_generation_jobs (id, company_id, policy_id, policy_document_id, created_by, status, generation_requested_at) VALUES ($1, $2, $3, $4, $5, 'QUEUED', now())`, [unpinned, COMPANIES[1].id, COMPANIES[1].policy, unpinnedDoc, COMPANIES[1].user]);
    const second = await claim(db);
    assert.deepEqual(second.jobs, [{ id: unpinned }]);
    await asService(db, `SELECT public.advance_ai_generation_job($1, $2, 'GENERATING', 'gen', 600)`, [unpinned, second.token]);
    await assert.rejects(asService(db, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb)`, [unpinned, second.token, contents]), /source_pin_missing/);
  });
});

describe("migration 035: a missing counter row fails closed (F3)", () => {
  /**
   * Test-only seam, created only in this in-memory database (never in a migration): a BEFORE INSERT
   * trigger that silently drops counter rows of one scope, so the reservation's own insert does not
   * create the row it then reads. Production code cannot reach this state (it inserts and locks both
   * rows in the same transaction); the seam proves the guard's behaviour if it ever did.
   */
  async function suppressCounterInserts(db, scope) {
    await db.exec(`
      CREATE FUNCTION public.test_suppress_quota_counter_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.scope = '${scope}' THEN RETURN NULL; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_suppress_quota_counter_insert BEFORE INSERT ON public.ai_generation_quota_counters
        FOR EACH ROW EXECUTE FUNCTION public.test_suppress_quota_counter_insert();
    `);
  }
  const removeSeam = (db) => db.exec(`
    DROP TRIGGER test_suppress_quota_counter_insert ON public.ai_generation_quota_counters;
    DROP FUNCTION public.test_suppress_quota_counter_insert();
  `);

  it("a missing global counter aborts the claim: no counter row, no increment, job not claimed", async () => {
    const db = await createDatabase("035");
    const job = await insertJob(db, COMPANIES[0]);
    await suppressCounterInserts(db, "global");

    await assert.rejects(claim(db), /ai_generation_quota_counter_missing/);

    assert.deepEqual(await counters(db), []); // the company row inserted in that transaction was rolled back too
    assert.deepEqual(
      (({ status, attempt_count, worker_token }) => ({ status, attempt_count, worker_token }))(await jobRow(db, job)),
      { status: "QUEUED", attempt_count: 0, worker_token: null },
    );
  });

  it("a missing company counter aborts before any increment: an existing global count is unchanged", async () => {
    const db = await createDatabase("035");
    const job = await insertJob(db, COMPANIES[0]);
    await db.query(`INSERT INTO public.ai_generation_quota_counters (scope, quota_date, attempts_claimed) VALUES ('global', (now() AT TIME ZONE 'UTC')::date, 5)`);
    await suppressCounterInserts(db, "company");

    await assert.rejects(claim(db), /ai_generation_quota_counter_missing/);

    const rows = await counters(db);
    assert.equal(globalOf(rows), 5);
    assert.equal(rows.filter((r) => r.scope === "company").length, 0);
    assert.equal((await jobRow(db, job)).status, "QUEUED");
  });

  it("the reservation itself refuses (called directly by service_role) without changing any counter", async () => {
    const db = await createDatabase("035");
    await db.query(`INSERT INTO public.ai_generation_quota_counters (scope, quota_date, attempts_claimed) VALUES ('global', (now() AT TIME ZONE 'UTC')::date, 2)`);
    await suppressCounterInserts(db, "company");

    await assert.rejects(
      asService(db, `SELECT public.reserve_ai_generation_attempt($1, (now() AT TIME ZONE 'UTC')::date, 10, 3)`, [COMPANIES[0].id]),
      /ai_generation_quota_counter_missing/,
    );

    assert.deepEqual((await counters(db)).map((r) => [r.scope, r.attempts_claimed]), [["global", 2]]);
  });

  it("once rows can be created again, the same database reserves and claims normally", async () => {
    const db = await createDatabase("035");
    const job = await insertJob(db, COMPANIES[0]);
    await suppressCounterInserts(db, "global");
    await assert.rejects(claim(db), /ai_generation_quota_counter_missing/);
    await removeSeam(db);

    const result = await claim(db);

    assert.deepEqual(result.jobs, [{ id: job }]);
    const rows = await counters(db);
    assert.equal(globalOf(rows), 1);
    assert.equal(counterOf(rows, COMPANIES[0].id), 1);
  });
});

describe("migration 035: rollback", () => {
  it("restores the migration 017 claim exactly and removes only the quota objects", async () => {
    let before034Claim;
    const db = await createDatabase("035", {
      beforeLast: async (d) => { before034Claim = await functionState(d, "public.claim_ai_generation_jobs(uuid, integer, integer)"); },
    });
    await insertJob(db, COMPANIES[0]);
    await claim(db);
    const jobsBefore = (await db.query(`SELECT to_jsonb(j) AS r FROM public.ai_generation_jobs j ORDER BY id`)).rows;

    await db.exec(rollback035());

    assert.deepEqual(await functionState(db, "public.claim_ai_generation_jobs(uuid, integer, integer)"), before034Claim);
    assert.equal(await functionState(db, "public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer)"), null);
    assert.equal(await functionState(db, "public.reserve_ai_generation_attempt(uuid, date, integer, integer)"), null);
    assert.equal((await db.query(`SELECT to_regclass('public.ai_generation_quota_counters') AS t`)).rows[0].t, null);
    assert.deepEqual((await db.query(`SELECT to_jsonb(j) AS r FROM public.ai_generation_jobs j ORDER BY id`)).rows, jobsBefore);
    // The restored claim works as before (no quotas).
    const { rows } = await asService(db, `SELECT id FROM public.claim_ai_generation_jobs($1, 5, 600)`, [randomUUID()]);
    assert.ok(Array.isArray(rows));
    // And 035 applies again.
    await db.exec(migration035());
    assert.notEqual(await functionState(db, "public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer)"), null);
  });

  it("refuses when migration 035 is not applied", async () => {
    const db = await createDatabase("034");
    await assert.rejects(db.exec(rollback035()), /rollback_035_refused: migration 035 is not \(fully\) applied/);
  });
});
