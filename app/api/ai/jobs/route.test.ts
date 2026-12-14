import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

/**
 * Phase 8 Stage R10.1C: GET /api/ai/jobs (failed AI generation jobs).
 *
 * The real route, authentication guard (requireAuthenticatedRole), in-memory rate limiter and
 * failed-jobs service run. Only the RLS-scoped Supabase client (an in-memory fake with RLS by
 * company, eq/in/keyset-or/order/limit, and write/RPC tripwires), the session profile and Sentry are
 * replaced. The service-role client is a tripwire: this route must never use it.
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
type Fault = { table: string; kind: "error" | "throw" };

const RAW_DB_ERROR = 'ERROR 42P01: relation "audit_logs" does not exist; SELECT metadata FROM audit_logs';
const RAW_NETWORK_ERROR = "fetch failed: connect ECONNREFUSED db.internal.example:5432";
const KEYSET = /^updated_at\.lt\."([^"]+)",and\(updated_at\.eq\."([^"]+)",id\.lt\."([^"]+)"\)$/;

function micros(value: unknown): bigint {
  const match = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/.exec(String(value));
  if (!match) throw new Error(`fake: bad timestamp ${String(value)}`);
  return BigInt(Date.parse(`${match[1]}${match[3]}`)) * BigInt(1000) + BigInt((match[2] ?? "").padEnd(6, "0"));
}
function compare(column: string, a: unknown, b: unknown): number {
  if (column.endsWith("_at")) {
    const left = micros(a);
    const right = micros(b);
    return left < right ? -1 : left > right ? 1 : 0;
  }
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function createFakeDb(seed: Record<string, Row[]>, options: { rlsCompanyId: string | null; faults?: Fault[] }) {
  const tables = structuredClone(seed);
  const calls: Call[] = [];
  const writes: string[] = [];

  function run(call: Call): QueryResult {
    const fault = options.faults?.find((f) => f.table === call.table);
    if (fault?.kind === "throw") throw new Error(RAW_NETWORK_ERROR);
    if (fault?.kind === "error") return { data: null, error: { code: "42P01", message: RAW_DB_ERROR, hint: "check the schema" } };
    let rows = (tables[call.table] ?? []).filter((row) => options.rlsCompanyId !== null && row.company_id === options.rlsCompanyId);
    for (const [op, column, value] of call.filters) {
      if (op === "eq") rows = rows.filter((row) => row[column] === value);
      if (op === "in") rows = rows.filter((row) => (value as unknown[]).includes(row[column]));
      if (op === "or") {
        const match = KEYSET.exec(String(value));
        if (!match || match[1] !== match[2]) throw new Error(`fake: unsupported or() expression ${String(value)}`);
        rows = rows.filter((row) => compare("updated_at", row.updated_at, match[1]) < 0
          || (compare("updated_at", row.updated_at, match[1]) === 0 && String(row.id) < match[3]));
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
const mockState: { db: FakeDb | null; profile: Row | null; adminUsed: string[] } = { db: null, profile: null, adminUsed: [] };

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(async () => mockState.db!.client()),
  getCurrentProfile: jest.fn(async () => mockState.profile),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => { mockState.adminUsed.push(table); throw new Error("service role must not be used"); },
    rpc: (name: string) => { mockState.adminUsed.push(`rpc:${name}`); throw new Error("service role must not be used"); },
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

import { reportServerError } from "@/lib/security/sentry-server";
import { decodeFailedJobsCursor, encodeFailedJobsCursor } from "@/services/ai/ai-failed-jobs.service";
import { GET } from "./route";

const sentryMock = reportServerError as unknown as jest.Mock;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const COMPANY_A = "c1000000-0000-4000-8000-0000000000a1";
const COMPANY_B = "c2000000-0000-4000-8000-0000000000b2";
const POLICY_A = "c1000000-0000-4000-8000-00000000f001";
const DOC_A = "c1000000-0000-4000-8000-00000000d001";
const POLICY_B = "c2000000-0000-4000-8000-00000000f002";
const DOC_B = "c2000000-0000-4000-8000-00000000d002";
const WORKER_TOKEN = "c1000000-0000-4000-8000-00000000ffff";
const PIN_HASH = "cd".repeat(32);
const STORAGE_PATH = `${COMPANY_A}/policies/${POLICY_A}/documents/${DOC_A}/handbook.pdf`;
const SECRET_TEXT = "ROUTE-POLICY-TEXT-MARKER confidential procedure";
const RAW_EXCEPTION = "OpenAI 429: Rate limit reached for org-SECRETORG; request id req_abc123";

const ADMIN = { id: "c1000000-0000-4000-8000-0000000000e1", company_id: COMPANY_A, role: "admin", email: "a@example.test", first_name: "A", last_name: "Admin" };
const SUPER_ADMIN = { ...ADMIN, id: "c1000000-0000-4000-8000-0000000000e2", role: "super_admin" };
const EMPLOYEE = { ...ADMIN, id: "c1000000-0000-4000-8000-0000000000e3", role: "employee" };

const jobId = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const at = (n: number) => `2026-11-16T09:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.${String(200000 + n).slice(-6)}+00:00`;

function job(company: "A" | "B", n: number, patch: Row = {}): Row {
  const a = company === "A";
  return {
    id: jobId(a ? "c1000000" : "c2000000", n), company_id: a ? COMPANY_A : COMPANY_B, policy_id: a ? POLICY_A : POLICY_B,
    policy_document_id: a ? DOC_A : DOC_B, status: "FAILED", last_message: "Generation failed. Please retry.", attempt_count: 2,
    created_at: "2026-11-16T08:00:00+00:00", updated_at: at(n), worker_token: WORKER_TOKEN, closed_reason: "attempts_exhausted",
    source_text_sha256: PIN_HASH, source_extraction_version: 2, ...patch,
  };
}

function seed(): Record<string, Row[]> {
  return {
    ai_generation_jobs: [
      ...Array.from({ length: 7 }, (_, i) => job("A", i + 1)),
      job("A", 20, { status: "CANCELLED" }),
      job("A", 21, { status: "READY_FOR_REVIEW" }),
      job("A", 22, { status: "QUEUED" }),
      job("B", 30),
      job("B", 31),
    ],
    audit_logs: [
      {
        id: "c1000000-0000-4000-8000-0000000ee001", company_id: COMPANY_A, action: "AI Generation Failed", entity_type: "ai_generation",
        entity_id: jobId("c1000000", 7), created_at: "2026-11-16T10:00:00+00:00",
        metadata: { failureStage: "generation", failureCode: "max_output_tokens", error: RAW_EXCEPTION, usage: { estimatedCost: 1.23 }, excerpt: SECRET_TEXT },
      },
      {
        id: "c2000000-0000-4000-8000-0000000ee002", company_id: COMPANY_B, action: "AI Generation Failed", entity_type: "ai_generation",
        entity_id: jobId("c2000000", 31), created_at: "2026-11-16T10:00:00+00:00", metadata: { failureStage: "setup", reason: "source_not_ready" },
      },
    ],
    policies: [
      { id: POLICY_A, company_id: COMPANY_A, title: "Warehouse Safety Policy", description: SECRET_TEXT },
      { id: POLICY_B, company_id: COMPANY_B, title: "Company B Confidential Policy", description: null },
    ],
    policy_documents: [
      { id: DOC_A, company_id: COMPANY_A, file_name: "handbook.pdf", storage_path: STORAGE_PATH, extracted_text: SECRET_TEXT },
      { id: DOC_B, company_id: COMPANY_B, file_name: "company-b.pdf", storage_path: "b/secret.pdf", extracted_text: "B" },
    ],
  };
}

let ipCounter = 0;
function call(query = "", ip = `198.51.100.${++ipCounter}`) {
  const request = new NextRequest(`https://example.com/api/ai/jobs${query}`, { method: "GET", headers: { host: "example.com", "x-forwarded-for": ip } });
  return GET(request);
}

function useDb(options: { rlsCompanyId?: string | null; faults?: Fault[] } = {}) {
  mockState.db = createFakeDb(seed(), { rlsCompanyId: options.rlsCompanyId === undefined ? COMPANY_A : options.rlsCompanyId, faults: options.faults });
  return mockState.db;
}

type JobBody = { id: string; status: string; diagnostics: Record<string, unknown>; lastMessage: string | null };

beforeEach(() => {
  mockState.profile = ADMIN;
  mockState.adminUsed = [];
  useDb();
  sentryMock.mockClear();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("authentication and authorisation", () => {
  it("1. an unauthenticated request gets 401 and reads nothing", async () => {
    mockState.profile = null;
    const response = await call();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized." });
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("2. a wrong role gets 403 and reads nothing", async () => {
    mockState.profile = EMPLOYEE;
    const response = await call();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Forbidden." });
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("3. an admin gets their company's FAILED jobs, newest first, with safe diagnostics", async () => {
    const response = await call();
    expect(response.status).toBe(200);
    const body = await response.json() as { success: boolean; jobs: JobBody[]; pagination: unknown };
    expect(body.success).toBe(true);
    expect(body.jobs.map((j) => j.id)).toEqual([7, 6, 5, 4, 3, 2, 1].map((n) => jobId("c1000000", n)));
    expect(body.jobs.every((j) => j.status === "FAILED")).toBe(true);
    expect(body.jobs[0]).toMatchObject({
      policyId: POLICY_A, policyTitle: "Warehouse Safety Policy", documentId: DOC_A, documentFileName: "handbook.pdf",
      attemptCount: 2, lastMessage: "Generation failed. Please retry.",
      diagnostics: { recorded: true, failureStage: "generation", failureCode: "max_output_tokens", reason: null, sourceCheck: null, groundingDecision: null },
    });
    expect(body.jobs[1].diagnostics).toMatchObject({ recorded: false });
    expect(body.pagination).toEqual({ limit: 20, nextCursor: null });
    expect(mockState.adminUsed).toEqual([]);
  });

  it("4. a super-admin stays scoped to their own company (K4)", async () => {
    mockState.profile = SUPER_ADMIN;
    const body = await (await call()).json() as { jobs: JobBody[] };
    expect(body.jobs).toHaveLength(7);
    expect(body.jobs.every((j) => j.id.startsWith("c1000000"))).toBe(true);
    for (const c of mockState.db!.calls) expect(c.filters).toContainEqual(["eq", "company_id", COMPANY_A]);
  });

  it("5. the company id cannot be overridden by query parameters", async () => {
    for (const query of [`?company_id=${COMPANY_B}`, `?companyId=${COMPANY_B}`, `?limit=5&company_id=${COMPANY_B}`, "?status=CANCELLED"]) {
      const response = await call(query);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid query parameters." });
    }
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("9. other companies' records never appear", async () => {
    const text = await (await call("?limit=50")).text();
    for (const leak of [COMPANY_B, "c2000000", "Company B Confidential Policy", "company-b.pdf", "source_not_ready"]) {
      expect(text).not.toContain(leak);
    }
  });
});

describe("pagination parameters", () => {
  it("6. valid limit and cursor are passed through and paginate correctly", async () => {
    const first = await (await call("?limit=3")).json() as { jobs: JobBody[]; pagination: { limit: number; nextCursor: string } };
    expect(first.jobs.map((j) => j.id)).toEqual([7, 6, 5].map((n) => jobId("c1000000", n)));
    expect(first.pagination.limit).toBe(3);
    expect(decodeFailedJobsCursor(first.pagination.nextCursor)).toEqual({ updatedAt: at(5), id: jobId("c1000000", 5) });
    expect(mockState.db!.calls[0].limit).toBe(4);

    const second = await (await call(`?limit=3&cursor=${first.pagination.nextCursor}`)).json() as { jobs: JobBody[]; pagination: { nextCursor: string } };
    expect(second.jobs.map((j) => j.id)).toEqual([4, 3, 2].map((n) => jobId("c1000000", n)));
    const third = await (await call(`?limit=3&cursor=${second.pagination.nextCursor}`)).json() as { jobs: JobBody[]; pagination: { nextCursor: string | null } };
    expect(third.jobs.map((j) => j.id)).toEqual([jobId("c1000000", 1)]);
    expect(third.pagination.nextCursor).toBeNull();
  });

  it("7. an invalid limit gets a safe 400 without any read", async () => {
    for (const query of ["?limit=0", "?limit=51", "?limit=-5", "?limit=abc", "?limit=2.5", "?limit=", "?limit=5&limit=6"]) {
      const response = await call(query);
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const body = await response.json() as { error: string };
      expect(["Invalid limit.", "Invalid query parameters."]).toContain(body.error);
    }
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("8. an invalid cursor gets a safe 400 that does not echo the input, without any read", async () => {
    const injected = Buffer.from(JSON.stringify({ v: 1, u: `2026-11-16T09:00:00+00:00",id.gt."0`, i: jobId("c1000000", 1) })).toString("base64url");
    const foreignShape = Buffer.from(JSON.stringify({ v: 1, u: at(1), i: jobId("c1000000", 1), companyId: COMPANY_B })).toString("base64url");
    for (const cursor of ["garbage!", "e30", injected, foreignShape, `${encodeFailedJobsCursor({ updatedAt: at(1), id: jobId("c1000000", 1) })}=`]) {
      const response = await call(`?cursor=${encodeURIComponent(cursor)}`);
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).toBe(JSON.stringify({ error: "Invalid cursor." }));
    }
    expect(mockState.db!.calls).toHaveLength(0);
  });
});

describe("rate limiting and caching", () => {
  it("10. the 61st request in a minute from one address gets 429 before authentication or any read", async () => {
    const ip = "203.0.113.251";
    for (let i = 0; i < 60; i += 1) expect((await call("", ip)).status).toBe(200);
    const db = useDb();
    const response = await call("", ip);
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(db.calls).toHaveLength(0);
  });

  it("11. a successful response is marked Cache-Control: no-store", async () => {
    expect((await call()).headers.get("Cache-Control")).toBe("no-store");
  });

  it("12. every error response is marked Cache-Control: no-store", async () => {
    expect((await call("?limit=0")).headers.get("Cache-Control")).toBe("no-store");
    expect((await call("?cursor=bad!")).headers.get("Cache-Control")).toBe("no-store");
    mockState.profile = EMPLOYEE;
    expect((await call()).headers.get("Cache-Control")).toBe("no-store");
    mockState.profile = null;
    expect((await call()).headers.get("Cache-Control")).toBe("no-store");
    mockState.profile = ADMIN;
    useDb({ faults: [{ table: "ai_generation_jobs", kind: "error" }] });
    expect((await call()).headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("safe failures and sanitisation", () => {
  it.each<[string, Fault]>([
    ["jobs read error", { table: "ai_generation_jobs", kind: "error" }],
    ["jobs network failure", { table: "ai_generation_jobs", kind: "throw" }],
    ["policies read error", { table: "policies", kind: "error" }],
    ["documents network failure", { table: "policy_documents", kind: "throw" }],
    ["audit read error", { table: "audit_logs", kind: "error" }],
  ])("13. a %s returns the fixed 500 with no database detail", async (_label, fault) => {
    useDb({ faults: [fault] });
    const response = await call();
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).toBe(JSON.stringify({ error: "Failed jobs could not be loaded." }));
    for (const leak of ["42P01", "relation", "SELECT", "ECONNREFUSED", "schema", "audit_logs"]) expect(text).not.toContain(leak);
    expect(sentryMock).toHaveBeenCalledTimes(1);
    const [reported, context] = sentryMock.mock.calls[0] as [Error, Record<string, unknown>];
    expect(reported.message).toMatch(/^Failed AI jobs read failed \((jobs|policies|documents|audit)\)\.$/);
    expect(reported.cause).toBeUndefined();
    expect(context).toMatchObject({ component: "api", operation: "ai_failed_jobs_read" });
  });

  it("14. the serialized response contains no forbidden field or raw exception content", async () => {
    const text = await (await call("?limit=50")).text();
    for (const leak of [WORKER_TOKEN, "worker_token", PIN_HASH, "source_text_sha256", "source_extraction_version", "closed_reason",
      "attempts_exhausted", STORAGE_PATH, "storage_path", SECRET_TEXT, "extracted_text", RAW_EXCEPTION, "SECRETORG", "req_abc123",
      "estimatedCost", "usage", "metadata", "company_id", "last_message"]) {
      expect(text).not.toContain(leak);
    }
  });

  it("15. the route issues no write or RPC and never uses the service role", async () => {
    await call("?limit=2");
    await call("?limit=50");
    expect(mockState.db!.writes).toEqual([]);
    expect(mockState.adminUsed).toEqual([]);
  });
});
