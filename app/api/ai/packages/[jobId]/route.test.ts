import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";

/**
 * Phase 8 Stage R10.1B: GET /api/ai/packages/[jobId].
 *
 * The real route, the real authentication guard (requireAuthenticatedRole), the real in-memory rate
 * limiter, the real package read service and the real R10.1A evaluator run. Only the two Supabase
 * clients (an in-memory fake modelling RLS, migration 015's column grant on the job pin, column
 * projection and write/RPC tripwires), the session profile and Sentry are replaced.
 */

type Row = Record<string, unknown>;
type ClientKind = "user" | "admin";
type Call = { client: ClientKind; table: string; op: string; columns: string | null; filters: Array<[string, unknown]> };
type Fault = { client?: ClientKind; table: string; kind: "error" | "throw" };
type QueryResult = { data: unknown; error: unknown };
type FakeBuilder = {
  select: (columns: string) => FakeBuilder;
  eq: (column: string, value: unknown) => FakeBuilder;
  maybeSingle: () => Promise<QueryResult>;
  then: (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) => Promise<unknown>;
  insert: () => never;
  update: () => never;
  upsert: () => never;
  delete: () => never;
};

const RAW_DB_ERROR = 'ERROR: canceling statement due to statement timeout; SELECT extracted_text FROM policy_documents';
const RAW_NETWORK_ERROR = "fetch failed: connect ECONNREFUSED db.internal.example:5432";
const USER_JOB_COLUMNS = new Set([
  "id", "company_id", "policy_id", "policy_document_id", "campaign_id", "created_by", "status", "last_message", "attempt_count", "created_at", "updated_at",
]);

function createFakeDb(seed: Record<string, Row[]>, options: { rlsCompanyId: string | null; faults?: Fault[] }) {
  const tables = structuredClone(seed);
  const calls: Call[] = [];
  const writes: string[] = [];

  function run(call: Call, single: boolean): QueryResult {
    const fault = options.faults?.find((f) => f.table === call.table && (!f.client || f.client === call.client));
    if (fault?.kind === "throw") throw new Error(RAW_NETWORK_ERROR);
    if (fault?.kind === "error") return { data: null, error: { code: "57014", message: RAW_DB_ERROR, details: "relation generated_content" } };
    const columns = (call.columns ?? "*").split(",").map((column) => column.trim());
    if (call.client === "user" && call.table === "ai_generation_jobs" && columns.some((column) => !USER_JOB_COLUMNS.has(column))) {
      return { data: null, error: { code: "42501", message: "permission denied for table ai_generation_jobs" } };
    }
    let rows = tables[call.table] ?? [];
    if (call.client === "user") rows = rows.filter((row) => options.rlsCompanyId !== null && row.company_id === options.rlsCompanyId);
    rows = rows.filter((row) => call.filters.every(([column, value]) => row[column] === value));
    const projected = rows.map((row) => Object.fromEntries(columns.map((column) => [column, row[column]])));
    if (!single) return { data: projected, error: null };
    if (projected.length > 1) return { data: null, error: { code: "PGRST116", message: "multiple rows returned" } };
    return { data: projected[0] ?? null, error: null };
  }

  function client(kind: ClientKind) {
    return {
      from(table: string): FakeBuilder {
        const call: Call = { client: kind, table, op: "none", columns: null, filters: [] };
        calls.push(call);
        const write = (op: string) => (): never => {
          writes.push(`${kind}:${op}:${table}`);
          throw new Error("write attempted");
        };
        const builder: FakeBuilder = {
          select(columns) { call.op = "select"; call.columns = columns; return builder; },
          eq(column, value) { call.filters.push([column, value]); return builder; },
          maybeSingle: async () => run(call, true),
          then: (resolve, reject) => Promise.resolve().then(() => run(call, false)).then(resolve, reject),
          insert: write("insert"),
          update: write("update"),
          upsert: write("upsert"),
          delete: write("delete"),
        };
        return builder;
      },
      rpc(name: string): never {
        writes.push(`${kind}:rpc:${name}`);
        throw new Error("rpc attempted");
      },
    };
  }

  return { client, calls, writes };
}

