import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Phase 8 Stage R10.1C: the failed-job list service. The real service runs against an in-memory fake
 * of the RLS-scoped Supabase client that supports exactly the query features the service uses
 * (eq, in, the keyset `or` expression, order, limit), orders timestamps at microsecond precision like
 * PostgreSQL, and records every call. Writes and RPCs are tripwires. The service-role client is a
 * tripwire too: this endpoint must never use it.
 */

type Row = Record<string, unknown>;
type Filter = ["eq" | "in" | "or", string, unknown];
type Call = { table: string; columns: string | null; filters: Filter[]; orders: Array<[string, boolean]>; limit: number | null };
type QueryResult = { data: unknown; error: unknown };
type FakeBuilder = {
  select: (columns: string) => FakeBuilder;
  eq: (column: string, value: unknown) => FakeBuilder;
  in: (column: string, values: unknown[]) => FakeBuilder;
  or: (expression: string) => FakeBuilder;
  order: (column: string, options: { ascending: boolean }) => FakeBuilder;
  limit: (count: number) => FakeBuilder;
  then: (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) => Promise<unknown>;
  insert: () => never;
  update: () => never;
  upsert: () => never;
  delete: () => never;
};
type Fault = { table: string; kind: "error" | "throw" | "malformed" };

const RAW_DB_ERROR = 'ERROR 57014: canceling statement due to statement timeout on relation "audit_logs"';
const KEYSET = /^updated_at\.lt\."([^"]+)",and\(updated_at\.eq\."([^"]+)",id\.lt\."([^"]+)"\)$/;

/** Microseconds since the epoch for a PostgREST timestamptz string (ordering like PostgreSQL). */
function micros(value: unknown): bigint {
  const match = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/.exec(String(value));
  if (!match) throw new Error(`fake: bad timestamp ${String(value)}`);
  const ms = Date.parse(`${match[1]}${match[3]}`);
  return BigInt(ms) * BigInt(1000) + BigInt((match[2] ?? "").padEnd(6, "0"));
}

