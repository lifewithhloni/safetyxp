// Tests for migration 036 (bounded job locking in the quota-aware claim) and its rollback.
// Applies the real migration files 001-036 and the real 036 rollback to an in-process Postgres
// (PGlite) on top of a minimal stub of the Supabase platform. Never connects to a Supabase project or
// any other database, and writes nothing to disk.
//
// PGlite is a single connection: these tests prove the claim loop's logic (batch size, one candidate
// at a time, exhausted-company exclusion, quota reservations, rollback), not real multi-session
// locking, which needs a real PostgreSQL server with several sessions.
//
// PGlite ignores statement_timeout, so the scenario that would loop forever without the exhausted-
// company exclusion runs in a worker thread that is terminated after a wall-clock limit.
// Run: node --test supabase/tests/ai-generation-claim-locking.test.mjs (Jest runs it through the .ts wrapper)
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const ROLLBACKS_DIR = new URL("../rollbacks/", import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
const MIGRATION_036 = "036_ai_generation_claim_bounded_locking.sql";
const ROLLBACK_036 = "036_ai_generation_claim_bounded_locking.rollback.sql";
const ROLLBACK_035 = "035_ai_generation_quotas.rollback.sql";
const GLOBAL = 10;
const COMPANY = 3;
const CLAIM = "public.claim_ai_generation_jobs(uuid, integer, integer, integer, integer)";
const RESERVE = "public.reserve_ai_generation_attempt(uuid, date, integer, integer)";
const LOOP_LIMIT_MS = 120_000;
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
const migration036 = () => readFileSync(new URL(MIGRATION_036, MIGRATIONS_DIR), "utf8");
const rollback036 = () => readFileSync(new URL(ROLLBACK_036, ROLLBACKS_DIR), "utf8");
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
async function createDatabase(through = "036", { beforeLast = async () => {} } = {}) {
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

async function claim(db, { batch = 1, globalLimit = GLOBAL, companyLimit = COMPANY, token = randomUUID() } = {}) {
  const { rows } = await asService(db, `SELECT public.claim_ai_generation_jobs($1, $2, 600, $3, $4) AS r`, [token, batch, globalLimit, companyLimit]);
  return { ...rows[0].r, token };
}
async function counters(db) {
  const { rows } = await db.query(`SELECT scope, company_id, quota_date::text AS day, attempts_claimed FROM public.ai_generation_quota_counters ORDER BY scope, company_id NULLS FIRST, quota_date`);
  return rows;
}
const jobRow = async (db, id) => (await db.query(`SELECT * FROM public.ai_generation_jobs WHERE id = $1`, [id])).rows[0];
const jobJson = async (db, id) => (await db.query(`SELECT to_jsonb(j) AS r FROM public.ai_generation_jobs j WHERE id = $1`, [id])).rows[0].r;
const allJobs = async (db) => (await db.query(`SELECT to_jsonb(j) AS r FROM public.ai_generation_jobs j ORDER BY id`)).rows;
const counterOf = (rows, company) => rows.find((r) => r.scope === "company" && r.company_id === company)?.attempts_claimed ?? 0;
const globalOf = (rows) => rows.find((r) => r.scope === "global")?.attempts_claimed ?? 0;
const setCounter = (db, company, value) => (company
  ? db.query(`INSERT INTO public.ai_generation_quota_counters (scope, company_id, quota_date, attempts_claimed) VALUES ('company', $1, (now() AT TIME ZONE 'UTC')::date, $2)`, [company, value])
  : db.query(`INSERT INTO public.ai_generation_quota_counters (scope, quota_date, attempts_claimed) VALUES ('global', (now() AT TIME ZONE 'UTC')::date, $1)`, [value]));
const ids = (result) => result.jobs.map((j) => j.id);
const isUntouchedQueued = (row) => row.status === "QUEUED" && row.attempt_count === 0 && row.worker_token === null && row.lease_expires_at === null && row.claimed_at === null;

async function functionState(db, signature) {
  const { rows } = await db.query(`
    SELECT pg_catalog.pg_get_functiondef(p.oid) AS definition, md5(replace(p.prosrc, chr(13), '')) AS body_md5,
           p.proacl::text AS acl, p.prosecdef AS definer, p.proconfig::text AS config, p.proowner::regrole::text AS owner,
           p.prorettype::regtype::text AS returns, pg_catalog.pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_catalog.pg_proc p WHERE p.oid = to_regprocedure($1)`, [signature]);
  return rows[0] ?? null;
}
async function counterTableState(db) {
  const { rows } = await db.query(`SELECT relacl::text AS acl, relrowsecurity AS rls, relforcerowsecurity AS force_rls, relowner::regrole::text AS owner,
    (SELECT count(*)::int FROM pg_catalog.pg_policy WHERE polrelid = c.oid) AS policies FROM pg_catalog.pg_class c WHERE c.oid = 'public.ai_generation_quota_counters'::regclass`);
  return rows[0];
}

// ---------------------------------------------------------------------------------------------
// Worker-thread scenario: only exhausted companies (would loop forever without the exclusion).

async function onlyExhaustedCompaniesScenario() {
  const db = await createDatabase("036");
  const [a, b] = COMPANIES;
  const jobs = [await insertJob(db, a), await insertJob(db, b), await insertJob(db, a), await insertJob(db, b)];
  await setCounter(db, a.id, COMPANY);
  await setCounter(db, b.id, COMPANY);
  await setCounter(db, null, 4);
  const before = await allJobs(db);
  const result = await claim(db, { batch: 5 });
  return { result, jobs, counters: await counters(db), unchanged: JSON.stringify(await allJobs(db)) === JSON.stringify(before) };
}

if (!isMainThread && workerData?.scenario === "only-exhausted") {
  parentPort.postMessage(await onlyExhaustedCompaniesScenario());
}

function runInWorker(scenario) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { scenario } });
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error(`claim did not terminate within ${LOOP_LIMIT_MS} ms (infinite loop?)`));
    }, LOOP_LIMIT_MS);
    worker.once("message", (value) => { clearTimeout(timer); worker.terminate(); resolve(value); });
    worker.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
}

