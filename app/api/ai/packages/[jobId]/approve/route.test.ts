import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

/**
 * Phase 8 Stage R10.2-3: POST /api/ai/packages/[jobId]/approve.
 *
 * The real route, the real same-origin check, rate limiter and authentication guard
 * (requireAuthenticatedRole), and the real strict body parser and error mapping of the package review
 * service run. Only the service's two decision functions (covered by ai-package-review.service.test),
 * the session profile, the Supabase admin client (a tripwire) and Sentry are replaced. The legacy
 * per-row review service is a tripwire too.
 */

const mockState: { profile: Record<string, unknown> | null } = { profile: null };

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(async () => { throw new Error("no direct database access expected"); }),
  getCurrentProfile: jest.fn(async () => mockState.profile),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: jest.fn(() => { throw new Error("no direct table access expected"); }),
    rpc: jest.fn(() => { throw new Error("no RPC from the route expected"); }),
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
jest.mock("@/services/ai/ai-review.service", () => ({
  approveGeneratedContent: jest.fn(), rejectGeneratedContent: jest.fn(), publishGeneratedContent: jest.fn(), regenerateGeneratedContent: jest.fn(),
}));
jest.mock("@/services/ai/ai-package-review.service", () => {
  const actual = jest.requireActual("@/services/ai/ai-package-review.service") as Record<string, unknown>;
  return { ...actual, approveAiPackage: jest.fn(), rejectAiPackage: jest.fn() };
});

import { reportServerError } from "@/lib/security/sentry-server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import * as legacyReview from "@/services/ai/ai-review.service";
import {
  AiPackageReviewError,
  approveAiPackage,
  rejectAiPackage,
  type AiPackageDecisionOutcome,
} from "@/services/ai/ai-package-review.service";
import { POST } from "./route";

const COMPANY_A = "a1000000-0000-4000-8000-0000000000a1";
const COMPANY_B = "b2000000-0000-4000-8000-0000000000b2";
const JOB_A = "a1000000-0000-4000-8000-00000000a001";
const ADMIN_A = "a1000000-0000-4000-8000-0000000000c1";
const DIGEST = "d".repeat(64);
const GROUNDING = "9".repeat(64);
const RAW = 'ERROR: duplicate key value violates unique constraint "idx_audit_logs_ai_generation_package_request_id" sourceTextSha256=abc';

const approveMock = approveAiPackage as jest.MockedFunction<typeof approveAiPackage>;
const rejectMock = rejectAiPackage as jest.MockedFunction<typeof rejectAiPackage>;

function profile(patch: Record<string, unknown> = {}) {
  return { id: ADMIN_A, company_id: COMPANY_A, email: "a@a.test", first_name: "A", last_name: "Admin", role: "admin", ...patch };
}

let ip = 0;
function post(body: unknown, options: { jobId?: string; headers?: Record<string, string>; raw?: string; sameIp?: string } = {}) {
  const request = new NextRequest(`https://app.example/api/ai/packages/${options.jobId ?? JOB_A}/approve`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: "app.example",
      origin: "https://app.example",
      "x-forwarded-for": options.sameIp ?? `10.1.0.${(ip += 1)}`,
      ...options.headers,
    },
    body: options.raw ?? JSON.stringify(body),
  });
  return POST(request, { params: Promise.resolve({ jobId: options.jobId ?? JOB_A }) });
}

function validBody(patch: Record<string, unknown> = {}) {
  return { requestId: randomUUID(), packageDigest: DIGEST, ...patch };
}

function outcome(requestId: string, patch: Partial<AiPackageDecisionOutcome> = {}): AiPackageDecisionOutcome {
  return { jobId: JOB_A, requestId, decision: "approved", status: "APPROVED", jobStatus: "APPROVED", packageDigest: DIGEST, replayed: false, ...patch };
}

async function json(response: Response) {
  return JSON.parse(await response.text()) as Record<string, unknown>;
}

function expectNoStore(response: Response) {
  expect(response.headers.get("cache-control")).toBe("no-store");
}

