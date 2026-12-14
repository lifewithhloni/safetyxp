import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";
import { createPackageListDb, RAW_DB_ERROR, RAW_NETWORK_ERROR, type Fault, type PackageListDb, type Row } from "@/test/mocks/package-list-db-fake";

/**
 * Phase 10 Stage R10.3-2B: GET /api/ai/packages/[jobId]/history (package decision history).
 *
 * The real route, authentication guard, rate limiter and history service run. Only the RLS-scoped
 * Supabase client (an in-memory fake), the session profile and Sentry are replaced. The service role
 * is a tripwire: this route must never use it.
 */

const mockState: { db: PackageListDb | null; profile: Row | null; adminUsed: string[] } = { db: null, profile: null, adminUsed: [] };

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(async () => mockState.db!.client("rls", (mockState.profile?.company_id as string | undefined) ?? null)),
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
import { HISTORY_EVENT_COLUMNS, PACKAGE_HISTORY_MAX_EVENTS } from "@/services/ai/ai-package-history.service";
import { GET } from "./route";

const sentryMock = reportServerError as unknown as jest.Mock;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const COMPANY_A = "c1000000-0000-4000-8000-0000000000a1";
const COMPANY_B = "c2000000-0000-4000-8000-0000000000b2";
const PIN_HASH = "cd".repeat(32);
const DIGEST = "8e7bfc3341ab5ccb18156c3027b718d15820c6f98d76302d65aebdd2def2ec2a";
const CONTENT_HASH = "ab".repeat(32);
const GROUNDING_HASH = "ef".repeat(32);
const SECRET_TEXT = "HISTORY-POLICY-TEXT-MARKER confidential procedure";
const REQUEST_ID = "c1000000-0000-4000-8000-0000000aaaaa";
const CONTENT_ID = "c1000000-0000-4000-8000-000000000c01";
const DOC_A = "c1000000-0000-4000-8000-00000000d001";
const POLICY_A = "c1000000-0000-4000-8000-00000000f001";

const ADMIN = { id: "c1000000-0000-4000-8000-0000000000e1", company_id: COMPANY_A, role: "admin", email: "a@example.test", first_name: "Ada", last_name: "Admin" };
const SUPER_ADMIN = { ...ADMIN, id: "c1000000-0000-4000-8000-0000000000e2", role: "super_admin", first_name: "Sam", last_name: "Super" };
const EMPLOYEE = { ...ADMIN, id: "c1000000-0000-4000-8000-0000000000e3", role: "employee" };
const ADMIN_B = { ...ADMIN, id: "c2000000-0000-4000-8000-0000000000e9", company_id: COMPANY_B, first_name: "Bob", last_name: "Bee" };
const GONE_REVIEWER = "c1000000-0000-4000-8000-0000000000ee";

const JOB = "c1000000-0000-4000-8000-000000000001";
const JOB_EMPTY = "c1000000-0000-4000-8000-000000000002";
const JOB_MANY = "c1000000-0000-4000-8000-000000000003";
const JOB_B = "c2000000-0000-4000-8000-000000000040";

const APPROVED = "AI Generation Package Approved";
const REJECTED = "AI Generation Package Rejected";
let eventCounter = 0;

function event(entity: string, company: string, user: string, action: string, at: string, patch: Row = {}, row: Row = {}): Row {
  const approved = action === APPROVED;
  eventCounter += 1;
  return {
    id: `c1000000-0000-4000-8000-${(0xee0000 + eventCounter).toString(16).padStart(12, "0")}`, company_id: company, user_id: user, action,
    entity_type: "ai_generation_package", entity_id: entity, created_at: at,
    metadata: {
      requestId: REQUEST_ID, request: { packageDigest: DIGEST, rejectionReason: null }, decision: approved ? "approved" : "rejected",
      fromStatus: "UNDER_REVIEW", toStatus: approved ? "APPROVED" : "REJECTED", jobStatus: approved ? "APPROVED" : "REJECTED",
      packageDigest: DIGEST, contentCount: 9, contentSha256: { summary: CONTENT_HASH }, contentIds: { summary: CONTENT_ID },
      policyId: POLICY_A, policyStatus: "draft", sourceDocumentId: DOC_A, sourceTextSha256: PIN_HASH, sourceExtractionVersion: 2,
      groundingSha256: GROUNDING_HASH, groundingWarningCount: approved ? 2 : null, groundingAcknowledged: approved,
      rejectionReason: approved ? null : "  The lessons misstate the lockout procedure.  ", ...patch,
    },
    ...row,
  };
}

