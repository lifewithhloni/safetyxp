import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

/**
 * POST /api/policies. The real api-security guards (same-origin, rate limit, role check) and the
 * real policy-management service run; only the profile lookup, Sentry and the database are faked.
 */

type Profile = { id: string; company_id: string | null; role: string } | null;

const mockProfile: { current: Profile } = { current: null };
const mockReportServerError = jest.fn();
const policyInserts: Array<Record<string, unknown>> = [];
const auditInserts: Array<Record<string, unknown>> = [];
const mockDb: { policyError: { message: string } | null; throwOnInsert: Error | null } = { policyError: null, throwOnInsert: null };

jest.mock("@/lib/supabase/server", () => ({
  getCurrentProfile: async () => mockProfile.current,
}));

jest.mock("@/lib/security/sentry-server", () => ({
  reportServerError: (...args: unknown[]) => mockReportServerError(...args),
}));

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => ({
      insert: (row: Record<string, unknown>) => {
        if (table === "audit_logs") {
          auditInserts.push(row);
          return Promise.resolve({ error: null });
        }
        if (mockDb.throwOnInsert) throw mockDb.throwOnInsert;
        policyInserts.push(row);
        return {
          select: () => ({
            single: async () => (mockDb.policyError
              ? { data: null, error: mockDb.policyError }
              : { data: { id: "policy-new", title: row.title, description: row.description, status: row.status, created_at: "2026-11-06T09:00:00.000Z" }, error: null }),
          }),
        };
      },
    }),
  },
}));

import { POST } from "./route";

const ADMIN_A = { id: "admin-a", company_id: "company-a", role: "admin" };
const SUPER_A = { id: "super-a", company_id: "company-a", role: "super_admin" };
const EMPLOYEE_A = { id: "employee-a", company_id: "company-a", role: "employee" };

let ipCounter = 0;

/** Each request gets its own client IP so the real in-memory rate limiter never leaks between tests. */
function makeRequest(body: unknown, options: { headers?: Record<string, string>; rawBody?: string; ip?: string } = {}) {
  ipCounter += 1;
  return new NextRequest("https://example.com/api/policies", {
    method: "POST",
    headers: {
      origin: "https://example.com",
      host: "example.com",
      "content-type": "application/json",
      "x-forwarded-for": options.ip ?? `10.0.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`,
      ...options.headers,
    },
    body: options.rawBody ?? JSON.stringify(body),
  });
}

beforeEach(() => {
  mockProfile.current = ADMIN_A;
  mockReportServerError.mockReset();
  policyInserts.length = 0;
  auditInserts.length = 0;
  mockDb.policyError = null;
  mockDb.throwOnInsert = null;
});

describe("POST /api/policies — success", () => {
  it("creates a draft policy for an admin and returns 201 with only the public fields", async () => {
    const response = await POST(makeRequest({ title: "Fire Safety", description: "Evacuation" }));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      policy: { id: "policy-new", title: "Fire Safety", description: "Evacuation", status: "draft", created_at: "2026-11-06T09:00:00.000Z" },
    });
    expect(policyInserts).toEqual([{ company_id: "company-a", created_by: "admin-a", title: "Fire Safety", description: "Evacuation", status: "draft" }]);
    expect(auditInserts).toHaveLength(1);
  });

  it("creates a policy for a super admin, attributed to the super admin", async () => {
    mockProfile.current = SUPER_A;
    const response = await POST(makeRequest({ title: "Hot Work" }));

    expect(response.status).toBe(201);
    expect(policyInserts[0]).toMatchObject({ company_id: "company-a", created_by: "super-a", description: null, status: "draft" });
  });
});

describe("POST /api/policies — authentication and authorisation", () => {
  it("returns 401 for an unauthenticated request without touching the database", async () => {
    mockProfile.current = null;
    const response = await POST(makeRequest({ title: "T" }));

    expect(response.status).toBe(401);
    expect(policyInserts).toHaveLength(0);
  });

  it("returns 403 for an employee without touching the database", async () => {
    mockProfile.current = EMPLOYEE_A;
    const response = await POST(makeRequest({ title: "T" }));

    expect(response.status).toBe(403);
    expect(policyInserts).toHaveLength(0);
  });

  it("returns 403 for an admin profile without a company", async () => {
    mockProfile.current = { id: "admin-x", company_id: null, role: "admin" };
    const response = await POST(makeRequest({ title: "T" }));

    expect(response.status).toBe(403);
    expect(policyInserts).toHaveLength(0);
  });

  it("checks authentication before reading the body", async () => {
    mockProfile.current = null;
    const response = await POST(makeRequest(null, { rawBody: "{not json" }));
    expect(response.status).toBe(401);
  });
});

