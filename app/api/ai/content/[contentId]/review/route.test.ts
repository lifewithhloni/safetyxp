// Phase 8 Stage R10.2-0: the legacy per-row review route is permanently disabled (decision M6).
// The real route, authentication guard, same-origin check and rate limiter run. Every data path the
// old route used (the review service, both Supabase clients and the review RPC) is a tripwire that
// records the call and throws, so these tests prove none of them is ever reached.
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

const mockTripped: string[] = [];
const mockProfile: { current: Record<string, unknown> | null } = { current: null };

jest.mock("@/lib/supabase/server", () => ({
  getCurrentProfile: jest.fn(async () => mockProfile.current),
  createServerSupabaseClient: jest.fn(async () => {
    mockTripped.push("createServerSupabaseClient");
    throw new Error("the disabled review route must not read the database");
  }),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => { mockTripped.push(`admin.from:${table}`); throw new Error("no database access"); },
    rpc: (name: string) => { mockTripped.push(`admin.rpc:${name}`); throw new Error("no database access"); },
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
jest.mock("@/services/ai/ai-review.service", () => {
  const trip = (name: string) => async () => { mockTripped.push(name); throw new Error("legacy review service must not be called"); };
  return {
    approveGeneratedContent: jest.fn(trip("approveGeneratedContent")),
    rejectGeneratedContent: jest.fn(trip("rejectGeneratedContent")),
    publishGeneratedContent: jest.fn(trip("publishGeneratedContent")),
    regenerateGeneratedContent: jest.fn(trip("regenerateGeneratedContent")),
  };
});

import { POST } from "./route";

const OWN_CONTENT_ID = "a3a20000-0000-4000-8000-000000000101";
const OTHER_COMPANY_CONTENT_ID = "b3b20000-0000-4000-8000-000000000101";
const MISSING_CONTENT_ID = "a3a20000-0000-4000-8000-00000000dead";
const ADMIN = { id: "a3a20000-0000-4000-8000-0000000000a1", company_id: "a3a20000-0000-4000-8000-00000000c0a1", role: "admin" };
const GONE_BODY = {
  success: false,
  outcome: "legacy_review_disabled",
  error: "Individual content review is no longer supported. Generated content is reviewed as a complete package.",
};

let ipCounter = 0;
function call(contentId = OWN_CONTENT_ID, body: unknown = { action: "approve" }, headers: Record<string, string> = {}, ip = `198.51.100.${++ipCounter}`) {
  const request = new NextRequest(`https://example.com/api/ai/content/${contentId}/review`, {
    method: "POST",
    headers: { origin: "https://example.com", host: "example.com", "x-forwarded-for": ip, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return POST(request);
}

beforeEach(() => {
  mockTripped.length = 0;
  mockProfile.current = ADMIN;
});

describe("legacy per-row review route (disabled)", () => {
  it.each(["approve", "reject", "publish"])("15. %s returns 410 Gone with the fixed body", async (action) => {
    const response = await call(OWN_CONTENT_ID, { action, notes: "Looks fine to me.", expectedContentSha256: "a".repeat(64) });
    expect(response.status).toBe(410);
    expect(await response.json()).toEqual(GONE_BODY);
  });

  it("15b. every other body (none, invalid JSON, unknown action, extra fields) gets the same 410", async () => {
    for (const body of ["", "not json", { action: "delete" }, { action: "approve", status: "PUBLISHED" }, {}]) {
      const response = await call(OWN_CONTENT_ID, body);
      expect(response.status).toBe(410);
      expect(await response.json()).toEqual(GONE_BODY);
    }
  });

  it("16 + 19. never calls the old review service, the review RPC or any database client", async () => {
    for (const action of ["approve", "reject", "publish"]) await call(OWN_CONTENT_ID, { action, notes: "Reason given here." });
    expect(mockTripped).toEqual([]);
  });

  it("20. every response is marked Cache-Control: no-store and carries no internal detail", async () => {
    const response = await call();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    for (const leak of ["review_generated_content", "content_reviews", "audit", "sha256", OWN_CONTENT_ID, "stack"]) expect(text).not.toContain(leak);
  });

  it("21. the answer is identical for own, other-company, missing and malformed ids (no existence check)", async () => {
    const bodies = await Promise.all([OWN_CONTENT_ID, OTHER_COMPANY_CONTENT_ID, MISSING_CONTENT_ID, "not-a-uuid"].map(async (id) => {
      const response = await call(id);
      return [response.status, await response.text()];
    }));
    for (const entry of bodies) expect(entry).toEqual(bodies[0]);
    expect(bodies[0][0]).toBe(410);
    expect(mockTripped).toEqual([]);
  });

  it("21b. keeps authentication: unauthenticated 401, employee 403, super-admin 410, with no data access", async () => {
    mockProfile.current = null;
    const unauthenticated = await call();
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("Cache-Control")).toBe("no-store");

    mockProfile.current = { ...ADMIN, role: "employee" };
    const employee = await call();
    expect(employee.status).toBe(403);
    expect(await employee.json()).toEqual({ error: "Forbidden." });

    mockProfile.current = { ...ADMIN, role: "super_admin" };
    expect((await call()).status).toBe(410);
    expect(mockTripped).toEqual([]);
  });

  it("keeps the same-origin check and the rate limit", async () => {
    const crossSite = await call(OWN_CONTENT_ID, { action: "approve" }, { "sec-fetch-site": "cross-site" });
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers.get("Cache-Control")).toBe("no-store");
    const wrongOrigin = await call(OWN_CONTENT_ID, { action: "approve" }, { origin: "https://evil.example" });
    expect(wrongOrigin.status).toBe(403);

    const ip = "203.0.113.240";
    for (let i = 0; i < 30; i += 1) expect((await call(OWN_CONTENT_ID, { action: "approve" }, {}, ip)).status).toBe(410);
    const limited = await call(OWN_CONTENT_ID, { action: "approve" }, {}, ip);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Cache-Control")).toBe("no-store");
    expect(mockTripped).toEqual([]);
  });
});