function seed(): Record<string, Row[]> {
  return {
    ai_generation_jobs: [
      { id: JOB, company_id: COMPANY_A, status: "APPROVED", source_text_sha256: PIN_HASH, worker_token: CONTENT_ID },
      { id: JOB_EMPTY, company_id: COMPANY_A, status: "READY_FOR_REVIEW" },
      { id: JOB_MANY, company_id: COMPANY_A, status: "REJECTED" },
      { id: JOB_B, company_id: COMPANY_B, status: "APPROVED" },
    ],
    audit_logs: [
      // Inserted out of order: the service must return oldest first.
      event(JOB, COMPANY_A, ADMIN.id, APPROVED, "2026-11-18T10:00:00+00:00"),
      event(JOB, COMPANY_A, SUPER_ADMIN.id, REJECTED, "2026-11-17T10:00:00.000001+00:00"),
      // Legacy per-row review history on the same job: never part of this history.
      {
        id: "c1000000-0000-4000-8000-0000000ef001", company_id: COMPANY_A, user_id: ADMIN.id, action: "Content Approved", entity_type: "generated_content",
        entity_id: JOB, created_at: "2026-11-16T10:00:00+00:00", metadata: { decision: "approved", fromStatus: "UNDER_REVIEW", toStatus: "APPROVED" },
      },
      { ...event(JOB, COMPANY_A, ADMIN.id, APPROVED, "2026-11-16T11:00:00+00:00"), entity_type: "ai_generation" },
      // Malformed package events: omitted and counted.
      event(JOB, COMPANY_A, ADMIN.id, APPROVED, "2026-11-18T11:00:00+00:00", { decision: "rejected" }),
      event(JOB, COMPANY_A, ADMIN.id, REJECTED, "2026-11-18T12:00:00+00:00", { rejectionReason: "short" }),
      event(JOB, COMPANY_A, ADMIN.id, APPROVED, "2026-11-18T13:00:00+00:00", { rejectionReason: "approved with a reason?" }),
      event(JOB, COMPANY_A, ADMIN.id, APPROVED, "2026-11-18T14:00:00+00:00", { groundingAcknowledged: "yes" }),
      event(JOB, COMPANY_A, ADMIN.id, REJECTED, "2026-11-18T15:00:00+00:00", { toStatus: "APPROVED" }),
      event(JOB, COMPANY_A, ADMIN.id, APPROVED, "2026-11-18T16:00:00+00:00", { groundingWarningCount: -1 }),
      // A well-formed approval by a reviewer whose profile is no longer visible.
      event(JOB, COMPANY_A, GONE_REVIEWER, APPROVED, "2026-11-19T09:00:00+00:00", { groundingWarningCount: 0, groundingAcknowledged: false }),
      // Another action on the package entity, not a decision.
      event(JOB, COMPANY_A, ADMIN.id, "AI Generation Package Viewed", "2026-11-19T10:00:00+00:00"),
      ...Array.from({ length: PACKAGE_HISTORY_MAX_EVENTS + 3 }, (_, i) =>
        event(JOB_MANY, COMPANY_A, ADMIN.id, REJECTED, `2026-11-17T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00+00:00`)),
      event(JOB_B, COMPANY_B, ADMIN_B.id, APPROVED, "2026-11-18T10:00:00+00:00"),
    ],
    profiles: [{ ...ADMIN }, { ...SUPER_ADMIN }, { ...EMPLOYEE }, { ...ADMIN_B }],
  };
}