function compare(column: string, a: unknown, b: unknown): number {
  if (column.endsWith("_at")) {
    const left = micros(a);
    const right = micros(b);
    return left < right ? -1 : left > right ? 1 : 0;
  }
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

/** rlsCompanyId: the session's company; "*" = RLS bypassed (fault model) to prove the explicit filters. */
function createFakeDb(seed: Record<string, Row[]>, options: { rlsCompanyId: string | null; faults?: Fault[] }) {
  const tables = structuredClone(seed);
  const calls: Call[] = [];
  const writes: string[] = [];

  function run(call: Call): QueryResult {
    const fault = options.faults?.find((f) => f.table === call.table);
    if (fault?.kind === "throw") throw new Error("fetch failed: connect ECONNREFUSED db.internal:5432");
    if (fault?.kind === "error") return { data: null, error: { code: "57014", message: RAW_DB_ERROR } };
    if (fault?.kind === "malformed") return { data: { unexpected: true }, error: null };
    let rows = tables[call.table] ?? [];
    if (options.rlsCompanyId !== "*") rows = rows.filter((row) => options.rlsCompanyId !== null && row.company_id === options.rlsCompanyId);
    for (const [op, column, value] of call.filters) {
      if (op === "eq") rows = rows.filter((row) => row[column] === value);
      if (op === "in") rows = rows.filter((row) => (value as unknown[]).includes(row[column]));
      if (op === "or") {
        const match = KEYSET.exec(String(value));
        if (!match || match[1] !== match[2]) throw new Error(`fake: unsupported or() expression ${String(value)}`);
        const [, updatedAt, , id] = match;
        rows = rows.filter((row) => compare("updated_at", row.updated_at, updatedAt) < 0
          || (compare("updated_at", row.updated_at, updatedAt) === 0 && String(row.id) < id));
      }
    }
    rows = [...rows].sort((a, b) => {
      for (const [column, ascending] of call.orders) {
        const result = compare(column, a[column], b[column]);
        if (result !== 0) return ascending ? result : -result;
      }
      return 0;
    });
    if (call.limit !== null) rows = rows.slice(0, call.limit);
    const columns = (call.columns ?? "").split(",").map((column) => column.trim());
    return { data: rows.map((row) => Object.fromEntries(columns.map((column) => [column, row[column]]))), error: null };
  }

  function client() {
    return {
      from(table: string): FakeBuilder {
        const call: Call = { table, columns: null, filters: [], orders: [], limit: null };
        calls.push(call);
        const write = (op: string) => (): never => {
          writes.push(`${op}:${table}`);
          throw new Error("write attempted");
        };
        const builder: FakeBuilder = {
          select(columns) { call.columns = columns; return builder; },
          eq(column, value) { call.filters.push(["eq", column, value]); return builder; },
          in(column, values) { call.filters.push(["in", column, values]); return builder; },
          or(expression) { call.filters.push(["or", "", expression]); return builder; },
          order(column, { ascending }) { call.orders.push([column, ascending]); return builder; },
          limit(count) { call.limit = count; return builder; },
          then: (resolve, reject) => Promise.resolve().then(() => run(call)).then(resolve, reject),
          insert: write("insert"),
          update: write("update"),
          upsert: write("upsert"),
          delete: write("delete"),
        };
        return builder;
      },
      rpc(name: string): never {
        writes.push(`rpc:${name}`);
        throw new Error("rpc attempted");
      },
    };
  }

  return { client, calls, writes };
}

type FakeDb = ReturnType<typeof createFakeDb>;
const mockState: { db: FakeDb | null; adminUsed: string[] } = { db: null, adminUsed: [] };

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(async () => mockState.db!.client()),
  getCurrentProfile: jest.fn(),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => { mockState.adminUsed.push(table); throw new Error("service role must not be used"); },
    rpc: (name: string) => { mockState.adminUsed.push(`rpc:${name}`); throw new Error("service role must not be used"); },
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

import {
  AI_GENERATION_PAUSED_ATTEMPTS_EXHAUSTED_CODE,
  SOURCE_PIN_MESSAGE,
  SOURCE_TEXT_TOO_LARGE_CODE,
  SOURCE_TEXT_TOO_LARGE_MESSAGE,
} from "@/services/ai/ai-job.service";
import { SOURCE_NOT_READY_CODE, SOURCE_NOT_READY_MESSAGE } from "@/services/ai/generation-source-readiness.service";
import { GROUNDING_CONFIDENCE_THRESHOLD } from "@/services/ai/content-validation.service";
import { evaluateGroundingDecision, groundingDecisionSummary } from "@/services/ai/grounding-decision";
import {
  AI_GENERATION_FAILED_AUDIT_ACTION,
  FAILED_JOB_MESSAGES,
  FAILURE_REASONS,
  FAILURE_STAGES,
  FailedJobsInputError,
  FailedJobsReadError,
  decodeFailedJobsCursor,
  encodeFailedJobsCursor,
  failureDiagnosticsFromMetadata,
  parseFailedJobsQuery,
  readFailedAiJobs,
} from "./ai-failed-jobs.service";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const COMPANY_A = "a1000000-0000-4000-8000-0000000000a1";
const COMPANY_B = "b2000000-0000-4000-8000-0000000000b2";
const POLICY_A = "a1000000-0000-4000-8000-00000000f001";
const DOC_A = "a1000000-0000-4000-8000-00000000d001";
const POLICY_B = "b2000000-0000-4000-8000-00000000f002";
const DOC_B = "b2000000-0000-4000-8000-00000000d002";
const SECRET_TEXT = "FULL-POLICY-TEXT-MARKER the warehouse policy text";
const STORAGE_PATH = `${COMPANY_A}/policies/${POLICY_A}/documents/${DOC_A}/handbook.pdf`;
const PIN_HASH = "ab".repeat(32);
const WORKER_TOKEN = "a1000000-0000-4000-8000-00000000ffff";
const RAW_EXCEPTION = "AI provider step \"lessons\" failed: 401 Incorrect API key provided: sk-proj-SECRETKEY123";

const jobId = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
/** Distinct microsecond timestamps, newest for the highest n. */
const at = (n: number) => `2026-11-16T08:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.${String(100000 + n).slice(-6)}+00:00`;

function job(n: number, patch: Row = {}): Row {
  return {
    id: jobId("a1000000", n), company_id: COMPANY_A, policy_id: POLICY_A, policy_document_id: DOC_A, campaign_id: null,
    created_by: "a1000000-0000-4000-8000-0000000000c1", status: "FAILED", last_message: "Generation failed. Please retry.",
    attempt_count: 3, created_at: "2026-11-16T07:00:00.000000+00:00", updated_at: at(n),
    worker_token: WORKER_TOKEN, closed_reason: "attempts_exhausted", source_text_sha256: PIN_HASH, source_extraction_version: 2,
    lease_expires_at: null, generation_requested_at: "2026-11-16T07:00:00+00:00",
    ...patch,
  };
}

function audit(jobRef: string, metadata: unknown, patch: Row = {}): Row {
  return {
    id: `${jobRef.slice(0, 24)}${"e".repeat(12)}`, company_id: COMPANY_A, user_id: "a1000000-0000-4000-8000-0000000000c1",
    action: AI_GENERATION_FAILED_AUDIT_ACTION, entity_type: "ai_generation", entity_id: jobRef, metadata,
    created_at: "2026-11-16T09:00:00.000000+00:00", ...patch,
  };
}

const BLOCKED_DECISION = groundingDecisionSummary(evaluateGroundingDecision(
  { grounded: true, confidence: 0.4, issues: [{ message: "x", severity: "error" }], sourceReferences: [] },
  { threshold: GROUNDING_CONFIDENCE_THRESHOLD, trustedDocumentId: DOC_A },
));

function baseSeed(): Record<string, Row[]> {
  return {
    ai_generation_jobs: [
      job(1),
      job(2, { last_message: RAW_EXCEPTION }),
      job(3, { status: "CANCELLED", closed_reason: "legacy_interrupted" }),
      ...["QUEUED", "ANALYZING", "GENERATING", "VALIDATING", "READY_FOR_REVIEW", "APPROVED", "PUBLISHED", "REJECTED"].map((status, i) => job(10 + i, { status })),
      { ...job(40), id: jobId("b2000000", 40), company_id: COMPANY_B, policy_id: POLICY_B, policy_document_id: DOC_B, updated_at: at(40) },
    ],
    audit_logs: [
      audit(jobId("a1000000", 1), {
        policyId: POLICY_A, policyDocumentId: DOC_A, failureStage: "validation", failureCode: "schema_validation_failed",
        groundingDecision: BLOCKED_DECISION, usage: { inputTokens: 1234, estimatedCost: 0.42 }, source: { totalCharacters: 5000 },
        error: RAW_EXCEPTION, secretHeader: "Bearer sk-live-XYZ", excerpt: SECRET_TEXT,
      }),
      audit(jobId("b2000000", 40), { failureStage: "generation", failureCode: "content_filter" }, { company_id: COMPANY_B }),
    ],
    policies: [
      { id: POLICY_A, company_id: COMPANY_A, title: "Warehouse Safety Policy", description: SECRET_TEXT, status: "active" },
      { id: POLICY_B, company_id: COMPANY_B, title: "Company B Policy", description: null, status: "active" },
    ],
    policy_documents: [
      { id: DOC_A, company_id: COMPANY_A, policy_id: POLICY_A, file_name: "handbook.pdf", storage_path: STORAGE_PATH, extracted_text: SECRET_TEXT, text_sha256: PIN_HASH },
      { id: DOC_B, company_id: COMPANY_B, policy_id: POLICY_B, file_name: "b-secret.pdf", storage_path: "b/secret.pdf", extracted_text: "B", text_sha256: PIN_HASH },
    ],
  };
}

function manyFailed(count: number, start = 100): Row[] {
  return Array.from({ length: count }, (_, i) => job(start + i));
}

function useDb(seed: Record<string, Row[]>, options: { rlsCompanyId?: string | null; faults?: Fault[] } = {}) {
  mockState.db = createFakeDb(seed, { rlsCompanyId: options.rlsCompanyId === undefined ? COMPANY_A : options.rlsCompanyId, faults: options.faults });
  return mockState.db;
}

const read = (input: { limit?: number; cursor?: string | null; company?: string } = {}) =>
  readFailedAiJobs({ verifiedCompanyId: input.company ?? COMPANY_A, limit: input.limit, cursor: input.cursor });

async function allPages(limit: number) {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 100; guard += 1) {
    const page = await read({ limit, cursor });
    ids.push(...page.jobs.map((j) => j.id));
    cursor = page.pagination.nextCursor;
    if (!cursor) return ids;
  }
  throw new Error("pagination did not terminate");
}