type FakeDb = ReturnType<typeof createFakeDb>;
const mockState: { db: FakeDb | null; profile: Row | null } = { db: null, profile: null };

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(async () => mockState.db!.client("user")),
  getCurrentProfile: jest.fn(async () => mockState.profile),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => mockState.db!.client("admin").from(table),
    rpc: (name: string) => mockState.db!.client("admin").rpc(name),
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

import { reportServerError } from "@/lib/security/sentry-server";
import { buildGeneratedContentEntries } from "@/services/ai/ai-job.service";
import type { AiGeneratedPayload } from "@/services/ai/ai-schemas";
import { provenanceFromJobPin } from "@/services/ai/generated-content-provenance";
import { PACKAGE_CONTENT_TYPES } from "@/services/ai/package-review-eligibility";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { GET } from "./route";

const sentryMock = reportServerError as unknown as jest.Mock;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const COMPANY_A = "c1000000-0000-4000-8000-0000000000a1";
const COMPANY_B = "c2000000-0000-4000-8000-0000000000b2";
const POLICY_A = "c1000000-0000-4000-8000-00000000f001";
const POLICY_B = "c2000000-0000-4000-8000-00000000f002";
const DOC_A = "c1000000-0000-4000-8000-00000000d001";
const DOC_B = "c2000000-0000-4000-8000-00000000d002";
const JOB_A = "c1000000-0000-4000-8000-00000000a001";
const JOB_B = "c2000000-0000-4000-8000-00000000b001";
const STORAGE_PATH = `${COMPANY_A}/policies/${POLICY_A}/documents/${DOC_A}/handbook.pdf`;
const SOURCE_TEXT = [
  "1. Purpose and Scope",
  "This policy applies to every employee working on the warehouse floor.",
  "Report all safety hazards immediately",
  "ROUTE-FULL-TEXT-MARKER: the rest of the policy.",
].join("\n");
const PIN = provenanceFromJobPin(sourcePinFor(SOURCE_TEXT))!;

const ADMIN = { id: "c1000000-0000-4000-8000-0000000000e1", company_id: COMPANY_A, role: "admin", email: "a@example.test", first_name: "A", last_name: "Admin" };
const SUPER_ADMIN = { ...ADMIN, id: "c1000000-0000-4000-8000-0000000000e2", role: "super_admin" };
const EMPLOYEE = { ...ADMIN, id: "c1000000-0000-4000-8000-0000000000e3", role: "employee" };

function payload(doc: string): AiGeneratedPayload {
  const ref = { sourceDocumentId: doc, sourceSection: "1. Purpose and Scope", sourcePage: null, sourceExcerpt: "This policy applies to every employee working on the warehouse floor.", sourceReference: "Policy - 1" };
  return {
    analysis: { title: "Policy", summary: "Rules.", topics: ["Hazards"], learningObjectives: ["Report"], keyRules: ["Report hazards"], riskAreas: [], importantWarnings: [], sections: [], ambiguities: [] },
    summary: { shortSummary: "Report hazards.", keyTakeaways: ["Report"], importantWarnings: [] },
    learningObjectives: ["Report hazards"],
    lessons: [{ id: "lesson-1", title: "Hazards", description: "d", content: "c", estimatedMinutes: 5, learningObjectives: ["Report"], order: 1, sourceReferences: [ref], status: "UNDER_REVIEW" }],
    quizQuestions: [{ id: "q-1", question: "When?", options: ["Now", "Later"], correctAnswer: "Now", explanation: "e", difficulty: "Easy", xpReward: 10, sourceReference: ref, status: "UNDER_REVIEW" }],
    scenarios: [{ id: "s-1", title: "Exit", situation: "s", options: ["A", "B"], correctResponse: "A", explanation: "e", learningObjective: "o", sourceReference: ref, xpReward: 20, status: "UNDER_REVIEW" }],
    flashcards: [{ id: "f-1", front: "F", back: "B", category: "C", difficulty: "Easy", sourceReference: ref, status: "UNDER_REVIEW" }],
    keyRules: [{ id: "r-1", rule: "Report hazards", category: "C", sourceReference: ref, status: "UNDER_REVIEW" }],
    grounding: { grounded: true, confidence: 0.9, issues: [{ message: "Minor wording difference", severity: "warning" }], sourceReferences: [ref] },
  };
}

