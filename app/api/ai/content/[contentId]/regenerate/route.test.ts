// Phase 8 Stage R10.2-0: the legacy per-row regeneration route is permanently disabled (decision M6).
// The real route, authentication guard, same-origin check and rate limiter run. Every path the old
// route could reach (the review service's regeneration, both Supabase clients, job creation and the
// AI provider) is a tripwire that records the call and throws, so these tests prove none is reached.
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

const mockTripped: string[] = [];
const mockProfile: { current: Record<string, unknown> | null } = { current: null };

jest.mock("@/lib/supabase/server", () => ({
  getCurrentProfile: jest.fn(async () => mockProfile.current),
  createServerSupabaseClient: jest.fn(async () => {
    mockTripped.push("createServerSupabaseClient");
    throw new Error("the disabled regeneration route must not read the database");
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
jest.mock("@/services/ai/ai-provider-factory", () => ({
  getAIProvider: jest.fn(() => { mockTripped.push("getAIProvider"); throw new Error("no AI provider"); }),
  assertAIProviderConfiguration: jest.fn(() => { mockTripped.push("assertAIProviderConfiguration"); throw new Error("no AI provider"); }),
}));
jest.mock("@/services/ai/ai-job.service", () => ({
  createAiGenerationJob: jest.fn(async () => { mockTripped.push("createAiGenerationJob"); throw new Error("no job"); }),
}));

import { POST } from "./route";

const OWN_CONTENT_ID = "a3a20000-0000-4000-8000-000000000101";
const OTHER_COMPANY_CONTENT_ID = "b3b20000-0000-4000-8000-000000000101";
const MISSING_CONTENT_ID = "a3a20000-0000-4000-8000-00000000dead";
const ADMIN = { id: "a3a20000-0000-4000-8000-0000000000a1", company_id: "a3a20000-0000-4000-8000-00000000c0a1", role: "admin" };
const GONE_BODY = {
  success: false,
  outcome: "legacy_regeneration_disabled",
  error: "Individual content regeneration is no longer supported. A rejected package is regenerated as a new generation job.",
};

let ipCounter = 0;
function call(contentId = OWN_CONTENT_ID, body: unknown = {}, headers: Record<string, string> = {}, ip = `198.51.100.${++ipCounter}`) {
  const request = new NextRequest(`https://example.com/api/ai/content/${contentId}/regenerate`, {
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

describe("legacy per-row regeneration route (disabled)", () => {
  it("17. returns 410 Gone with the fixed body, whatever the request body", async () => {
    for (const body of [{}, "", "not json", { contentType: "lessons", force: true }]) {
      const response = await call(OWN_CONTENT_ID, body);
      expect(response.status).toBe(410);
      expect(await response.json()).toEqual(GONE_BODY);
    }
  });

  it("18 + 19. never calls the old regeneration service, any database client, job creation or an AI provider", async () => {
    await call();
    await call(OWN_CONTENT_ID, { contentType: "lessons" });
    expect(mockTripped).toEqual([]);
  });

  it("20. every response is marked Cache-Control: no-store and carries no internal detail", async () => {
    const response = await call();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    for (const leak of ["generated_content", "regenerated_from", "audit", OWN_CONTENT_ID, "stack"]) expect(text).not.toContain(leak);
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
    const crossSite = await call(OWN_CONTENT_ID, {}, { "sec-fetch-site": "cross-site" });
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers.get("Cache-Control")).toBe("no-store");

    const ip = "203.0.113.241";
    for (let i = 0; i < 10; i += 1) expect((await call(OWN_CONTENT_ID, {}, {}, ip)).status).toBe(410);
    const limited = await call(OWN_CONTENT_ID, {}, {}, ip);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Cache-Control")).toBe("no-store");
    expect(mockTripped).toEqual([]);
  });
});