beforeEach(() => {
  mockState.db = null;
  mockState.adminUsed = [];
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("status and company filtering", () => {
  it("1 + 2 + 3. returns FAILED jobs only (no CANCELLED, queued, processing, ready, approved, published or rejected)", async () => {
    const db = useDb(baseSeed());
    const page = await read();
    expect(page.jobs.map((j) => j.id)).toEqual([jobId("a1000000", 2), jobId("a1000000", 1)]);
    expect(page.jobs.every((j) => j.status === "FAILED")).toBe(true);
    const jobsRead = db.calls.find((c) => c.table === "ai_generation_jobs")!;
    expect(jobsRead.filters).toEqual([["eq", "company_id", COMPANY_A], ["eq", "status", "FAILED"]]);
  });

  it("4. every read carries an explicit company filter", async () => {
    const db = useDb(baseSeed());
    await read();
    expect(db.calls.map((c) => c.table)).toEqual(["ai_generation_jobs", "policies", "policy_documents", "audit_logs"]);
    for (const c of db.calls) expect(c.filters).toContainEqual(["eq", "company_id", COMPANY_A]);
    const auditRead = db.calls.find((c) => c.table === "audit_logs")!;
    expect(auditRead.filters).toEqual(expect.arrayContaining([
      ["eq", "entity_type", "ai_generation"], ["eq", "action", "AI Generation Failed"],
      ["in", "entity_id", [jobId("a1000000", 2), jobId("a1000000", 1)]],
    ]));
    expect(auditRead.orders).toEqual([["created_at", false], ["id", false]]);
  });

  it("5. no cross-company rows even when the fake client does not enforce RLS", async () => {
    useDb(baseSeed(), { rlsCompanyId: "*" });
    const serialized = JSON.stringify(await read());
    expect(serialized).not.toContain(COMPANY_B);
    expect(serialized).not.toContain(jobId("b2000000", 40));
    expect(serialized).not.toContain("Company B Policy");
    expect(serialized).not.toContain("b-secret.pdf");
    expect(serialized).not.toContain("content_filter");
  });

  it("5b. another company's administrator sees only their own company", async () => {
    useDb(baseSeed(), { rlsCompanyId: COMPANY_B });
    const page = await read({ company: COMPANY_B });
    expect(page.jobs.map((j) => j.id)).toEqual([jobId("b2000000", 40)]);
    expect(page.jobs[0]).toMatchObject({ policyTitle: "Company B Policy", diagnostics: { failureCode: "content_filter" } });
  });

  it("never uses the service-role client", async () => {
    useDb({ ...baseSeed(), ai_generation_jobs: manyFailed(30) });
    await allPages(7);
    expect(mockState.adminUsed).toEqual([]);
  });

  it("selects only the columns the response needs (never the pin, worker token or closed_reason)", async () => {
    const db = useDb(baseSeed());
    await read();
    const columns = db.calls.map((c) => c.columns).join(",");
    for (const forbidden of ["worker_token", "source_text_sha256", "source_extraction_version", "closed_reason", "storage_path", "extracted_text", "text_sha256", "description", "lease_expires_at"]) {
      expect(columns).not.toContain(forbidden);
    }
  });
});

describe("page size", () => {
  it("6. the default page size is 20", async () => {
    const db = useDb({ ...baseSeed(), ai_generation_jobs: manyFailed(25) });
    const page = await read();
    expect(page.jobs).toHaveLength(20);
    expect(page.pagination.limit).toBe(20);
    expect(db.calls[0].limit).toBe(21);
  });

  it("7. the maximum page size is 50", async () => {
    useDb({ ...baseSeed(), ai_generation_jobs: manyFailed(60) });
    const page = await read({ limit: 50 });
    expect(page.jobs).toHaveLength(50);
    expect(page.pagination.nextCursor).not.toBeNull();
  });

  it.each([0, -1, 51, 1000, 2.5, Number.NaN, Infinity])("8. limit %p is rejected before any read", async (limit) => {
    const db = useDb(baseSeed());
    await expect(read({ limit })).rejects.toMatchObject({ name: "FailedJobsInputError", code: "invalid_limit" });
    expect(db.calls).toHaveLength(0);
  });

  it("8b. the query parser accepts only limit and cursor, once each, with a strict numeric limit", () => {
    expect(parseFailedJobsQuery(new URLSearchParams(""))).toEqual({ limit: 20, cursor: null });
    expect(parseFailedJobsQuery(new URLSearchParams("limit=5&cursor=abc"))).toEqual({ limit: 5, cursor: "abc" });
    for (const query of ["limit=0", "limit=-1", "limit=abc", "limit=5.5", "limit=05", "limit=", "limit=1e2", "limit=%2010"]) {
      expect(() => parseFailedJobsQuery(new URLSearchParams(query))).toThrow(FailedJobsInputError);
    }
    for (const query of ["company_id=x", "companyId=x", "limit=5&limit=6", "cursor=a&cursor=b", "status=CANCELLED"]) {
      expect(() => parseFailedJobsQuery(new URLSearchParams(query))).toThrow(expect.objectContaining({ code: "invalid_query" }));
    }
  });
});

describe("cursor pagination", () => {
  it("9 + 14. walks every FAILED job exactly once, in (updated_at DESC, id DESC) order", async () => {
    const rows = manyFailed(23);
    useDb({ ...baseSeed(), ai_generation_jobs: rows });
    const expected = [...rows].sort((a, b) => (a.updated_at! < b.updated_at! ? 1 : -1)).map((r) => r.id);
    expect(await allPages(5)).toEqual(expected);
    expect(await allPages(23)).toEqual(expected);
    expect(await allPages(50)).toEqual(expected);
  });

  it("9b. the cursor carries the last returned row's exact timestamp (microseconds) and id", async () => {
    const db = useDb({ ...baseSeed(), ai_generation_jobs: manyFailed(8) });
    const first = await read({ limit: 3 });
    const last = first.jobs[2];
    expect(decodeFailedJobsCursor(first.pagination.nextCursor!)).toEqual({ updatedAt: last.updatedAt, id: last.id });
    expect(last.updatedAt).toMatch(/\.\d{6}\+00:00$/);
    await read({ limit: 3, cursor: first.pagination.nextCursor });
    const second = db.calls.filter((c) => c.table === "ai_generation_jobs")[1];
    expect(second.filters).toContainEqual(["or", "", `updated_at.lt."${last.updatedAt}",and(updated_at.eq."${last.updatedAt}",id.lt."${last.id}")`]);
  });

  it("13. ties on updated_at are broken by id DESC with no duplicates or gaps", async () => {
    const tie = "2026-11-16T08:30:00.123456+00:00";
    const rows = Array.from({ length: 12 }, (_, i) => job(200 + i, { updated_at: i < 9 ? tie : at(500 + i) }));
    useDb({ ...baseSeed(), ai_generation_jobs: rows });
    const ids = await allPages(4);
    expect(new Set(ids).size).toBe(12);
    // The tied timestamp is the newest, so the nine tied rows come first, by id DESC, across page boundaries.
    const tied = rows.filter((r) => r.updated_at === tie).map((r) => r.id as string).sort().reverse();
    const rest = rows.filter((r) => r.updated_at !== tie).sort((a, b) => (a.updated_at! < b.updated_at! ? 1 : -1)).map((r) => r.id);
    expect(ids).toEqual([...tied, ...rest]);
  });

  it("15. no next cursor when there is no further page (including an exact page fit)", async () => {
    useDb({ ...baseSeed(), ai_generation_jobs: manyFailed(5) });
    expect((await read({ limit: 5 })).pagination.nextCursor).toBeNull();
    expect((await read({ limit: 6 })).pagination.nextCursor).toBeNull();
    useDb({ ...baseSeed(), ai_generation_jobs: [] });
    expect(await read()).toEqual({ jobs: [], pagination: { limit: 20, nextCursor: null } });
  });

  it("10. a cursor that is not canonical base64url is rejected before any read", async () => {
    const db = useDb(baseSeed());
    const valid = encodeFailedJobsCursor({ updatedAt: at(1), id: jobId("a1000000", 1) });
    // "" is not "no cursor": an explicitly empty cursor is invalid. A 1-character tail is never canonical.
    for (const cursor of ["", "not base64!", `${valid}=`, `${valid}==`, `${valid}+`, `${valid}/`, `${valid}A`, "a".repeat(600), "%%%", `${valid}\n`]) {
      await expect(read({ cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    }
    expect(db.calls).toHaveLength(0);
  });

  it("11. a cursor with an invalid decoded structure is rejected", async () => {
    const encode = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
    const id = jobId("a1000000", 1);
    for (const value of [
      "not json", "[]", "null", "42", { u: at(1), i: id }, { v: 2, u: at(1), i: id }, { v: 1, u: at(1), i: id, c: COMPANY_B },
      { v: 1, u: at(1), i: "not-a-uuid" }, { v: 1, u: at(1), i: id.toUpperCase() }, { v: 1, u: at(1), i: `${id}"),or(id.gt."0` },
      { v: 1, u: at(1), i: 7 }, { v: "1", u: at(1), i: id },
    ]) {
      await expect(read({ cursor: encode(value) })).rejects.toMatchObject({ code: "invalid_cursor" });
    }
  });

  it("12. a cursor with an invalid timestamp is rejected", async () => {
    const id = jobId("a1000000", 1);
    for (const u of ["2026-11-16", "2026-13-45T99:99:99+00:00", "yesterday", "2026-11-16T08:00:00", "2026-11-16T08:00:00.1234567+00:00",
      `2026-11-16T08:00:00+00:00",id.gt."0`, 1731744000000, null]) {
      const cursor = Buffer.from(JSON.stringify({ v: 1, u, i: id })).toString("base64url");
      await expect(read({ cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    }
  });

  it("a valid cursor cannot reach another company: it is pagination state only", async () => {
    const db = useDb(baseSeed(), { rlsCompanyId: "*" });
    const foreignCursor = encodeFailedJobsCursor({ updatedAt: at(999), id: jobId("b2000000", 999) });
    const page = await read({ cursor: foreignCursor });
    expect(page.jobs.every((j) => j.id.startsWith("a1000000"))).toBe(true);
    expect(db.calls[0].filters).toContainEqual(["eq", "company_id", COMPANY_A]);
  });
});

describe("diagnostics", () => {
  it("16. maps allowlisted audit diagnostics, including the R9.5 grounding decision", async () => {
    useDb(baseSeed());
    const page = await read();
    const failed = page.jobs.find((j) => j.id === jobId("a1000000", 1))!;
    expect(failed.diagnostics).toEqual({
      recorded: true, failureStage: "validation", failureCode: "schema_validation_failed", reason: null, sourceCheck: null,
      groundingDecision: BLOCKED_DECISION,
    });
    expect(failed).toMatchObject({ policyTitle: "Warehouse Safety Policy", documentFileName: "handbook.pdf", attemptCount: 3 });
  });

  it("16b. maps every reason, source check and provenance code the worker writes", () => {
    expect(failureDiagnosticsFromMetadata({ failureStage: "setup", reason: SOURCE_NOT_READY_CODE, sourceCheck: "source_hash_mismatch" }))
      .toMatchObject({ failureStage: "setup", reason: "source_not_ready", sourceCheck: "source_hash_mismatch" });
    expect(failureDiagnosticsFromMetadata({ failureStage: "setup", reason: "source_pin_mismatch" }).reason).toBe("source_pin_mismatch");
    expect(failureDiagnosticsFromMetadata({ reason: SOURCE_TEXT_TOO_LARGE_CODE }).reason).toBe("source_text_too_large");
    expect(failureDiagnosticsFromMetadata({ reason: AI_GENERATION_PAUSED_ATTEMPTS_EXHAUSTED_CODE }).reason).toBe(AI_GENERATION_PAUSED_ATTEMPTS_EXHAUSTED_CODE);
    expect(failureDiagnosticsFromMetadata({ failureStage: "persistence", failureCode: "provenance_mismatch" }).failureCode).toBe("provenance_mismatch");
    expect(FAILURE_REASONS).toEqual(expect.arrayContaining([SOURCE_NOT_READY_CODE, SOURCE_TEXT_TOO_LARGE_CODE, AI_GENERATION_PAUSED_ATTEMPTS_EXHAUSTED_CODE]));
  });

  it("16c. the stage allowlist matches the worker's AiJobFailureStage type exactly", () => {
    const source = readFileSync(join(process.cwd(), "services/ai/ai-job.service.ts"), "utf8");
    const declared = /type AiJobFailureStage = ([^;]+);/.exec(source)![1].split("|").map((part) => part.trim().replace(/"/g, ""));
    expect([...FAILURE_STAGES]).toEqual(declared);
  });

  it("17 + 18. unknown keys, usage, raw exception text, headers and excerpts are discarded", async () => {
    useDb(baseSeed());
    const serialized = JSON.stringify(await read());
    for (const leak of [RAW_EXCEPTION, "sk-proj", "SECRETKEY", "Bearer", "sk-live", "secretHeader", "usage", "estimatedCost", "inputTokens",
      "totalCharacters", "FULL-POLICY-TEXT-MARKER", "Incorrect API key", "policyDocumentId"]) {
      expect(serialized).not.toContain(leak);
    }
  });

  it("18b. invalid values for allowlisted keys become null rather than passing through", () => {
    const diagnostics = failureDiagnosticsFromMetadata({
      failureStage: "validation; DROP TABLE", failureCode: RAW_EXCEPTION, reason: { nested: "source_not_ready" },
      sourceCheck: ["source_hash_mismatch"], groundingDecision: { outcome: "blocked", reasons: ["MADE_UP"], threshold: 0.7 },
    });
    expect(diagnostics).toEqual({ recorded: true, failureStage: null, failureCode: null, reason: null, sourceCheck: null, groundingDecision: null });
    const decision = { ...BLOCKED_DECISION };
    for (const broken of [
      { ...decision, confidence: 2 }, { ...decision, threshold: -1 }, { ...decision, errorIssueCount: 1.5 }, { ...decision, reasons: "NOT_GROUNDED" },
      { ...decision, reasons: ["NOT_GROUNDED", "NOT_GROUNDED"] }, { ...decision, outcome: "approved" }, { ...decision, referenceCount: undefined },
    ]) {
      expect(failureDiagnosticsFromMetadata({ groundingDecision: broken }).groundingDecision).toBeNull();
    }
    expect(failureDiagnosticsFromMetadata({ groundingDecision: { ...decision, confidence: null } }).groundingDecision?.confidence).toBeNull();
  });

  it("19. a job without a failure audit event is recorded: false with null diagnostics", async () => {
    useDb(baseSeed());
    const page = await read();
    expect(page.jobs.find((j) => j.id === jobId("a1000000", 2))!.diagnostics).toEqual({
      recorded: false, failureStage: null, failureCode: null, reason: null, sourceCheck: null, groundingDecision: null,
    });
  });

  it("19b. the latest failure event wins; other actions and other jobs' events are ignored", async () => {
    const id = jobId("a1000000", 1);
    const seed = baseSeed();
    seed.audit_logs = [
      audit(id, { failureStage: "analysis" }, { id: "a1000000-0000-4000-8000-0000000e0001", created_at: "2026-11-16T09:00:00.000001+00:00" }),
      audit(id, { failureStage: "generation" }, { id: "a1000000-0000-4000-8000-0000000e0002", created_at: "2026-11-16T09:00:00.000002+00:00" }),
      audit(id, { failureStage: "persistence" }, { id: "a1000000-0000-4000-8000-0000000e0003", action: "AI Generation Completed", created_at: "2026-11-16T10:00:00+00:00" }),
      audit(id, { failureStage: "setup" }, { id: "a1000000-0000-4000-8000-0000000e0004", entity_type: "generated_content", created_at: "2026-11-16T10:00:00+00:00" }),
    ];
    useDb(seed);
    const diagnostics = (await read()).jobs.find((j) => j.id === id)!.diagnostics;
    expect(diagnostics.failureStage).toBe("generation");
  });

  it("20. malformed audit metadata cannot crash the service", async () => {
    for (const metadata of [null, "a string", 42, [], [{ failureStage: "setup" }], { failureStage: null }, { groundingDecision: [] }]) {
      const seed = baseSeed();
      seed.audit_logs = [audit(jobId("a1000000", 1), metadata)];
      useDb(seed);
      const page = await read();
      expect(page.jobs.find((j) => j.id === jobId("a1000000", 1))!.diagnostics).toMatchObject({ recorded: true, failureStage: null });
    }
  });

  it("21. last_message is returned only when it is one of the fixed FAILED messages", async () => {
    useDb(baseSeed());
    const page = await read();
    expect(page.jobs.find((j) => j.id === jobId("a1000000", 1))!.lastMessage).toBe("Generation failed. Please retry.");
    expect(page.jobs.find((j) => j.id === jobId("a1000000", 2))!.lastMessage).toBeNull();
  });

  it("21b. the message allowlist is exactly the messages the worker and claim functions write for FAILED jobs", () => {
    const worker = readFileSync(join(process.cwd(), "services/ai/ai-job.service.ts"), "utf8");
    const claim = readFileSync(join(process.cwd(), "supabase/migrations/036_ai_generation_claim_bounded_locking.sql"), "utf8");
    expect(FAILED_JOB_MESSAGES).toEqual(expect.arrayContaining([SOURCE_TEXT_TOO_LARGE_MESSAGE, SOURCE_NOT_READY_MESSAGE, SOURCE_PIN_MESSAGE]));
    expect(worker).toContain(`const FAILED_JOB_MESSAGE = "${FAILED_JOB_MESSAGES[0]}";`);
    expect(worker).toContain(`const TIME_BUDGET_MESSAGE = "${FAILED_JOB_MESSAGES[1]}";`);
    expect(claim).toContain(`'${FAILED_JOB_MESSAGES[2]}'`);
    expect(FAILED_JOB_MESSAGES).toHaveLength(6);
  });
});

describe("output safety and read-only behaviour", () => {
  it("22. the serialized output never contains source text, storage paths, pin hashes, worker tokens or closed_reason", async () => {
    useDb(baseSeed(), { rlsCompanyId: "*" });
    const serialized = JSON.stringify(await read());
    for (const leak of [SECRET_TEXT, STORAGE_PATH, "storage_path", PIN_HASH, "source_text_sha256", WORKER_TOKEN, "worker_token",
      "attempts_exhausted", "closed_reason", "extracted_text"]) {
      expect(serialized).not.toContain(leak);
    }
  });

  it.each([
    ["jobs", "ai_generation_jobs", "error"],
    ["jobs", "ai_generation_jobs", "throw"],
    ["jobs", "ai_generation_jobs", "malformed"],
    ["policies", "policies", "error"],
    ["documents", "policy_documents", "throw"],
    ["audit", "audit_logs", "error"],
  ] as Array<[string, string, Fault["kind"]]>)("23. a %s read failure (%s, %s) becomes a fixed FailedJobsReadError", async (stage, table, kind) => {
    useDb(baseSeed(), { faults: [{ table, kind }] });
    const error = await read().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FailedJobsReadError);
    expect((error as FailedJobsReadError).stage).toBe(stage);
    expect((error as Error).message).toBe(`Failed AI jobs read failed (${stage}).`);
    expect((error as Error).cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toMatch(/57014|statement timeout|ECONNREFUSED/);
  });

  it("23b. an invalid verified company id is refused before any read", async () => {
    const db = useDb(baseSeed());
    await expect(read({ company: "not-a-uuid" })).rejects.toBeInstanceOf(FailedJobsReadError);
    expect(db.calls).toHaveLength(0);
  });

  it("24. no insert, update, upsert, delete or RPC is issued", async () => {
    const db = useDb({ ...baseSeed(), ai_generation_jobs: [...baseSeed().ai_generation_jobs, ...manyFailed(12)] });
    await allPages(4);
    expect(db.writes).toEqual([]);
    expect(mockState.adminUsed).toEqual([]);
  });
});
