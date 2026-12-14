import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

/**
 * Phase 8 Stage R10.2-3: POST /api/ai/packages/[jobId]/reject.
 *
 * The real route, the real same-origin check, rate limiter and authentication guard, and the real
 * strict body parser and error mapping of the package review service run. Only the service's two
 * decision functions (covered by ai-package-review.service.test; the real rejectAiPackage is used for
 * reason validation, which it performs before any read), the session profile, the Supabase admin
 * client (a tripwire) and Sentry are replaced. The legacy per-row review service is a tripwire too.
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
import * as packageReview from "@/services/ai/ai-package-review.service";
import {
  AiPackageReviewError,
  approveAiPackage,
  rejectAiPackage,
  type AiPackageDecisionOutcome,
} from "@/services/ai/ai-package-review.service";
import { POST } from "./route";

const actualService = jest.requireActual("@/services/ai/ai-package-review.service") as typeof packageReview;

const COMPANY_A = "a1000000-0000-4000-8000-0000000000a1";
const COMPANY_B = "b2000000-0000-4000-8000-0000000000b2";
const JOB_A = "a1000000-0000-4000-8000-00000000a001";
const ADMIN_A = "a1000000-0000-4000-8000-0000000000c1";
const DIGEST = "d".repeat(64);
const REASON = "The generated training content does not adequately cover the source policy.";
const RAW = 'ERROR: insert or update on table "content_reviews" violates check constraint; extracted_text=FULL-SOURCE';

const approveMock = approveAiPackage as jest.MockedFunction<typeof approveAiPackage>;
const rejectMock = rejectAiPackage as jest.MockedFunction<typeof rejectAiPackage>;

function profile(patch: Record<string, unknown> = {}) {
  return { id: ADMIN_A, company_id: COMPANY_A, email: "a@a.test", first_name: "A", last_name: "Admin", role: "admin", ...patch };
}

let ip = 0;
function post(body: unknown, options: { jobId?: string; headers?: Record<string, string>; raw?: string; sameIp?: string } = {}) {
  const request = new NextRequest(`https://app.example/api/ai/packages/${options.jobId ?? JOB_A}/reject`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: "app.example",
      origin: "https://app.example",
      "x-forwarded-for": options.sameIp ?? `10.2.0.${(ip += 1)}`,
      ...options.headers,
    },
    body: options.raw ?? JSON.stringify(body),
  });
  return POST(request, { params: Promise.resolve({ jobId: options.jobId ?? JOB_A }) });
}

function validBody(patch: Record<string, unknown> = {}) {
  return { requestId: randomUUID(), packageDigest: DIGEST, reason: REASON, ...patch };
}

function outcome(requestId: string, patch: Partial<AiPackageDecisionOutcome> = {}): AiPackageDecisionOutcome {
  return { jobId: JOB_A, requestId, decision: "rejected", status: "REJECTED", jobStatus: "REJECTED", packageDigest: DIGEST, replayed: false, ...patch };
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
  rejectMock.mockImplementation(async (input) => outcome(input.requestId));
});

describe("POST /api/ai/packages/[jobId]/reject", () => {
  it("rejects for an active admin through the shared service, with the actor and company from the verified profile", async () => {
    const body = validBody();
    const response = await post(body, { jobId: JOB_A.toUpperCase() });
    expect(response.status).toBe(200);
    expectNoStore(response);
    expect(await json(response)).toEqual({ success: true, result: outcome(body.requestId) });
    expect(rejectMock).toHaveBeenCalledTimes(1);
    expect(rejectMock).toHaveBeenCalledWith({
      reviewer: { actorId: ADMIN_A, companyId: COMPANY_A, role: "admin" },
      jobId: JOB_A,
      requestId: body.requestId,
      packageDigest: DIGEST,
      reason: REASON,
    });
    expect(approveMock).not.toHaveBeenCalled();
  });

  it("accepts a super_admin, still scoped to the company of their own profile", async () => {
    mockState.profile = profile({ role: "super_admin" });
    expect((await post(validBody())).status).toBe(200);
    expect(rejectMock.mock.calls[0][0].reviewer).toEqual({ actorId: ADMIN_A, companyId: COMPANY_A, role: "super_admin" });
  });

  it("refuses unauthenticated (and deactivated) users with 401, employees and company-less profiles with 403", async () => {
    mockState.profile = null;
    const anonymous = await post(validBody());
    expect(anonymous.status).toBe(401);
    expectNoStore(anonymous);
    mockState.profile = profile({ role: "employee" });
    expect((await post(validBody())).status).toBe(403);
    mockState.profile = profile({ company_id: null });
    expect((await post(validBody())).status).toBe(403);
    expectNothingCalled();
  });

  it("never trusts a company or actor id from the body", async () => {
    for (const extra of [{ companyId: COMPANY_B }, { actorId: randomUUID() }, { company_id: COMPANY_B }, { action: "reject" }]) {
      const response = await post(validBody(extra));
      expect(response.status).toBe(400);
      expect(await json(response)).toMatchObject({ success: false, outcome: "invalid_request" });
    }
    expectNothingCalled();
  });

  it("answers an invalid job id with the same safe 404 as a missing job", async () => {
    for (const jobId of ["not-a-uuid", "1234"]) {
      const response = await post(validBody(), { jobId });
      expect(response.status).toBe(404);
      expectNoStore(response);
      expect(await json(response)).toEqual({ error: "Not found." });
    }
    expectNothingCalled();
  });

  it("refuses malformed JSON, missing or invalid fields and any acknowledgement with fixed 400 responses", async () => {
    const cases: Array<[unknown, string, string?]> = [
      [undefined, "invalid_request", "{\"requestId\":"],
      [null, "invalid_request"],
      [{}, "invalid_request"],
      [{ packageDigest: DIGEST, reason: REASON }, "invalid_request"],
      [validBody({ requestId: "x" }), "invalid_request"],
      [validBody({ packageDigest: undefined }), "invalid_package_digest"],
      [validBody({ packageDigest: "z".repeat(64) }), "invalid_package_digest"],
      [validBody({ reason: undefined }), "invalid_rejection_reason"],
      [validBody({ reason: 42 }), "invalid_rejection_reason"],
      [validBody({ groundingAcknowledgement: { acknowledged: true, groundingContentSha256: DIGEST, warningCount: 1 } }), "grounding_acknowledgement_not_allowed"],
    ];
    for (const [body, code, raw] of cases) {
      const response = await post(body, raw ? { raw } : {});
      expect(response.status).toBe(400);
      expectNoStore(response);
      expect(await json(response)).toMatchObject({ success: false, outcome: code });
    }
    expectNothingCalled();
  });

  it("an invalid reason (too short, too long, whitespace only, ambiguous edge characters) is refused by the shared service before any read", async () => {
    rejectMock.mockImplementation(actualService.rejectAiPackage);
    const nbsp = String.fromCodePoint(0xa0);
    for (const reason of ["too short", " ".repeat(20), "\n\t\n", "x".repeat(2001), `${nbsp}${REASON}`, `${REASON}${String.fromCodePoint(0xfeff)}`]) {
      const response = await post(validBody({ reason }));
      expect(response.status).toBe(400);
      expectNoStore(response);
      expect(await json(response)).toMatchObject({ success: false, outcome: "invalid_rejection_reason" });
    }
    expect(supabaseAdmin.from).not.toHaveBeenCalled();
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  });

  it("enforces same-origin before anything else", async () => {
    mockState.profile = null;
    for (const headers of <Array<Record<string, string>>>[{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }]) {
      const response = await post(validBody(), { headers });
      expect(response.status).toBe(403);
      expectNoStore(response);
    }
    expectNothingCalled();
  });

  it("rate-limits per client (30 per minute) with a no-store 429, independently of approval", async () => {
    const sameIp = `10.8.8.${Math.floor(Math.random() * 200)}`;
    for (let i = 0; i < 30; i += 1) expect((await post(validBody(), { sameIp })).status).toBe(200);
    const limited = await post(validBody(), { sameIp });
    expect(limited.status).toBe(429);
    expectNoStore(limited);
    expect(rejectMock).toHaveBeenCalledTimes(30);
  });

  it("maps service refusals to the fixed 404 / 409 / 503 responses", async () => {
    const cases: Array<[ConstructorParameters<typeof AiPackageReviewError>[0], number]> = [
      ["not_found", 404],
      ["package_changed", 409],
      ["request_id_conflict", 409],
      ["package_not_reviewable", 409],
      ["package_invalid", 409],
      ["policy_unavailable", 409],
      ["transition_failed", 500],
    ];
    for (const [code, status] of cases) {
      rejectMock.mockRejectedValueOnce(new AiPackageReviewError(code));
      const response = await post(validBody());
      expect(response.status).toBe(status);
      expectNoStore(response);
      expect(await json(response)).toMatchObject({ success: false, outcome: code });
    }
    const requestId = randomUUID();
    rejectMock.mockRejectedValueOnce(new AiPackageReviewError("review_retry", requestId));
    const retry = await post(validBody({ requestId }));
    expect(retry.status).toBe(503);
    expect(await json(retry)).toMatchObject({ outcome: "review_retry", requestId, retryWithSameRequestId: true });
  });

  it("an unexpected error is a safe 500 with no raw database text, and is reported", async () => {
    rejectMock.mockRejectedValueOnce(new Error(RAW));
    const response = await post(validBody());
    expect(response.status).toBe(500);
    expectNoStore(response);
    const text = await response.text();
    expect(text).not.toMatch(/content_reviews|extracted_text|FULL-SOURCE/);
    expect(reportServerError).toHaveBeenCalledTimes(1);
  });

  it("never invokes the legacy per-row review, the database directly or the approve path", async () => {
    await post(validBody());
    for (const fn of [legacyReview.approveGeneratedContent, legacyReview.rejectGeneratedContent, legacyReview.publishGeneratedContent, legacyReview.regenerateGeneratedContent]) expect(fn).not.toHaveBeenCalled();
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
    expect(supabaseAdmin.from).not.toHaveBeenCalled();
    expect(approveMock).not.toHaveBeenCalled();
  });
});