function contentRows(jobId: string, companyId: string, policyId: string, docId: string, prefix: string): Row[] {
  return buildGeneratedContentEntries(payload(docId), PIN).map((entry, index) => ({
    id: `${prefix}${index + 1}`, job_id: jobId, company_id: companyId, policy_id: policyId, source_document_id: docId,
    content_type: entry.content_type, status: "UNDER_REVIEW", content: entry.content,
    content_sha256: createHash("sha256").update(JSON.stringify(entry.content)).digest("hex"), created_at: "2026-11-16T08:00:00.000Z",
  }));
}

function job(id: string, companyId: string, policyId: string, docId: string): Row {
  return {
    id, company_id: companyId, policy_id: policyId, policy_document_id: docId, status: "READY_FOR_REVIEW", attempt_count: 1,
    last_message: "Ready for review.", created_at: "2026-11-16T07:59:00.000Z", updated_at: "2026-11-16T08:00:00.000Z",
    worker_token: "c1000000-0000-4000-8000-00000000ffff", ...sourcePinFor(SOURCE_TEXT),
  };
}

function seed(): Record<string, Row[]> {
  return {
    ai_generation_jobs: [job(JOB_A, COMPANY_A, POLICY_A, DOC_A), job(JOB_B, COMPANY_B, POLICY_B, DOC_B)],
    generated_content: [
      ...contentRows(JOB_A, COMPANY_A, POLICY_A, DOC_A, "c1000000-0000-4000-8000-0000000c000"),
      ...contentRows(JOB_B, COMPANY_B, POLICY_B, DOC_B, "c2000000-0000-4000-8000-0000000c000"),
    ],
    policies: [
      { id: POLICY_A, company_id: COMPANY_A, title: "Warehouse Safety Policy", status: "active" },
      { id: POLICY_B, company_id: COMPANY_B, title: "Company B Policy", status: "active" },
    ],
    policy_documents: [
      { id: DOC_A, company_id: COMPANY_A, policy_id: POLICY_A, file_name: "handbook.pdf", file_type: "application/pdf", file_size: 1000, page_count: 2, storage_path: STORAGE_PATH, ...readyV2Source(SOURCE_TEXT) },
      { id: DOC_B, company_id: COMPANY_B, policy_id: POLICY_B, file_name: "b.pdf", file_type: "application/pdf", file_size: 1000, page_count: 2, storage_path: "b/secret.pdf", ...readyV2Source(SOURCE_TEXT) },
    ],
  };
}

let ipCounter = 0;
function call(jobId: string, ip = `198.51.100.${++ipCounter}`) {
  const request = new NextRequest(`https://example.com/api/ai/packages/${jobId}`, {
    method: "GET",
    headers: { host: "example.com", "x-forwarded-for": ip },
  });
  return GET(request, { params: Promise.resolve({ jobId }) });
}

function useDb(options: { rlsCompanyId?: string | null; faults?: Fault[] } = {}) {
  mockState.db = createFakeDb(seed(), { rlsCompanyId: options.rlsCompanyId === undefined ? COMPANY_A : options.rlsCompanyId, faults: options.faults });
  return mockState.db;
}