function expectNothingCalled() {
  expect(approveMock).not.toHaveBeenCalled();
  expect(rejectMock).not.toHaveBeenCalled();
}

beforeEach(() => {
  jest.clearAllMocks();
  mockState.profile = profile();
  approveMock.mockImplementation(async (input) => outcome(input.requestId));
});

describe("POST /api/ai/packages/[jobId]/approve", () => {
  it("approves for an active admin through the shared service, with the actor and company from the verified profile", async () => {
    const body = validBody({ groundingAcknowledgement: { acknowledged: true, groundingContentSha256: GROUNDING, warningCount: 2 } });
    const response = await post(body, { jobId: JOB_A.toUpperCase() });
    expect(response.status).toBe(200);
    expectNoStore(response);
    expect(await json(response)).toEqual({ success: true, result: outcome(body.requestId) });
    expect(approveMock).toHaveBeenCalledTimes(1);
    expect(approveMock).toHaveBeenCalledWith({
      reviewer: { actorId: ADMIN_A, companyId: COMPANY_A, role: "admin" },
      jobId: JOB_A,
      requestId: body.requestId,
      packageDigest: DIGEST,
      groundingAcknowledgement: { acknowledged: true, groundingContentSha256: GROUNDING, warningCount: 2 },
    });
    expect(rejectMock).not.toHaveBeenCalled();
  });

  it("accepts a super_admin, still scoped to the company of their own profile", async () => {
    mockState.profile = profile({ role: "super_admin" });
    const response = await post(validBody());
    expect(response.status).toBe(200);
    expect(approveMock.mock.calls[0][0].reviewer).toEqual({ actorId: ADMIN_A, companyId: COMPANY_A, role: "super_admin" });
  });

  it("refuses unauthenticated (and deactivated, whose profile RLS hides) users with 401, employees and company-less profiles with 403", async () => {
    mockState.profile = null;
    const anonymous = await post(validBody());
    expect(anonymous.status).toBe(401);
    expectNoStore(anonymous);
    mockState.profile = profile({ role: "employee" });
    const employee = await post(validBody());
    expect(employee.status).toBe(403);
    expectNoStore(employee);
    mockState.profile = profile({ company_id: null });
    expect((await post(validBody())).status).toBe(403);
    expectNothingCalled();
  });

  it("never trusts a company or actor id from the body", async () => {
    for (const extra of [{ companyId: COMPANY_B }, { actorId: randomUUID() }, { company_id: COMPANY_B }, { groundingEligible: true }, { action: "approve" }]) {
      const response = await post(validBody(extra));
      expect(response.status).toBe(400);
      expect(await json(response)).toMatchObject({ success: false, outcome: "invalid_request" });
    }
    expectNothingCalled();
  });

  it("answers an invalid job id with the same safe 404 as a missing job", async () => {
    for (const jobId of ["not-a-uuid", "1234", `${JOB_A}x`]) {
      const response = await post(validBody(), { jobId });
      expect(response.status).toBe(404);
      expectNoStore(response);
      expect(await json(response)).toEqual({ error: "Not found." });
    }
    expectNothingCalled();
  });

  it("refuses malformed JSON, non-object bodies, missing or invalid fields with fixed 400 responses", async () => {
    const cases: Array<[unknown, string, string?]> = [
      [undefined, "invalid_request", "{not json"],
      [[], "invalid_request"],
      ["text", "invalid_request"],
      [{}, "invalid_request"],
      [{ packageDigest: DIGEST }, "invalid_request"],
      [{ requestId: "not-a-uuid", packageDigest: DIGEST }, "invalid_request"],
      [{ requestId: randomUUID() }, "invalid_package_digest"],
      [{ requestId: randomUUID(), packageDigest: DIGEST.toUpperCase() }, "invalid_package_digest"],
      [{ requestId: randomUUID(), packageDigest: "abc" }, "invalid_package_digest"],
      [validBody({ groundingAcknowledgement: { acknowledged: true } }), "invalid_grounding_acknowledgement"],
      [validBody({ groundingAcknowledgement: true }), "invalid_grounding_acknowledgement"],
      [validBody({ groundingAcknowledgement: { acknowledged: true, groundingContentSha256: GROUNDING, warningCount: 0 } }), "invalid_grounding_acknowledgement"],
      [validBody({ reason: "Not an approval field at all." }), "rejection_reason_not_allowed"],
    ];
    for (const [body, code, raw] of cases) {
      const response = await post(body, raw ? { raw } : {});
      expect(response.status).toBe(400);
      expectNoStore(response);
      expect(await json(response)).toMatchObject({ success: false, outcome: code });
    }
    expectNothingCalled();
  });

  it("enforces same-origin before anything else", async () => {
    mockState.profile = null;
    for (const headers of <Array<Record<string, string>>>[{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }, { origin: "http://app.example" }]) {
      const response = await post(validBody(), { headers });
      expect(response.status).toBe(403);
      expectNoStore(response);
    }
    expectNothingCalled();
  });

  it("rate-limits per client (30 per minute) with a no-store 429", async () => {
    const sameIp = `10.9.9.${Math.floor(Math.random() * 200)}`;
    for (let i = 0; i < 30; i += 1) expect((await post(validBody(), { sameIp })).status).toBe(200);
    const limited = await post(validBody(), { sameIp });
    expect(limited.status).toBe(429);
    expectNoStore(limited);
    expect(approveMock).toHaveBeenCalledTimes(30);
  });

  it("maps service refusals to the fixed 404 / 409 / 503 responses", async () => {
    const cases: Array<[ConstructorParameters<typeof AiPackageReviewError>[0], number]> = [
      ["not_found", 404],
      ["forbidden", 403],
      ["package_changed", 409],
      ["request_id_conflict", 409],
      ["package_not_reviewable", 409],
      ["grounding_blocked", 409],
      ["policy_not_approvable", 409],
      ["grounding_acknowledgement_required", 409],
      ["package_review_failed", 500],
      ["lookup_failed", 500],
    ];
    for (const [code, status] of cases) {
      approveMock.mockRejectedValueOnce(new AiPackageReviewError(code));
      const response = await post(validBody());
      expect(response.status).toBe(status);
      expectNoStore(response);
      const body = await json(response);
      expect(body).toMatchObject({ success: false, outcome: code });
      expect(body).not.toHaveProperty("requestId");
    }
    const requestId = randomUUID();
    approveMock.mockRejectedValueOnce(new AiPackageReviewError("state_unknown", requestId));
    const unknown = await post(validBody({ requestId }));
    expect(unknown.status).toBe(503);
    expect(await json(unknown)).toMatchObject({ outcome: "state_unknown", requestId, retryWithSameRequestId: true });
  });

  it("an unexpected error is a safe 500 with no raw database text, and is reported", async () => {
    approveMock.mockRejectedValueOnce(Object.assign(new Error(RAW), { code: "23505", details: RAW }));
    const response = await post(validBody());
    expect(response.status).toBe(500);
    expectNoStore(response);
    const text = await response.text();
    expect(text).not.toMatch(/duplicate key|idx_audit|sourceTextSha256|23505/);
    expect(JSON.parse(text)).toEqual({ error: "The decision could not be completed." });
    expect(reportServerError).toHaveBeenCalledTimes(1);
  });

  it("never invokes the legacy per-row review, the database directly or the reject path", async () => {
    await post(validBody());
    approveMock.mockRejectedValueOnce(new AiPackageReviewError("package_changed"));
    await post(validBody());
    for (const fn of [legacyReview.approveGeneratedContent, legacyReview.rejectGeneratedContent, legacyReview.publishGeneratedContent, legacyReview.regenerateGeneratedContent]) expect(fn).not.toHaveBeenCalled();
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
    expect(supabaseAdmin.from).not.toHaveBeenCalled();
    expect(rejectMock).not.toHaveBeenCalled();
  });
});
