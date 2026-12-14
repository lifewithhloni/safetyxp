import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";
import { createPackageListDb, RAW_DB_ERROR, RAW_NETWORK_ERROR, type Fault, type PackageListDb, type Row } from "@/test/mocks/package-list-db-fake";

/**
 * Phase 10 Stage R10.3-2B: GET /api/ai/packages (the administrator package review queue).
 *
 * The real route, authentication guard, rate limiter and package list service run. Only the Supabase
 * clients (in-memory fakes: the RLS session sees its company's rows only, the service role sees all),
 * the session profile and Sentry are replaced.
 */

const mockState: { db: PackageListDb | null; profile: Row | null } = { db: null, profile: null };

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(async () => mockState.db!.client("rls", (mockState.profile?.company_id as string | undefined) ?? null)),
  getCurrentProfile: jest.fn(async () => mockState.profile),
}));
jest.mock("@/lib/supabase/admin", () => ({
  get supabaseAdmin() {
    return mockState.db!.client("service", "bypass");
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

import { reportServerError } from "@/lib/security/sentry-server";
import {
  DECISION_EVENT_COLUMNS,
  JOB_QUEUE_COLUMNS,
  decodePackageListCursor,
  encodePackageListCursor,
} from "@/services/ai/ai-package-list.service";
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
const DIGEST = "8e7bfc3341ab5ccb18156c3027b718d15820c6f98d76302d65aebdd2def2ec2a";
const CONTENT_HASH = "ab".repeat(32);
const STORAGE_PATH = `${COMPANY_A}/policies/${POLICY_A}/documents/${DOC_A}/handbook.pdf`;
const SECRET_TEXT = "LIST-POLICY-TEXT-MARKER confidential procedure";
const REQUEST_ID = "c1000000-0000-4000-8000-0000000aaaaa";

const ADMIN = { id: "c1000000-0000-4000-8000-0000000000e1", company_id: COMPANY_A, role: "admin", email: "a@example.test", first_name: "Ada", last_name: "Admin" };
const SUPER_ADMIN = { ...ADMIN, id: "c1000000-0000-4000-8000-0000000000e2", role: "super_admin", first_name: "Sam", last_name: "Super" };
const EMPLOYEE = { ...ADMIN, id: "c1000000-0000-4000-8000-0000000000e3", role: "employee" };
const REVIEWER_B = "c2000000-0000-4000-8000-0000000000e9";

const TYPES = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];
const jobId = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const A = (n: number) => jobId("c1000000", n);
const B = (n: number) => jobId("c2000000", n);
const created = (n: number) => `2026-11-16T08:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.${String(100000 + n).slice(-6)}+00:00`;
const TIE = "2026-11-16T07:00:00.500000+00:00";

function job(company: "A" | "B", n: number, status: string, patch: Row = {}): Row {
  const a = company === "A";
  return {
    id: a ? A(n) : B(n), company_id: a ? COMPANY_A : COMPANY_B, policy_id: a ? POLICY_A : POLICY_B, policy_document_id: a ? DOC_A : DOC_B,
    status, created_at: created(n), updated_at: "2026-11-17T10:00:00+00:00", generation_requested_at: "2026-11-16T09:00:00+00:00",
    worker_token: WORKER_TOKEN, closed_reason: null, source_text_sha256: PIN_HASH, source_extraction_version: 2,
    last_message: SECRET_TEXT, ...patch,
  };
}

function contentRows(job: string, company: string, types: string[]): Row[] {
  return types.map((type, i) => ({
    id: `${job.slice(0, 24)}${(0xc00 + i).toString(16).padStart(12, "0")}`, job_id: job, company_id: company, content_type: type,
    status: "UNDER_REVIEW", content: { text: SECRET_TEXT }, content_sha256: CONTENT_HASH, source_text_sha256: PIN_HASH,
  }));
}

function packageEvent(entity: string, company: string, user: string, action: string, at: string, patch: Row = {}): Row {
  const approved = action === "AI Generation Package Approved";
  return {
    id: `${entity.slice(0, 24)}${String(at.slice(11, 19)).replace(/:/g, "").padStart(12, "e")}`, company_id: company, user_id: user, action,
    entity_type: "ai_generation_package", entity_id: entity, created_at: at,
    metadata: {
      requestId: REQUEST_ID, request: { packageDigest: DIGEST }, decision: approved ? "approved" : "rejected", fromStatus: "UNDER_REVIEW",
      toStatus: approved ? "APPROVED" : "REJECTED", jobStatus: approved ? "APPROVED" : "REJECTED", packageDigest: DIGEST, contentCount: 9,
      contentSha256: { summary: CONTENT_HASH }, contentIds: { summary: A(900) }, policyId: POLICY_A, policyStatus: "draft",
      sourceDocumentId: DOC_A, sourceTextSha256: PIN_HASH, sourceExtractionVersion: 2, groundingSha256: CONTENT_HASH,
      groundingWarningCount: approved ? 0 : null, groundingAcknowledged: false, rejectionReason: approved ? null : `Reason with ${SECRET_TEXT}`, ...patch,
    },
  };
}

function seed(): Record<string, Row[]> {
  return {
    ai_generation_jobs: [
      // review view: five jobs, two sharing created_at (the id breaks the tie).
      job("A", 1, "READY_FOR_REVIEW"),
      job("A", 2, "READY_FOR_REVIEW"),
      job("A", 3, "READY_FOR_REVIEW"),
      job("A", 4, "READY_FOR_REVIEW", { created_at: TIE }),
      job("A", 5, "READY_FOR_REVIEW", { created_at: TIE }),
      // in_progress
      job("A", 10, "QUEUED", { generation_requested_at: null }),
      job("A", 11, "QUEUED"),
      job("A", 12, "ANALYZING"),
      job("A", 13, "GENERATING"),
      job("A", 14, "VALIDATING"),
      // decided
      job("A", 20, "APPROVED"),
      job("A", 21, "REJECTED"),
      job("A", 22, "PUBLISHED"),
      job("A", 23, "APPROVED"),
      job("A", 24, "REJECTED"),
      // in no view
      job("A", 30, "FAILED"),
      job("A", 31, "CANCELLED"),
      // company B
      job("B", 40, "READY_FOR_REVIEW"),
      job("B", 41, "QUEUED", { generation_requested_at: null }),
      job("B", 42, "APPROVED"),
    ],
    generated_content: [
      ...contentRows(A(1), COMPANY_A, TYPES),
      ...contentRows(A(2), COMPANY_A, [...TYPES.slice(0, 8), "summary"]),
      ...contentRows(A(3), COMPANY_A, [...TYPES, "legacy_extra"]),
      ...contentRows(A(20), COMPANY_A, TYPES).map((row) => ({ ...row, status: "APPROVED" })),
      ...contentRows(B(40), COMPANY_B, TYPES),
    ],
    audit_logs: [
      packageEvent(A(20), COMPANY_A, ADMIN.id, "AI Generation Package Approved", "2026-11-17T09:00:00.000001+00:00"),
      // Legacy per-row review event on the same job: a different history, never read.
      {
        id: "c1000000-0000-4000-8000-0000000ee101", company_id: COMPANY_A, user_id: ADMIN.id, action: "Content Rejected",
        entity_type: "generated_content", entity_id: A(20), created_at: "2026-11-17T09:30:00+00:00",
        metadata: { decision: "rejected", fromStatus: "UNDER_REVIEW", toStatus: "REJECTED", notes: SECRET_TEXT },
      },
      packageEvent(A(21), COMPANY_A, SUPER_ADMIN.id, "AI Generation Package Rejected", "2026-11-17T09:10:00+00:00"),
      // A(23): the newest package event is malformed (decision disagrees with the action), so the older one is shown.
      packageEvent(A(23), COMPANY_A, ADMIN.id, "AI Generation Package Approved", "2026-11-17T08:00:00+00:00"),
      packageEvent(A(23), COMPANY_A, ADMIN.id, "AI Generation Package Approved", "2026-11-17T08:30:00+00:00", { decision: "rejected" }),
      // A(24): only malformed package events.
      packageEvent(A(24), COMPANY_A, ADMIN.id, "AI Generation Package Rejected", "2026-11-17T08:40:00+00:00", { fromStatus: "APPROVED" }),
      packageEvent(A(24), COMPANY_A, ADMIN.id, "AI Generation Package Deleted", "2026-11-17T08:50:00+00:00"),
      packageEvent(B(42), COMPANY_B, REVIEWER_B, "AI Generation Package Approved", "2026-11-17T09:00:00+00:00"),
    ],
    policies: [
      { id: POLICY_A, company_id: COMPANY_A, title: "Warehouse Safety Policy", description: SECRET_TEXT, status: "draft" },
      { id: POLICY_B, company_id: COMPANY_B, title: "Company B Confidential Policy", description: null, status: "draft" },
    ],
    policy_documents: [
      { id: DOC_A, company_id: COMPANY_A, file_name: "handbook.pdf", storage_path: STORAGE_PATH, extracted_text: SECRET_TEXT, extracted_text_sha256: PIN_HASH },
      { id: DOC_B, company_id: COMPANY_B, file_name: "company-b.pdf", storage_path: "b/secret.pdf", extracted_text: "B" },
    ],
    profiles: [
      { ...ADMIN }, { ...SUPER_ADMIN }, { ...EMPLOYEE, first_name: "Emma", last_name: "Employee" },
      { id: REVIEWER_B, company_id: COMPANY_B, role: "admin", email: "b@example.test", first_name: "Bob", last_name: "Bee" },
    ],
  };
}

let ipCounter = 0;
function call(query = "", ip = `198.51.100.${++ipCounter % 250}`) {
  const request = new NextRequest(`https://example.com/api/ai/packages${query}`, { method: "GET", headers: { host: "example.com", "x-forwarded-for": ip } });
  return GET(request);
}

function installDb(faults: Fault[] = []) {
  mockState.db = createPackageListDb(seed(), { faults });
  return mockState.db;
}

type Item = {
  jobId: string; status: string; queueState: string | null; policyId: string | null; policyTitle: string | null; documentId: string | null;
  documentFileName: string | null; createdAt: string; updatedAt: string; content: { rowCount: number; canonicalTypeCount: number; complete: boolean };
  latestDecision: Row | null;
};
type Body = { success: boolean; view: string; packages: Item[]; pagination: { limit: number; nextCursor: string | null } };

async function list(query = ""): Promise<Body> {
  const response = await call(query);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return await response.json() as Body;
}

beforeEach(() => {
  mockState.profile = ADMIN;
  installDb();
  sentryMock.mockClear();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("authentication and authorisation", () => {
  it("an unauthenticated request gets 401 and reads nothing", async () => {
    mockState.profile = null;
    const response = await call();
    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "Unauthorized." });
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("an employee gets 403 and reads nothing", async () => {
    mockState.profile = EMPLOYEE;
    const response = await call("?view=decided");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Forbidden." });
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("an admin gets their company's review queue (the default view), newest first", async () => {
    const body = await list();
    expect(body.success).toBe(true);
    expect(body.view).toBe("review");
    expect(body.packages.map((p) => p.jobId)).toEqual([A(3), A(2), A(1), A(5), A(4)]);
    expect(body.packages.every((p) => p.status === "READY_FOR_REVIEW" && p.queueState === null)).toBe(true);
    expect(body.pagination).toEqual({ limit: 20, nextCursor: null });
  });

  it("a super-admin stays scoped to their own company, and every read is filtered by it", async () => {
    mockState.profile = SUPER_ADMIN;
    for (const view of ["review", "in_progress", "decided"]) {
      const body = await list(`?view=${view}`);
      expect(body.packages.length).toBeGreaterThan(0);
      expect(body.packages.every((p) => p.jobId.startsWith("c1000000"))).toBe(true);
    }
    for (const c of mockState.db!.calls) expect(c.filters).toContainEqual(["eq", "company_id", COMPANY_A]);
  });

  it("a cross-company administrator sees only their own company's packages", async () => {
    mockState.profile = { ...ADMIN, id: REVIEWER_B, company_id: COMPANY_B };
    const review = await list();
    expect(review.packages.map((p) => p.jobId)).toEqual([B(40)]);
    const queued = await list("?view=in_progress");
    expect(queued.packages.map((p) => [p.jobId, p.queueState])).toEqual([[B(41), "held"]]);
    const decided = await list("?view=decided");
    expect(decided.packages.map((p) => p.jobId)).toEqual([B(42)]);
    expect(decided.packages[0].latestDecision).toMatchObject({ decision: "approved", reviewerName: "Bob Bee" });
    const text = JSON.stringify([review, queued, decided]);
    for (const leak of [COMPANY_A, "c1000000", "Warehouse Safety Policy", "handbook.pdf", "Ada Admin"]) expect(text).not.toContain(leak);
  });

  it("the company id, status and other parameters cannot be supplied", async () => {
    for (const query of [`?company_id=${COMPANY_B}`, `?companyId=${COMPANY_B}`, "?status=FAILED", "?view=review&status=CANCELLED", "?view=review&view=decided", "?cursor=a&cursor=b"]) {
      const response = await call(query);
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "Invalid query parameters." });
    }
    expect(mockState.db!.calls).toHaveLength(0);
  });
});

describe("views", () => {
  it("in_progress lists the four working statuses and tells held from requested QUEUED jobs", async () => {
    const body = await list("?view=in_progress");
    expect(body.packages.map((p) => [p.jobId, p.status, p.queueState])).toEqual([
      [A(14), "VALIDATING", null],
      [A(13), "GENERATING", null],
      [A(12), "ANALYZING", null],
      [A(11), "QUEUED", "requested"],
      [A(10), "QUEUED", "held"],
    ]);
  });

  it("the service role is used once, only for the page's QUEUED jobs' generation_requested_at, after the RLS read", async () => {
    await list("?view=in_progress");
    const calls = mockState.db!.calls;
    const service = calls.filter((c) => c.client === "service");
    expect(service).toHaveLength(1);
    expect(service[0]).toMatchObject({ table: "ai_generation_jobs", columns: JOB_QUEUE_COLUMNS });
    expect(service[0].filters).toEqual([["eq", "company_id", COMPANY_A], ["in", "id", [A(11), A(10)]]]);
    expect(calls.indexOf(service[0])).toBeGreaterThan(calls.findIndex((c) => c.client === "rls" && c.table === "ai_generation_jobs"));
  });

  it("the service role is not used when the page holds no QUEUED job, nor for other companies' jobs", async () => {
    await list();
    await list("?view=decided");
    expect(mockState.db!.calls.filter((c) => c.client === "service")).toHaveLength(0);
    mockState.profile = { ...ADMIN, id: REVIEWER_B, company_id: COMPANY_B };
    installDb();
    await list("?view=in_progress");
    const service = mockState.db!.calls.filter((c) => c.client === "service");
    expect(service.map((c) => c.filters)).toEqual([[["eq", "company_id", COMPANY_B], ["in", "id", [B(41)]]]]);
  });

  it("decided lists APPROVED, REJECTED and PUBLISHED jobs with their latest well-formed package decision", async () => {
    const body = await list("?view=decided");
    expect(body.packages.map((p) => [p.jobId, p.status])).toEqual([
      [A(24), "REJECTED"], [A(23), "APPROVED"], [A(22), "PUBLISHED"], [A(21), "REJECTED"], [A(20), "APPROVED"],
    ]);
    const byId = Object.fromEntries(body.packages.map((p) => [p.jobId, p.latestDecision]));
    // The legacy per-row event on A(20) is newer, but is not a package decision.
    expect(byId[A(20)]).toEqual({ decision: "approved", fromStatus: "UNDER_REVIEW", toStatus: "APPROVED", decidedAt: "2026-11-17T09:00:00.000001+00:00", reviewerName: "Ada Admin" });
    expect(byId[A(21)]).toEqual({ decision: "rejected", fromStatus: "UNDER_REVIEW", toStatus: "REJECTED", decidedAt: "2026-11-17T09:10:00+00:00", reviewerName: "Sam Super" });
    expect(byId[A(23)]).toMatchObject({ decision: "approved", decidedAt: "2026-11-17T08:00:00+00:00" });
    expect(byId[A(24)]).toBeNull();
    expect(byId[A(22)]).toBeNull();
  });

  it("FAILED and CANCELLED jobs appear in no view", async () => {
    const ids = [];
    for (const view of ["review", "in_progress", "decided"]) ids.push(...(await list(`?view=${view}`)).packages.map((p) => p.jobId));
    expect(ids).not.toContain(A(30));
    expect(ids).not.toContain(A(31));
    expect(ids).toHaveLength(15);
    for (const c of mockState.db!.calls.filter((c) => c.table === "ai_generation_jobs" && c.client === "rls")) {
      const statuses = c.filters.find((f) => f[0] === "in" && f[1] === "status")![2] as string[];
      expect(statuses).not.toContain("FAILED");
      expect(statuses).not.toContain("CANCELLED");
    }
  });

  it("an unknown view gets a safe 400 without any read", async () => {
    for (const view of ["failed", "FAILED", "all", "", "Review", "cancelled"]) {
      const response = await call(`?view=${view}`);
      expect(response.status).toBe(400);
      expect(await response.text()).toBe(JSON.stringify({ error: "Invalid view." }));
    }
    expect(mockState.db!.calls).toHaveLength(0);
  });
});

describe("item contents and allowlisting", () => {
  it("each item has exactly the allowlisted fields", async () => {
    const body = await list();
    const item = body.packages.find((p) => p.jobId === A(1))!;
    expect(Object.keys(body).sort()).toEqual(["packages", "pagination", "success", "view"]);
    expect(Object.keys(item).sort()).toEqual(["content", "createdAt", "documentFileName", "documentId", "jobId", "latestDecision", "policyId", "policyTitle", "queueState", "status", "updatedAt"]);
    expect(item).toEqual({
      jobId: A(1), status: "READY_FOR_REVIEW", queueState: null, policyId: POLICY_A, policyTitle: "Warehouse Safety Policy", documentId: DOC_A,
      documentFileName: "handbook.pdf", createdAt: created(1), updatedAt: "2026-11-17T10:00:00+00:00",
      content: { rowCount: 9, canonicalTypeCount: 9, complete: true }, latestDecision: null,
    });
  });

  it("content counts reflect missing, duplicate and unexpected rows", async () => {
    const byId = Object.fromEntries((await list()).packages.map((p) => [p.jobId, p.content]));
    expect(byId[A(2)]).toEqual({ rowCount: 9, canonicalTypeCount: 8, complete: false });
    expect(byId[A(3)]).toEqual({ rowCount: 10, canonicalTypeCount: 9, complete: false });
    expect(byId[A(4)]).toEqual({ rowCount: 0, canonicalTypeCount: 0, complete: false });
  });

  it("never selects content, the pin, the worker token or the raw audit metadata", async () => {
    for (const view of ["review", "in_progress", "decided"]) await list(`?view=${view}`);
    const columns = (table: string) => mockState.db!.calls.filter((c) => c.table === table).map((c) => c.columns);
    expect(new Set(columns("generated_content"))).toEqual(new Set(["job_id, company_id, content_type, status"]));
    expect(new Set(columns("audit_logs"))).toEqual(new Set([DECISION_EVENT_COLUMNS]));
    expect(new Set(columns("policies"))).toEqual(new Set(["id, company_id, title"]));
    expect(new Set(columns("policy_documents"))).toEqual(new Set(["id, company_id, file_name"]));
    expect(new Set(columns("profiles"))).toEqual(new Set(["id, company_id, first_name, last_name"]));
    for (const c of mockState.db!.calls) {
      for (const column of (c.columns ?? "").split(",").map((part) => part.trim().replace(/^[A-Za-z]+:/, ""))) {
        expect(["content", "metadata", "worker_token", "source_text_sha256", "storage_path", "extracted_text", "last_message", "closed_reason", "content_sha256"]).not.toContain(column);
      }
    }
    for (const c of mockState.db!.calls.filter((c) => c.table === "audit_logs")) {
      expect(c.filters).toContainEqual(["eq", "entity_type", "ai_generation_package"]);
    }
  });

  it("no response carries hashes, pins, text, paths, content, ids from metadata, user ids or emails", async () => {
    const text = JSON.stringify(await Promise.all(["review", "in_progress", "decided"].map((view) => list(`?view=${view}`))));
    for (const leak of [PIN_HASH, DIGEST, CONTENT_HASH, SECRET_TEXT, "LIST-POLICY-TEXT-MARKER", STORAGE_PATH, WORKER_TOKEN, REQUEST_ID, A(900),
      ADMIN.id, SUPER_ADMIN.id, "a@example.test", "generation_requested_at", "2026-11-16T09:00:00+00:00", "Reason with", "draft"]) {
      expect(text).not.toContain(leak);
    }
  });

  it("is read-only: no write and no RPC on either client", async () => {
    for (const view of ["review", "in_progress", "decided"]) await list(`?view=${view}`);
    expect(mockState.db!.writes).toEqual([]);
  });
});

describe("pagination", () => {
  it("walks every page in (created_at DESC, id DESC) order without gaps or repeats, including a created_at tie", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const body: Body = await list(`?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(body.packages.length).toBeLessThanOrEqual(2);
      seen.push(...body.packages.map((p) => p.jobId));
      cursor = body.pagination.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(seen).toEqual([A(3), A(2), A(1), A(5), A(4)]);
    expect(pages).toBe(3);
  });

  it("the cursor splits a created_at tie by id", async () => {
    const first = await list("?limit=4");
    expect(first.packages.map((p) => p.jobId)).toEqual([A(3), A(2), A(1), A(5)]);
    expect(decodePackageListCursor(first.pagination.nextCursor!)).toEqual({ createdAt: TIE, id: A(5) });
    const second = await list(`?limit=4&cursor=${first.pagination.nextCursor}`);
    expect(second.packages.map((p) => p.jobId)).toEqual([A(4)]);
    expect(second.pagination.nextCursor).toBeNull();
  });

  it("a page exactly filling the limit has no next cursor; the query asks for one extra row", async () => {
    const body = await list("?limit=5");
    expect(body.packages).toHaveLength(5);
    expect(body.pagination).toEqual({ limit: 5, nextCursor: null });
    expect(mockState.db!.calls[0].limit).toBe(6);
    expect(mockState.db!.calls[0].orders).toEqual([["created_at", false], ["id", false]]);
  });

  it("limit 50 is accepted; the default is 20", async () => {
    expect((await list("?limit=50")).pagination.limit).toBe(50);
    expect((await list("?view=decided")).pagination.limit).toBe(20);
  });

  it("an invalid limit gets a safe 400 without any read", async () => {
    for (const query of ["?limit=0", "?limit=51", "?limit=-5", "?limit=abc", "?limit=2.5", "?limit=", "?limit=05", "?limit=1e1", "?limit=999"]) {
      const response = await call(query);
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "Invalid limit." });
    }
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("an invalid cursor gets a safe 400 that does not echo it, without any read", async () => {
    const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const valid = encodePackageListCursor({ createdAt: TIE, id: A(5) });
    const cursors = [
      "garbage!", "e30", `${valid}=`, valid.slice(0, -2),
      enc({ v: 2, c: TIE, i: A(5) }),
      enc({ v: 1, c: TIE, i: A(5), companyId: COMPANY_B }),
      enc({ v: 1, u: TIE, i: A(5) }),
      enc({ v: 1, c: `${TIE}",id.gt."0`, i: A(5) }),
      enc({ v: 1, c: TIE, i: `${A(5)}"),or(id.gt.0` }),
      enc({ v: 1, c: TIE, i: A(5).toUpperCase() }),
      enc({ v: 1, c: "yesterday", i: A(5) }),
      enc({ v: 1, c: "2026-13-45T99:99:99+00:00", i: A(5) }),
      enc([1, TIE, A(5)]),
      "x".repeat(600),
    ];
    for (const cursor of cursors) {
      const response = await call(`?cursor=${encodeURIComponent(cursor)}`);
      expect(response.status).toBe(400);
      expect(await response.text()).toBe(JSON.stringify({ error: "Invalid cursor." }));
    }
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("the keyset filter is built only from the decoded, validated cursor", async () => {
    const cursor = encodePackageListCursor({ createdAt: TIE, id: A(5) });
    await list(`?cursor=${cursor}`);
    expect(mockState.db!.calls[0].filters).toContainEqual(["or", "", `created_at.lt."${TIE}",and(created_at.eq."${TIE}",id.lt."${A(5)}")`]);
  });
});

describe("failures, rate limiting and caching", () => {
  it.each([
    ["ai_generation_jobs", "rls", "error"], ["ai_generation_jobs", "rls", "throw"], ["ai_generation_jobs", "service", "error"],
    ["generated_content", "rls", "error"], ["audit_logs", "rls", "throw"], ["policies", "rls", "error"],
    ["policy_documents", "rls", "throw"], ["profiles", "rls", "error"],
  ] as Array<[string, "rls" | "service", "error" | "throw"]>)("a %s read failure (%s, %s) gets a generic 500 with no raw detail", async (table, client, kind) => {
    installDb([{ table, client, kind }]);
    const response = await call(table === "profiles" || table === "audit_logs" ? "?view=decided" : "?view=in_progress");
    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    expect(text).toBe(JSON.stringify({ error: "Packages could not be loaded." }));
    expect(text).not.toContain(RAW_DB_ERROR);
    expect(text).not.toContain(RAW_NETWORK_ERROR);
    expect(sentryMock).toHaveBeenCalledTimes(1);
  });

  it("a QUEUED job the service-role read does not return fails closed (500), not as held", async () => {
    const db = installDb();
    const original = db.client;
    db.client = ((name: string, scope: string | null | "bypass") => original(name, name === "service" ? null : scope)) as typeof db.client;
    const response = await call("?view=in_progress");
    expect(response.status).toBe(500);
  });

  it("the 61st request in a minute from one address gets 429 before authentication or any read", async () => {
    const ip = "203.0.113.252";
    for (let i = 0; i < 60; i += 1) expect((await call("", ip)).status).toBe(200);
    const db = installDb();
    mockState.profile = null;
    const response = await call("", ip);
    expect(response.status).toBe(429);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(db.calls).toHaveLength(0);
  });
});