let ipCounter = 0;
function call(id: string, query = "", ip = `198.51.100.${++ipCounter % 250}`) {
  const request = new NextRequest(`https://example.com/api/ai/packages/${id}/history${query}`, { method: "GET", headers: { host: "example.com", "x-forwarded-for": ip } });
  return GET(request, { params: Promise.resolve({ jobId: id }) });
}

function installDb(faults: Fault[] = []) {
  mockState.db = createPackageListDb(seed(), { faults });
  return mockState.db;
}

type HistoryBody = { success: boolean; jobId: string; events: Row[]; omittedEventCount: number; truncated: boolean };

async function history(id: string): Promise<HistoryBody> {
  const response = await call(id);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return await response.json() as HistoryBody;
}

async function expectNotFound(id: string) {
  const response = await call(id);
  expect(response.status).toBe(404);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toEqual({ error: "Not found." });
}

beforeEach(() => {
  mockState.profile = ADMIN;
  mockState.adminUsed = [];
  installDb();
  sentryMock.mockClear();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("authentication, authorisation and lookup", () => {
  it("an unauthenticated request gets 401 and reads nothing", async () => {
    mockState.profile = null;
    const response = await call(JOB);
    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("an employee gets 403 and reads nothing", async () => {
    mockState.profile = EMPLOYEE;
    const response = await call(JOB);
    expect(response.status).toBe(403);
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("another company's job is 404, like a missing job, and no audit row is read", async () => {
    await expectNotFound(JOB_B);
    await expectNotFound("c1000000-0000-4000-8000-0000000000ff");
    expect(mockState.db!.calls.map((c) => c.table)).toEqual(["ai_generation_jobs", "ai_generation_jobs"]);
    for (const c of mockState.db!.calls) expect(c.filters).toContainEqual(["eq", "company_id", COMPANY_A]);
  });

  it("company B's admin sees only company B's history for its own job, and 404 for company A's", async () => {
    mockState.profile = ADMIN_B;
    const body = await history(JOB_B);
    expect(body.events).toHaveLength(1);
    expect(body.events[0]).toMatchObject({ decision: "approved", reviewerName: "Bob Bee" });
    await expectNotFound(JOB);
  });

  it("a malformed id is 404 before any read; an uppercase id finds the same job", async () => {
    for (const id of ["not-a-uuid", "1", `${JOB}x`, "", "../../jobs", `${JOB}' or '1'='1`]) {
      const response = await call(encodeURIComponent(id));
      expect(response.status).toBe(404);
    }
    expect(mockState.db!.calls).toHaveLength(0);
    const body = await history(JOB.toUpperCase());
    expect(body.jobId).toBe(JOB);
  });

  it("query parameters are refused", async () => {
    const response = await call(JOB, `?company_id=${COMPANY_B}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid query parameters." });
    expect(mockState.db!.calls).toHaveLength(0);
  });

  it("a super-admin reads their own company's history", async () => {
    mockState.profile = SUPER_ADMIN;
    expect((await history(JOB)).events).toHaveLength(3);
  });
});

describe("history contents", () => {
  it("lists the well-formed package decisions oldest first with allowlisted fields", async () => {
    const body = await history(JOB);
    expect(Object.keys(body).sort()).toEqual(["events", "jobId", "omittedEventCount", "success", "truncated"]);
    expect(body.events).toEqual([
      {
        decision: "rejected", fromStatus: "UNDER_REVIEW", toStatus: "REJECTED", decidedAt: "2026-11-17T10:00:00.000001+00:00",
        reviewerName: "Sam Super", rejectionReason: "The lessons misstate the lockout procedure.", groundingAcknowledged: false, groundingWarningCount: null,
      },
      {
        decision: "approved", fromStatus: "UNDER_REVIEW", toStatus: "APPROVED", decidedAt: "2026-11-18T10:00:00+00:00",
        reviewerName: "Ada Admin", rejectionReason: null, groundingAcknowledged: true, groundingWarningCount: 2,
      },
      {
        decision: "approved", fromStatus: "UNDER_REVIEW", toStatus: "APPROVED", decidedAt: "2026-11-19T09:00:00+00:00",
        reviewerName: null, rejectionReason: null, groundingAcknowledged: false, groundingWarningCount: 0,
      },
    ]);
    expect(body.omittedEventCount).toBe(6);
    expect(body.truncated).toBe(false);
  });

  it("excludes legacy per-row and non-package events by filter, not only by validation", async () => {
    await history(JOB);
    const audit = mockState.db!.calls.find((c) => c.table === "audit_logs")!;
    expect(audit.columns).toBe(HISTORY_EVENT_COLUMNS);
    expect(audit.filters).toEqual([
      ["eq", "company_id", COMPANY_A],
      ["eq", "entity_type", "ai_generation_package"],
      ["eq", "entity_id", JOB],
      ["in", "action", [APPROVED, REJECTED]],
    ]);
    expect(audit.orders).toEqual([["created_at", true], ["id", true]]);
    expect(audit.limit).toBe(PACKAGE_HISTORY_MAX_EVENTS + 1);
  });

  it("never selects or returns the raw metadata, hashes, pins, content ids, request ids, user ids or emails", async () => {
    const text = JSON.stringify(await history(JOB));
    for (const column of HISTORY_EVENT_COLUMNS.split(",").map((part) => part.trim().replace(/^[A-Za-z]+:/, ""))) {
      expect(column).not.toBe("metadata");
    }
    for (const leak of [PIN_HASH, DIGEST, CONTENT_HASH, GROUNDING_HASH, CONTENT_ID, REQUEST_ID, ADMIN.id, SUPER_ADMIN.id, GONE_REVIEWER, "a@example.test",
      DOC_A, POLICY_A, "packageDigest", "contentIds", "sourceTextSha256", "draft", "user_id", "entity", SECRET_TEXT]) {
      expect(text).not.toContain(leak);
    }
    expect(mockState.adminUsed).toEqual([]);
    expect(mockState.db!.writes).toEqual([]);
  });

  it("a job with no package decision has an empty history", async () => {
    expect(await history(JOB_EMPTY)).toEqual({ success: true, jobId: JOB_EMPTY, events: [], omittedEventCount: 0, truncated: false });
    expect(mockState.db!.calls.map((c) => c.table)).toEqual(["ai_generation_jobs", "audit_logs"]);
  });

  it("is bounded: at most 50 events, the oldest first, flagged as truncated", async () => {
    const body = await history(JOB_MANY);
    expect(body.events).toHaveLength(PACKAGE_HISTORY_MAX_EVENTS);
    expect(body.truncated).toBe(true);
    expect(body.events[0].decidedAt).toBe("2026-11-17T00:00:00+00:00");
    expect(body.events[PACKAGE_HISTORY_MAX_EVENTS - 1].decidedAt).toBe("2026-11-17T00:49:00+00:00");
  });
});

describe("failures, rate limiting and caching", () => {
  it.each([
    ["ai_generation_jobs", "error"], ["ai_generation_jobs", "throw"], ["audit_logs", "error"], ["audit_logs", "throw"], ["profiles", "error"],
  ] as Array<[string, "error" | "throw"]>)("a %s read failure (%s) gets a generic 500 with no raw detail", async (table, kind) => {
    installDb([{ table, kind }]);
    const response = await call(JOB);
    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    expect(text).toBe(JSON.stringify({ error: "The package history could not be loaded." }));
    expect(text).not.toContain(RAW_DB_ERROR);
    expect(text).not.toContain(RAW_NETWORK_ERROR);
    expect(sentryMock).toHaveBeenCalledTimes(1);
  });

  it("the 61st request in a minute from one address gets 429 before authentication or any read", async () => {
    const ip = "203.0.113.253";
    for (let i = 0; i < 60; i += 1) expect((await call(JOB, "", ip)).status).toBe(200);
    const db = installDb();
    const response = await call(JOB, "", ip);
    expect(response.status).toBe(429);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(db.calls).toHaveLength(0);
  });
});
