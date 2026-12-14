import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

// Recovery stage R4b: POST /api/policies/{policyId}/documents/{documentId}/retry. The real
// same-origin check and rate limiter run (lib/security/api-security); only the profile lookup, the
// policy query and the retry service are faked. No database, network or AI provider.

type Profile = { id: string; company_id: string | null; role: string } | null;
const mockProfile: { current: Profile } = { current: null };
jest.mock("@/lib/supabase/server", () => ({ getCurrentProfile: async () => mockProfile.current }));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
const mockPolicyQuery = { result: { data: null as unknown, error: null as unknown }, filters: [] as Array<[string, unknown]> };
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: () => {
      const builder = {
        select: () => builder,
        eq: (column: string, value: unknown) => { mockPolicyQuery.filters.push([column, value]); return builder; },
        maybeSingle: async () => mockPolicyQuery.result,
      };
      return builder;
    },
  },
}));
const mockRetry = jest.fn<(input: unknown) => Promise<unknown>>();
jest.mock("@/services/ai/policy-document-retry.service", () => ({ retryPolicyDocumentExtraction: (input: unknown) => mockRetry(input) }));

import { reportServerError } from "@/lib/security/sentry-server";
import { POLICY_DOCUMENT_RETRY_MESSAGES, POST } from "./route";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const OTHER_COMPANY = "c0000000-0000-4000-8000-00000000000b";
const POLICY = "b0000000-0000-4000-8000-00000000000a";
const DOC = "d0000000-0000-4000-8000-00000000000a";
const ADMIN = { id: "a0000000-0000-4000-8000-00000000000a", company_id: COMPANY, role: "admin" };

let ipCounter = 0;
function request({ origin = "https://app.test", ip, body, headers = {} }: { origin?: string | null; ip?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  ipCounter += 1;
  return new NextRequest(`https://app.test/api/policies/${POLICY}/documents/${DOC}/retry`, {
    method: "POST",
    headers: { host: "app.test", "x-forwarded-for": ip ?? `10.0.0.${ipCounter}`, "content-type": "application/json", ...(origin ? { origin } : {}), ...headers },
    body: JSON.stringify(body ?? {}),
  });
}
const params = (policyId = POLICY, documentId = DOC) => ({ params: Promise.resolve({ policyId, documentId }) });
const json = async (response: Response) => ({ status: response.status, body: await response.json() });

beforeEach(() => {
  jest.clearAllMocks();
  mockProfile.current = ADMIN;
  mockPolicyQuery.result = { data: { id: POLICY, company_id: COMPANY }, error: null };
  mockPolicyQuery.filters = [];
  mockRetry.mockResolvedValue({ kind: "extracted", documentId: DOC, structureStatus: "ready", job: { status: "held", jobId: "job-1" } });
});

describe("retry route: authentication, authorisation and request checks", () => {
  it("rejects an unauthenticated (or deactivated) caller with 401", async () => {
    mockProfile.current = null;
    expect(await json(await POST(request(), params()))).toEqual({ status: 401, body: { error: "Unauthorized." } });
    expect(mockRetry).not.toHaveBeenCalled();
  });

  it("rejects an employee, and an admin without a company, with 403", async () => {
    mockProfile.current = { ...ADMIN, role: "employee" };
    expect((await POST(request(), params())).status).toBe(403);
    mockProfile.current = { ...ADMIN, company_id: null };
    expect((await POST(request(), params())).status).toBe(403);
    expect(mockRetry).not.toHaveBeenCalled();
  });

  it("allows a super admin", async () => {
    mockProfile.current = { ...ADMIN, role: "super_admin" };
    expect((await POST(request(), params())).status).toBe(200);
  });

  it("refuses a cross-site request before authentication (real same-origin check)", async () => {
    expect((await POST(request({ origin: "https://evil.test" }), params())).status).toBe(403);
    expect((await POST(request({ headers: { "sec-fetch-site": "cross-site" } }), params())).status).toBe(403);
    expect(mockRetry).not.toHaveBeenCalled();
  });

  it("rate-limits retries per client (real limiter: 10 per minute)", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) statuses.push((await POST(request({ ip: "10.9.9.9" }), params())).status);
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it("returns 404 for ids that are not UUIDs", async () => {
    expect((await POST(request(), params("not-a-uuid", DOC))).status).toBe(404);
    expect((await POST(request(), params(POLICY, "../etc"))).status).toBe(404);
    expect(mockRetry).not.toHaveBeenCalled();
  });

  it("returns 404 for a policy of another company, checked with the profile's company", async () => {
    mockPolicyQuery.result = { data: null, error: null };
    expect(await json(await POST(request(), params()))).toEqual({ status: 404, body: { error: "Not found." } });
    expect(mockPolicyQuery.filters).toEqual([["id", POLICY], ["company_id", COMPANY]]);
    expect(mockRetry).not.toHaveBeenCalled();
  });

  it("takes the company from the verified profile and the ids from the path, ignoring the body", async () => {
    await POST(request({ body: { companyId: OTHER_COMPANY, policyId: "x", storagePath: `${OTHER_COMPANY}/x/y.pdf`, fileType: "text/plain" } }), params());
    expect(mockRetry).toHaveBeenCalledWith({ policyDocumentId: DOC, companyId: COMPANY, policyId: POLICY, requestedBy: ADMIN.id });
  });
});

describe("retry route: outcomes", () => {
  it("returns 409 with one generic message when the document cannot be claimed", async () => {
    mockRetry.mockResolvedValue({ kind: "not_eligible" });
    expect(await json(await POST(request(), params()))).toEqual({ status: 409, body: { error: POLICY_DOCUMENT_RETRY_MESSAGES.notEligible } });
  });

  it("returns the extraction failure without internal detail", async () => {
    mockRetry.mockResolvedValue({ kind: "failed", documentId: DOC, stage: "extraction" });
    expect(await json(await POST(request(), params()))).toEqual({ status: 200, body: { success: true, documentId: DOC, extractionStatus: "failed" } });
  });

  it("returns only the fixed failure code when the extraction failure was classified", async () => {
    mockRetry.mockResolvedValue({ kind: "failed", documentId: DOC, stage: "extraction", failureCode: "no_text" });
    expect(await json(await POST(request(), params()))).toEqual({ status: 200, body: { success: true, documentId: DOC, extractionStatus: "failed", failureCode: "no_text" } });
  });

  it("returns the extracted result with the held job", async () => {
    expect(await json(await POST(request(), params()))).toEqual({
      status: 200, body: { success: true, documentId: DOC, extractionStatus: "ready", structureStatus: "ready", jobId: "job-1", jobStatus: "held" },
    });
  });

  it("reports a missing structure row and no job", async () => {
    mockRetry.mockResolvedValue({ kind: "extracted", documentId: DOC, structureStatus: "not_persisted", job: { status: "not_created" } });
    expect((await json(await POST(request(), params()))).body).toEqual({ success: true, documentId: DOC, extractionStatus: "ready", structureStatus: "not_persisted", jobId: null, jobStatus: "not_created" });
  });

  it("returns a generic 500 and reports the error when the retry cannot start", async () => {
    mockRetry.mockRejectedValue(new Error("internal: claim failed with database detail"));
    const response = await json(await POST(request(), params()));
    expect(response).toEqual({ status: 500, body: { error: POLICY_DOCUMENT_RETRY_MESSAGES.failed } });
    expect(JSON.stringify(response)).not.toContain("database detail");
    expect(reportServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ operation: "retry_policy_document_extraction" }));
  });
});