describe("POST /api/policies — input validation", () => {
  it.each([
    ["malformed JSON", "{\"title\": "],
    ["an empty body", ""],
  ])("returns 400 for %s", async (_label, rawBody) => {
    const response = await POST(makeRequest(null, { rawBody }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Request body must be valid JSON." });
    expect(policyInserts).toHaveLength(0);
  });

  it.each([
    ["a non-object body", ["Fire Safety"]],
    ["a missing title", { description: "D" }],
    ["a whitespace title", { title: "   " }],
    ["a numeric title", { title: 7 }],
    ["an over-long title", { title: "t".repeat(201) }],
    ["a non-string description", { title: "T", description: 1 }],
    ["an over-long description", { title: "T", description: "d".repeat(2001) }],
    ["an unknown field", { title: "T", colour: "red" }],
    ["a client-supplied status", { title: "T", status: "active" }],
    ["a client-supplied id", { title: "T", id: "policy-chosen" }],
    ["a client-supplied creator", { title: "T", created_by: "admin-b" }],
  ])("returns 400 for %s", async (_label, body) => {
    const response = await POST(makeRequest(body));

    expect(response.status).toBe(400);
    expect(policyInserts).toHaveLength(0);
  });

  it.each([
    ["company_id", { title: "T", company_id: "company-b" }],
    ["companyId", { title: "T", companyId: "company-b" }],
  ])("rejects a cross-company %s in the body instead of honouring or ignoring it", async (_label, body) => {
    const response = await POST(makeRequest(body));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Policy details contain fields that cannot be set." });
    expect(policyInserts).toHaveLength(0);
  });

  it("returns 413 for an oversized body", async () => {
    const response = await POST(makeRequest({ title: "T", description: "d".repeat(20_000) }));
    expect(response.status).toBe(413);
    expect(policyInserts).toHaveLength(0);
  });
});

describe("POST /api/policies — request guards", () => {
  it.each([
    ["a foreign Origin", { origin: "https://evil.example" }],
    ["a cross-site fetch", { "sec-fetch-site": "cross-site" }],
  ])("returns 403 for %s before authenticating", async (_label, headers) => {
    const response = await POST(makeRequest({ title: "T" }, { headers }));

    expect(response.status).toBe(403);
    expect(policyInserts).toHaveLength(0);
  });

  it("rate-limits policy creation to 10 requests per minute per client", async () => {
    const ip = "203.0.113.77";
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      statuses.push((await POST(makeRequest({ title: `Policy ${attempt}` }, { ip }))).status);
    }

    expect(statuses.slice(0, 10).every((status) => status === 201)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(policyInserts).toHaveLength(10);
  });

  it("uses its own rate-limit bucket", async () => {
    const ip = "203.0.113.78";
    // The policy-upload bucket for this IP is unaffected by creation requests and vice versa.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await POST(makeRequest({ title: "T" }, { ip }));
    }
    const { enforceRateLimit } = await import("@/lib/security/api-security");
    const uploadCheck = enforceRateLimit({ request: makeRequest({}, { ip }), key: "policy-upload", maxRequests: 20, windowMs: 60_000 });
    expect(uploadCheck).toBeNull();
  });
});

describe("POST /api/policies — failures", () => {
  it("returns a safe 500 and reports the error when the insert fails", async () => {
    mockDb.policyError = { message: 'duplicate key value violates unique constraint "policies_pkey" Key (title)=(SECRET)' };
    const response = await POST(makeRequest({ title: "SECRET" }));

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body).toEqual({ error: "Policy could not be created." });
    expect(JSON.stringify(body)).not.toMatch(/duplicate|SECRET|policies_pkey/);
    expect(mockReportServerError).toHaveBeenCalledTimes(1);
    expect(mockReportServerError).toHaveBeenCalledWith(expect.anything(), { component: "api", operation: "create_policy", runtime: "nodejs" });
  });

  it("returns a safe 500 when the database client throws", async () => {
    mockDb.throwOnInsert = new Error("connect ECONNREFUSED 10.1.2.3:5432 password=hunter2");
    const response = await POST(makeRequest({ title: "T" }));

    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toMatch(/ECONNREFUSED|hunter2/);
    expect(mockReportServerError).toHaveBeenCalledTimes(1);
  });

  it("does not report expected validation and authorisation failures to Sentry", async () => {
    await POST(makeRequest({ title: "" }));
    mockProfile.current = EMPLOYEE_A;
    await POST(makeRequest({ title: "T" }));
    expect(mockReportServerError).not.toHaveBeenCalled();
  });
});