// ---------------------------------------------------------------------------------------------

if (isMainThread) {
  describe("migration 036: files and preconditions", () => {
    it("follows migration 035, with a rollback", () => {
      const prefixes = MIGRATIONS.map((name) => name.slice(0, 3));
      assert.equal(new Set(prefixes).size, prefixes.length);
      assert.equal(prefixes.indexOf("036"), prefixes.indexOf("035") + 1);
      assert.ok(readdirSync(ROLLBACKS_DIR).includes(ROLLBACK_036));
    });

    it("keeps every existing job and counter exactly", async () => {
      let jobsBefore, countersBefore;
      const db = await createDatabase("036", {
        beforeLast: async (d) => {
          await insertJob(d, COMPANIES[0]);
          await insertJob(d, COMPANIES[1], { requested: false });
          await setCounter(d, COMPANIES[0].id, 2);
          await setCounter(d, null, 7);
          jobsBefore = await allJobs(d);
          countersBefore = await counters(d);
        },
      });
      assert.deepEqual(await allJobs(db), jobsBefore);
      assert.deepEqual(await counters(db), countersBefore);
    });

    it("refuses to run twice, before 035, or on an unexpected claim, reservation or grant", async () => {
      const applied = await createDatabase("036");
      await assert.rejects(applied.exec(migration036()), /migration_036_refused: the installed claim is not the migration 035 implementation/);

      const early = await createDatabase("034");
      await assert.rejects(early.exec(migration036()), /migration_036_refused: the three-argument claim without quotas exists/);

      const changedClaim = await createDatabase("035");
      const claimDef = (await functionState(changedClaim, CLAIM)).definition;
      await changedClaim.exec(claimDef.replace("'Claimed by AI worker.'", "'Claimed by a changed worker.'"));
      await assert.rejects(changedClaim.exec(migration036()), /migration_036_refused: the installed claim is not the migration 035 implementation/);

      const changedReserve = await createDatabase("035");
      const reserveDef = (await functionState(changedReserve, RESERVE)).definition;
      await changedReserve.exec(reserveDef.replace("return 'reserved';", "return 'reserved' ;"));
      await assert.rejects(changedReserve.exec(migration036()), /migration_036_refused: the installed reservation is not the migration 035 implementation/);

      const extraGrant = await createDatabase("035");
      await extraGrant.exec(`GRANT EXECUTE ON FUNCTION ${CLAIM} TO authenticated`);
      await assert.rejects(extraGrant.exec(migration036()), /migration_036_refused: a quota function is executable by a role other than service_role/);

      const counterGrant = await createDatabase("035");
      await counterGrant.exec(`GRANT SELECT ON public.ai_generation_quota_counters TO service_role`);
      await assert.rejects(counterGrant.exec(migration036()), /migration_036_refused: a role other than the owner has privileges on the quota counters/);
    });
  });

  describe("migration 036: security (unchanged from 035)", () => {
    it("the claim keeps its signature, result type, owner, SECURITY INVOKER, empty search_path and grants", async () => {
      let before;
      const db = await createDatabase("036", { beforeLast: async (d) => { before = await functionState(d, CLAIM); } });
      const after = await functionState(db, CLAIM);
      assert.equal(after.args, "p_worker_token uuid, p_batch_size integer, p_lease_seconds integer, p_global_daily_attempt_limit integer, p_company_daily_attempt_limit integer");
      assert.equal(after.returns, "jsonb");
      assert.equal(after.definer, false);
      assert.equal(after.config, '{"search_path=\\"\\""}');
      assert.equal(after.owner, before.owner);
      assert.equal(after.acl, before.acl);
      assert.notEqual(after.body_md5, before.body_md5);
      const overloads = await db.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_proc WHERE proname = 'claim_ai_generation_jobs' AND pronamespace = 'public'::regnamespace`);
      assert.equal(overloads.rows[0].n, 1);
      for (const [role, expected] of [["anon", false], ["authenticated", false], ["service_role", true]]) {
        const { rows } = await db.query(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`, [role, CLAIM]);
        assert.equal(rows[0].ok, expected, role);
      }
      await assert.rejects(asRole(db, "authenticated", `SELECT public.claim_ai_generation_jobs($1, 1, 600, 10, 3)`, [randomUUID()]), /permission denied/);
      await assert.rejects(asRole(db, "anon", `SELECT public.claim_ai_generation_jobs($1, 1, 600, 10, 3)`, [randomUUID()]), /permission denied/);
    });

    it("the reservation function is unchanged", async () => {
      let before;
      const db = await createDatabase("036", { beforeLast: async (d) => { before = await functionState(d, RESERVE); } });
      assert.deepEqual(await functionState(db, RESERVE), before);
      assert.equal(before.body_md5, "1fe899436d5ad6551d9e108b1d8661ec");
      assert.equal(before.definer, true);
    });

    it("the counter table's owner, RLS, policies and privileges are unchanged; no API role can touch it", async () => {
      let before;
      const db = await createDatabase("036", { beforeLast: async (d) => { before = await counterTableState(d); } });
      assert.deepEqual(await counterTableState(db), before);
      assert.equal(before.rls, true);
      assert.equal(before.policies, 0);
      for (const role of ["anon", "authenticated", "service_role"]) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          const { rows } = await db.query(`SELECT has_table_privilege($1, 'public.ai_generation_quota_counters', $2) AS ok`, [role, privilege]);
          assert.equal(rows[0].ok, false, `${role} ${privilege}`);
        }
      }
    });

    it("still refuses invalid arguments before claiming or counting anything", async () => {
      const db = await createDatabase("036");
      await insertJob(db, COMPANIES[0]);
      for (const [g, c] of [[null, 3], [10, null], [0, 3], [10, 0]]) {
        await assert.rejects(asService(db, `SELECT public.claim_ai_generation_jobs($1, 1, 600, $2, $3)`, [randomUUID(), g, c]), /Daily attempt limits must be positive integers/);
      }
      await assert.rejects(asService(db, `SELECT public.claim_ai_generation_jobs($1, 0, 600, 10, 3)`, [randomUUID()]), /Batch size must be between 1 and 20/);
      await assert.rejects(asService(db, `SELECT public.claim_ai_generation_jobs($1, 21, 600, 10, 3)`, [randomUUID()]), /Batch size must be between 1 and 20/);
      await assert.rejects(asService(db, `SELECT public.claim_ai_generation_jobs(NULL, 1, 600, 10, 3)`), /Worker token is required/);
      assert.deepEqual(await counters(db), []);
    });
  });

  describe("migration 036: one candidate at a time, batch size respected", () => {
    it("batch size 1 with five eligible jobs claims exactly the oldest one and leaves four untouched", async () => {
      const db = await createDatabase("036");
      const jobs = [];
      for (const c of COMPANIES) jobs.push(await insertJob(db, c));
      const result = await claim(db, { batch: 1 });
      assert.deepEqual(ids(result), [jobs[0]]);
      assert.equal(result.global_quota_exhausted, false);
      assert.equal(result.company_quota_skips, 0);
      const claimed = await jobRow(db, jobs[0]);
      assert.equal(claimed.status, "ANALYZING");
      assert.equal(claimed.attempt_count, 1);
      assert.equal(claimed.worker_token, result.token);
      for (const id of jobs.slice(1)) assert.ok(isUntouchedQueued(await jobRow(db, id)));
      const rows = await counters(db);
      assert.equal(globalOf(rows), 1);
      assert.equal(counterOf(rows, COMPANIES[0].id), 1);
      assert.equal(rows.length, 2); // no counter row for a company that was not reached
    });

    it("batch size 3 with five eligible jobs claims exactly the three oldest, once each", async () => {
      const db = await createDatabase("036");
      const jobs = [];
      for (const c of COMPANIES) jobs.push(await insertJob(db, c));
      const result = await claim(db, { batch: 3 });
      assert.deepEqual(ids(result), jobs.slice(0, 3));
      assert.equal(new Set(ids(result)).size, 3);
      for (const id of jobs.slice(0, 3)) assert.equal((await jobRow(db, id)).attempt_count, 1);
      for (const id of jobs.slice(3)) assert.ok(isUntouchedQueued(await jobRow(db, id)));
      const rows = await counters(db);
      assert.equal(globalOf(rows), 3);
      assert.deepEqual(COMPANIES.map((c) => counterOf(rows, c.id)), [1, 1, 1, 0, 0]);
      // A second claim continues with the remaining jobs; nothing is claimed twice.
      const next = await claim(db, { batch: 3 });
      assert.deepEqual(ids(next), jobs.slice(3));
    });

    it("a batch larger than the eligible work claims everything once and stops (no repeat selection)", async () => {
      const db = await createDatabase("036");
      const jobs = [await insertJob(db, COMPANIES[0]), await insertJob(db, COMPANIES[1])];
      const result = await claim(db, { batch: 20 });
      assert.deepEqual(ids(result), jobs);
      assert.equal(globalOf(await counters(db)), 2);
    });

    it("no eligible jobs: nothing claimed, nothing counted, no counter row created", async () => {
      const db = await createDatabase("036");
      await insertJob(db, COMPANIES[0], { requested: false });
      await insertJob(db, COMPANIES[1], { attempts: 3 });
      const result = await claim(db, { batch: 5 });
      assert.deepEqual(result.jobs, []);
      assert.equal(result.global_quota_exhausted, false);
      assert.equal(result.company_quota_skips, 0);
      assert.deepEqual(await counters(db), []);
    });
  });

  describe("migration 036: exhausted companies are excluded, not repeated", () => {
    it("three older jobs of an exhausted company do not block a later eligible company's job", async () => {
      const db = await createDatabase("036");
      const [a, b] = COMPANIES;
      const aJobs = [await insertJob(db, a), await insertJob(db, a), await insertJob(db, a)];
      const bJob = await insertJob(db, b);
      await setCounter(db, a.id, COMPANY);
      await setCounter(db, null, 4);
      const result = await claim(db, { batch: 1 });
      assert.deepEqual(ids(result), [bJob]); // claimed
      assert.equal(result.company_quota_skips, 1); // one company skipped, although it has three jobs
      assert.equal(result.global_quota_exhausted, false);
      for (const id of aJobs) assert.ok(isUntouchedQueued(await jobRow(db, id))); // left eligible, untouched
      const rows = await counters(db);
      assert.equal(counterOf(rows, a.id), COMPANY); // no reservation for the exhausted company
      assert.equal(counterOf(rows, b.id), 1);
      assert.equal(globalOf(rows), 5); // exactly one reservation
    });

    it("only exhausted companies: the claim terminates, claims nothing and counts each company once", async () => {
      const outcome = await runInWorker("only-exhausted");
      assert.deepEqual(outcome.result.jobs, []);
      assert.equal(outcome.result.company_quota_skips, 2); // two companies, four jobs
      assert.equal(outcome.result.global_quota_exhausted, false);
      assert.equal(outcome.unchanged, true); // every job left exactly as it was (still eligible)
      assert.equal(globalOf(outcome.counters), 4);
      assert.equal(counterOf(outcome.counters, COMPANIES[0].id), COMPANY);
      assert.equal(counterOf(outcome.counters, COMPANIES[1].id), COMPANY);
    });

    it("with batch > 1, an exhausted company met mid-batch is skipped once and the batch fills from others", async () => {
      const db = await createDatabase("036");
      const [a, b, c] = COMPANIES;
      const jobs = [await insertJob(db, b), await insertJob(db, a), await insertJob(db, a), await insertJob(db, c), await insertJob(db, b)];
      await setCounter(db, a.id, COMPANY);
      const result = await claim(db, { batch: 3 });
      assert.deepEqual(ids(result), [jobs[0], jobs[3], jobs[4]]);
      assert.equal(result.company_quota_skips, 1);
      assert.ok(isUntouchedQueued(await jobRow(db, jobs[1])));
      assert.ok(isUntouchedQueued(await jobRow(db, jobs[2])));
      const rows = await counters(db);
      assert.equal(globalOf(rows), 3);
      assert.equal(counterOf(rows, b.id), 2);
      assert.equal(counterOf(rows, c.id), 1);
      assert.equal(counterOf(rows, a.id), COMPANY);
    });

    it("a company reaching its limit during the batch is skipped for the rest of that batch", async () => {
      const db = await createDatabase("036");
      const [a, b] = COMPANIES;
      const aJobs = [await insertJob(db, a), await insertJob(db, a), await insertJob(db, a)];
      const bJob = await insertJob(db, b);
      await setCounter(db, a.id, COMPANY - 1);
      const result = await claim(db, { batch: 3 });
      assert.deepEqual(ids(result), [aJobs[0], bJob]);
      assert.equal(result.company_quota_skips, 1);
      assert.ok(isUntouchedQueued(await jobRow(db, aJobs[1])));
      assert.ok(isUntouchedQueued(await jobRow(db, aJobs[2])));
      assert.equal(counterOf(await counters(db), a.id), COMPANY);
    });
  });

  describe("migration 036: global quota", () => {
    it("global quota exhausted mid-batch: earlier claims stay valid, the flag is set, no partial reservation", async () => {
      const db = await createDatabase("036");
      const [a, b, c] = COMPANIES;
      const jobs = [await insertJob(db, a), await insertJob(db, b), await insertJob(db, c)];
      await setCounter(db, null, GLOBAL - 2);
      const result = await claim(db, { batch: 3 });
      assert.deepEqual(ids(result), jobs.slice(0, 2));
      assert.equal(result.global_quota_exhausted, true);
      assert.equal(result.company_quota_skips, 0);
      for (const id of jobs.slice(0, 2)) {
        const row = await jobRow(db, id);
        assert.equal(row.status, "ANALYZING");
        assert.equal(row.worker_token, result.token);
      }
      assert.ok(isUntouchedQueued(await jobRow(db, jobs[2])));
      const rows = await counters(db);
      assert.equal(globalOf(rows), GLOBAL);
      assert.deepEqual([a, b, c].map((x) => counterOf(rows, x.id)), [1, 1, 0]);
    });

    it("an exhausted global quota claims nothing and increments nothing", async () => {
      const db = await createDatabase("036");
      const job = await insertJob(db, COMPANIES[0]);
      await setCounter(db, null, GLOBAL);
      const result = await claim(db, { batch: 5 });
      assert.deepEqual(result.jobs, []);
      assert.equal(result.global_quota_exhausted, true);
      assert.equal(globalOf(await counters(db)), GLOBAL);
      assert.equal(counterOf(await counters(db), COMPANIES[0].id), 0);
      assert.ok(isUntouchedQueued(await jobRow(db, job)));
    });

    it("never exceeds the global (10) or company (3) limits over repeated claims", async () => {
      const db = await createDatabase("036");
      for (const c of COMPANIES) for (let i = 0; i < 3; i += 1) await insertJob(db, c);
      const claimed = [];
      let last;
      for (let i = 0; i < 10; i += 1) {
        last = await claim(db, { batch: 3 });
        claimed.push(...ids(last));
        if (last.jobs.length === 0) break;
      }
      assert.equal(claimed.length, GLOBAL);
      assert.equal(new Set(claimed).size, GLOBAL);
      assert.equal(last.global_quota_exhausted, true);
      const rows = await counters(db);
      assert.equal(globalOf(rows), GLOBAL);
      assert.ok(COMPANIES.every((c) => counterOf(rows, c.id) <= COMPANY));
    });
  });

  describe("migration 036: attempts, recovery and rollback on failure", () => {
    it("an automatic retry consumes another attempt", async () => {
      const db = await createDatabase("036");
      const job = await insertJob(db, COMPANIES[0]);
      const first = await claim(db);
      await asService(db, `SELECT public.fail_ai_generation_job($1, $2, 'retry', true, 0)`, [job, first.token]);
      const second = await claim(db);
      assert.deepEqual(ids(second), [job]);
      assert.equal((await jobRow(db, job)).attempt_count, 2);
      assert.equal(counterOf(await counters(db), COMPANIES[0].id), 2);
    });

    it("a lease recovery consumes another attempt and counts the recovery", async () => {
      const db = await createDatabase("036");
      const job = await insertJob(db, COMPANIES[0]);
      await claim(db);
      await db.query(`UPDATE public.ai_generation_jobs SET lease_expires_at = now() - interval '1 minute' WHERE id = $1`, [job]);
      const recovery = await claim(db);
      assert.deepEqual(ids(recovery), [job]);
      const row = await jobRow(db, job);
      assert.equal(row.attempt_count, 2);
      assert.equal(row.lease_expiry_count, 1);
      assert.equal(counterOf(await counters(db), COMPANIES[0].id), 2);
      // A second expiry is not recovered again: the job is closed, not claimed.
      await db.query(`UPDATE public.ai_generation_jobs SET lease_expires_at = now() - interval '1 minute' WHERE id = $1`, [job]);
      const none = await claim(db);
      assert.deepEqual(none.jobs, []);
      assert.equal((await jobRow(db, job)).status, "FAILED");
    });

    it("a failure after a reservation rolls back every job update and quota increment of the call", async () => {
      const db = await createDatabase("036");
      const [a, b] = COMPANIES;
      const first = await insertJob(db, a);
      const second = await insertJob(db, b);
      await setCounter(db, null, 5);
      const jobsBefore = await allJobs(db);
      const countersBefore = await counters(db);
      // Test-only seam (this in-memory database only): the claim update of the second job fails,
      // after the first job was claimed and both jobs' attempts were reserved in the same call.
      await db.exec(`
        CREATE FUNCTION public.test_fail_claim() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.id = '${second}' AND NEW.status = 'ANALYZING' THEN RAISE EXCEPTION 'test_claim_failure'; END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER test_fail_claim BEFORE UPDATE ON public.ai_generation_jobs FOR EACH ROW EXECUTE FUNCTION public.test_fail_claim();
      `);
      await assert.rejects(claim(db, { batch: 2 }), /test_claim_failure/);
      assert.deepEqual(await allJobs(db), jobsBefore);
      assert.deepEqual(await counters(db), countersBefore);
      assert.ok(isUntouchedQueued(await jobJson(db, first)));

      await db.exec(`DROP TRIGGER test_fail_claim ON public.ai_generation_jobs; DROP FUNCTION public.test_fail_claim();`);
      const result = await claim(db, { batch: 2 });
      assert.deepEqual(ids(result), [first, second]);
      assert.equal(globalOf(await counters(db)), 7);
    });

    it("claims stay compatible with source pinning: a claimed pinned job completes", async () => {
      const db = await createDatabase("036");
      const job = await insertJob(db, COMPANIES[0]);
      const { token } = await claim(db);
      await asService(db, `SELECT public.advance_ai_generation_job($1, $2, 'GENERATING', 'gen', 600)`, [job, token]);
      const types = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];
      const contents = JSON.stringify(types.map((t) => ({ content_type: t, content: { version: 1, source_text_sha256: sha(TEXT), source_extraction_version: 2, data: { t } } })));
      const done = await asService(db, `SELECT public.complete_ai_generation_job($1, $2, $3::jsonb) AS r`, [job, token, contents]);
      assert.equal(done.rows[0].r, "completed");
    });
  });

  describe("migration 036: rollback", () => {
    it("restores the migration 035 claim exactly and changes nothing else", async () => {
      let claim035, reserve035, counters035;
      const db = await createDatabase("036", {
        beforeLast: async (d) => {
          claim035 = await functionState(d, CLAIM);
          reserve035 = await functionState(d, RESERVE);
          counters035 = await counterTableState(d);
        },
      });
      assert.equal(claim035.body_md5, "f3fb5846415ce0ec90089afd31fc2233");
      await insertJob(db, COMPANIES[0]);
      await claim(db);
      const jobsBefore = await allJobs(db);
      const countRowsBefore = await counters(db);

      await db.exec(rollback036());

      assert.deepEqual(await functionState(db, CLAIM), claim035);
      assert.deepEqual(await functionState(db, RESERVE), reserve035);
      assert.deepEqual(await counterTableState(db), counters035);
      assert.deepEqual(await allJobs(db), jobsBefore);
      assert.deepEqual(await counters(db), countRowsBefore);
      // 036 applies again, and the documented order (036 first, then 035) works.
      await db.exec(migration036());
      await db.exec(rollback036());
      await db.exec(rollback035());
      assert.notEqual(await functionState(db, "public.claim_ai_generation_jobs(uuid, integer, integer)"), null);
    });

    it("refuses when migration 036 is not applied", async () => {
      const db = await createDatabase("035");
      await assert.rejects(db.exec(rollback036()), /rollback_036_refused: the installed claim is not the migration 036 implementation/);
      const early = await createDatabase("034");
      await assert.rejects(early.exec(rollback036()), /rollback_036_refused: migration 035 objects are missing/);
    });
  });
}