beforeEach(() => {
  mockState.profile = ADMIN;
  useDb();
  sentryMock.mockClear();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("authentication and authorisation", () => {
  it("1. an unauthenticated request gets 401 and reads nothing", async () => {
    mockState.profile = null;
    const response = await call(JOB_A);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized." });
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("2. an employee gets 403 and reads nothing", async () => {
    mockState.profile = EMPLOYEE;
    const response = await call(JOB_A);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Forbidden." });
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("3. an admin retrieves their own company's package", async () => {
    const response = await call(JOB_A);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.package).toMatchObject({ jobId: JOB_A, jobStatus: "READY_FOR_REVIEW", state: "generated" });
    expect(body.eligibility).toEqual({ classification: "READY_FOR_REVIEW", eligible: true, reasons: [], approvalAvailable: false });
    expect(Object.keys(body.content)).toEqual([...PACKAGE_CONTENT_TYPES]);
    expect(body.grounding.warnings).toEqual([{ severity: "warning", message: "Minor wording difference" }]);
  });

  it("4. a super-admin retrieves their own company's package", async () => {
    mockState.profile = SUPER_ADMIN;
    const response = await call(JOB_A);
    expect(response.status).toBe(200);
    expect((await response.json()).package.jobId).toBe(JOB_A);
  });

  it("4b. a super-admin cannot read another company's package (K4)", async () => {
    mockState.profile = SUPER_ADMIN;
    const response = await call(JOB_B);
    expect(response.status).toBe(404);
    expect(mockState.db!.calls.some((c) => c.client === "admin")).toBe(false);
  });

  it("5 + 6. another company's job and a missing job get the identical safe 404, with no privileged read", async () => {
    const crossCompany = await call(JOB_B);
    const crossBody = await crossCompany.text();
    const missing = await call("c1000000-0000-4000-8000-00000000dead");
    expect(crossCompany.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(crossBody).toBe(JSON.stringify({ error: "Not found." }));
    expect(await missing.text()).toBe(crossBody);
    expect(mockState.db!.calls.some((c) => c.client === "admin")).toBe(false);
    expect(crossBody).not.toContain(COMPANY_B);
  });

  it("7. a malformed job id gets the same safe 404 without any read", async () => {
    for (const jobId of ["not-a-uuid", "1", `${JOB_A}x`, "' or 1=1 --"]) {
      const response = await call(jobId);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Not found." });
    }
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("8. a deactivated administrator is refused: hidden profile → 401; RLS-hidden job → 404 with no privileged read", async () => {
    mockState.profile = null; // "Active users only" (migration 022) hides the profile itself.
    expect((await call(JOB_A)).status).toBe(401);

    mockState.profile = ADMIN; // Even with a stale profile, RLS shows a deactivated user no rows.
    const db = useDb({ rlsCompanyId: null });
    const response = await call(JOB_A);
    expect(response.status).toBe(404);
    expect(db.calls.some((c) => c.client === "admin")).toBe(false);
  });
});

describe("rate limiting and caching", () => {
  it("9. the 61st request in a minute from one address gets 429 before authentication or any read", async () => {
    const ip = "203.0.113.250";
    for (let i = 0; i < 60; i += 1) expect((await call(JOB_A, ip)).status).toBe(200);
    const db = useDb();
    const response = await call(JOB_A, ip);
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(db.calls).toHaveLength(0);
  });

  it("10. every response is marked Cache-Control: no-store", async () => {
    expect((await call(JOB_A)).headers.get("Cache-Control")).toBe("no-store");
    expect((await call(JOB_B)).headers.get("Cache-Control")).toBe("no-store");
    expect((await call("bad")).headers.get("Cache-Control")).toBe("no-store");
    mockState.profile = EMPLOYEE;
    expect((await call(JOB_A)).headers.get("Cache-Control")).toBe("no-store");
    mockState.profile = null;
    expect((await call(JOB_A)).headers.get("Cache-Control")).toBe("no-store");
    mockState.profile = ADMIN;
    useDb({ faults: [{ table: "generated_content", kind: "error" }] });
    expect((await call(JOB_A)).headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("safe failures", () => {
  it.each<[string, Fault]>([
    ["job read error", { table: "ai_generation_jobs", client: "user", kind: "error" }],
    ["job read network failure", { table: "ai_generation_jobs", client: "user", kind: "throw" }],
    ["pin read error", { table: "ai_generation_jobs", client: "admin", kind: "error" }],
    ["content read error", { table: "generated_content", kind: "error" }],
    ["document read network failure", { table: "policy_documents", kind: "throw" }],
  ])("11 + 12. a %s returns the fixed 500 with no database detail", async (_label, fault) => {
    useDb({ faults: [fault] });
    const response = await call(JOB_A);
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).toBe(JSON.stringify({ error: "The package could not be loaded." }));
    for (const leak of ["57014", "statement timeout", "SELECT", "ECONNREFUSED", "relation", "permission denied"]) {
      expect(text).not.toContain(leak);
    }
    expect(sentryMock).toHaveBeenCalledTimes(1);
    const [reported, context] = sentryMock.mock.calls[0] as [Error, Record<string, unknown>];
    expect(reported.message).toMatch(/^AI package read failed \((job|pin|content|policy|document)\)\.$/);
    expect(reported.cause).toBeUndefined();
    expect(context).toMatchObject({ component: "api", operation: "ai_package_read" });
  });
});

describe("response sanitisation and read-only behaviour", () => {
  it("13 + 14. no response contains extracted text, storage paths, the job pin or the document hash", async () => {
    const bodies = [await (await call(JOB_A)).text(), await (await call(JOB_B)).text(), await (await call("bad")).text()];
    for (const body of bodies) {
      expect(body).not.toContain("ROUTE-FULL-TEXT-MARKER");
      expect(body).not.toContain(SOURCE_TEXT);
      expect(body).not.toContain("extracted_text");
      expect(body).not.toContain(STORAGE_PATH);
      expect(body).not.toContain("storage_path");
      expect(body).not.toContain(PIN.source_text_sha256);
      expect(body).not.toContain("source_text_sha256");
      expect(body).not.toContain("worker_token");
    }
  });

  it("15. the GET route issues no insert, update, upsert, delete or RPC", async () => {
    await call(JOB_A);
    await call(JOB_B);
    await call("bad");
    expect(mockState.db!.writes).toEqual([]);
    expect(mockState.db!.calls.every((c) => c.op === "select")).toBe(true);
  });
});

describe("R10.2-1 additive fields and UUID normalisation", () => {
  it("returns packageDigest, groundingAcknowledgement and approvalConstraints next to every R10.1B field", async () => {
    const body = await (await call(JOB_A)).json();
    expect(Object.keys(body).sort()).toEqual(
      ["actions", "approvalConstraints", "completeness", "content", "eligibility", "grounding", "groundingAcknowledgement", "package", "packageDigest", "source", "success"].sort(),
    );
    expect(body.packageDigest).toMatch(/^[0-9a-f]{64}$/);
    // The fixture's grounding result is eligible with one warning, so acknowledgement is required.
    // Bound to the exact grounding row served (this fixture stamps generated_at at build time, so a
    // freshly built seed would hash differently).
    expect(body.content.grounding.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(body.groundingAcknowledgement).toEqual({ required: true, groundingContentSha256: body.content.grounding.contentSha256, warningCount: 1 });
    expect(body.approvalConstraints).toEqual({ policyAllowsApproval: true });
    expect(body.eligibility).toEqual({ classification: "READY_FOR_REVIEW", eligible: true, reasons: [], approvalAvailable: false });
  });

  it("uppercase and mixed-case ids return the same package and digest, with the lowercase id", async () => {
    const lower = await (await call(JOB_A)).json();
    const mixed = JOB_A.split("").map((char, i) => (i % 3 ? char.toUpperCase() : char)).join("");
    for (const id of [JOB_A.toUpperCase(), mixed]) {
      const response = await call(id);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const body = await response.json();
      expect(body.package.jobId).toBe(JOB_A);
      expect(body.packageDigest).toBe(lower.packageDigest);
    }
  });

  it("a malformed id is still a safe 404 with no read; another company's uppercase id is the same 404", async () => {
    const malformed = await call(`${JOB_A.toUpperCase()}Z`);
    expect(malformed.status).toBe(404);
    expect(mockState.db!.calls).toHaveLength(0);
    const cross = await call(JOB_B.toUpperCase());
    expect(cross.status).toBe(404);
    expect(await cross.text()).toBe(await malformed.text());
    expect(mockState.db!.calls.some((c) => c.client === "admin")).toBe(false);
  });

  it("the serialised response still contains no pin, source text, storage path or worker token, and issues no write", async () => {
    const text = await (await call(JOB_A.toUpperCase())).text();
    for (const leak of [PIN.source_text_sha256, "source_text_sha256", SOURCE_TEXT, "ROUTE-FULL-TEXT-MARKER", STORAGE_PATH, "storage_path", "worker_token"]) {
      expect(text).not.toContain(leak);
    }
    expect(mockState.db!.writes).toEqual([]);
  });
});
