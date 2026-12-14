import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

/**
 * Phase 10 Stage R10.3-2D.3: POST /api/ai/packages/[jobId]/materialize.
 *
 * The real route, the real same-origin check, rate limiter and authentication guard
 * (requireAuthenticatedRole), and the real strict body parser and error mapping of the
 * materialisation service run. Only the service's materializeAiPackage (covered by
 * ai-package-materialization.service.test), the session profile, the Supabase admin client (a
 * tripwire) and Sentry are replaced.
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
jest.mock("@/services/ai/ai-package-materialization.service", () => {
  const actual = jest.requireActual("@/services/ai/ai-package-materialization.service") as Record<string, unknown>;
  return { ...actual, materializeAiPackage: jest.fn() };
});

import { supabaseAdmin } from "@/lib/supabase/admin";
import {
  AiPackageMaterializationError,
  materializeAiPackage,
  type AiPackageMaterializationOutcome,
} from "@/services/ai/ai-package-materialization.service";
import { POST } from "./route";

const COMPANY_A = "a1000000-0000-4000-8000-0000000000a1";
const COMPANY_B = "b2000000-0000-4000-8000-0000000000b2";
const JOB = "a1000000-0000-4000-8000-00000000a001";
const CAMPAIGN = "a1000000-0000-4000-8000-00000000c001";
const ADMIN = "a1000000-0000-4000-8000-0000000000c1";

const materializeMock = materializeAiPackage as jest.MockedFunction<typeof materializeAiPackage>;

function profile(patch: Record<string, unknown> = {}) {
  return { id: ADMIN, company_id: COMPANY_A, email: "a@a.test", first_name: "A", last_name: "Admin", role: "admin", ...patch };
}

const outcome = (patch: Partial<AiPackageMaterializationOutcome> = {}): AiPackageMaterializationOutcome => ({
  jobId: JOB, campaignId: CAMPAIGN, created: true, counts: { lessons: 4, quizQuestions: 8, scenarios: 3, flashcards: 10 }, ...patch,
});

let ip = 0;
function post(body: unknown, options: { jobId?: string; headers?: Record<string, string>; raw?: string; sameIp?: string } = {}) {
  const request = new NextRequest(`https://app.example/api/ai/packages/${options.jobId ?? JOB}/materialize`, {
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
  return POST(request, { params: Promise.resolve({ jobId: options.jobId ?? JOB }) });
}

beforeEach(() => {
  mockState.profile = profile();
  materializeMock.mockReset();
});

describe("POST /api/ai/packages/[jobId]/materialize", () => {
  it("materialises with the verified actor and company only, answers 201 and no-store", async () => {
    materializeMock.mockResolvedValue(outcome());
    const response = await post({ campaignId: CAMPAIGN });
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ success: true, result: outcome() });
    expect(materializeMock).toHaveBeenCalledWith({ actor: { actorId: ADMIN, companyId: COMPANY_A, role: "admin" }, jobId: JOB, campaignId: CAMPAIGN });
  });

  it("answers 200 for an already-materialised package (a duplicate submission is a no-op)", async () => {
    materializeMock.mockResolvedValue(outcome({ created: false }));
    const response = await post({ campaignId: CAMPAIGN });
    expect(response.status).toBe(200);
    expect((await response.json()).result.created).toBe(false);
  });

  it("super_admin may materialise", async () => {
    mockState.profile = profile({ role: "super_admin" });
    materializeMock.mockResolvedValue(outcome());
    expect((await post({ campaignId: CAMPAIGN })).status).toBe(201);
  });

  it("refuses unauthenticated (401) and employees (403) before the service", async () => {
    mockState.profile = null;
    expect((await post({ campaignId: CAMPAIGN })).status).toBe(401);
    mockState.profile = profile({ role: "employee" });
    expect((await post({ campaignId: CAMPAIGN })).status).toBe(403);
    expect(materializeMock).not.toHaveBeenCalled();
  });

  it("refuses a cross-origin request before authentication", async () => {
    const response = await post({ campaignId: CAMPAIGN }, { headers: { origin: "https://evil.example" } });
    expect(response.status).toBe(403);
    expect(materializeMock).not.toHaveBeenCalled();
  });

  it("answers 404 for a malformed job id", async () => {
    const response = await post({ campaignId: CAMPAIGN }, { jobId: "not-a-uuid" });
    expect(response.status).toBe(404);
    expect(materializeMock).not.toHaveBeenCalled();
  });

  it.each<[string, { body?: unknown; raw?: string }]>([
    ["invalid JSON", { raw: "{" }],
    ["a missing campaign id", { body: {} }],
    ["a malformed campaign id", { body: { campaignId: "x" } }],
    ["a client-supplied company id", { body: { campaignId: CAMPAIGN, companyId: COMPANY_B } }],
    ["a client-supplied actor id", { body: { campaignId: CAMPAIGN, actorId: ADMIN } }],
    ["client-supplied content", { body: { campaignId: CAMPAIGN, quiz_questions: [{ correctAnswer: "x" }] } }],
  ])("answers 400 for %s without calling the service", async (_label, input) => {
    const response = await post(input.body, { raw: input.raw });
    expect(response.status).toBe(400);
    expect((await response.json()).outcome).toBe("invalid_request");
    expect(materializeMock).not.toHaveBeenCalled();
  });

  it.each<[string, number]>([
    ["forbidden", 403],
    ["not_found", 404],
    ["campaign_not_found", 404],
    ["campaign_has_ai_package", 409],
    ["package_not_approved", 409],
    ["campaign_not_draft", 409],
    ["policy_archived", 409],
    ["quiz_answer_invalid", 409],
    ["materialization_failed", 500],
    ["materialization_retry", 503],
    ["state_unknown", 503],
  ])("maps %s to %d with the fixed body", async (code, status) => {
    materializeMock.mockRejectedValue(new AiPackageMaterializationError(code as never));
    const response = await post({ campaignId: CAMPAIGN });
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.outcome).toBe(code);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("an unexpected error is a generic 500 that leaks nothing", async () => {
    materializeMock.mockRejectedValue(new Error('relation "campaign_ai_packages" secret=abc'));
    const response = await post({ campaignId: CAMPAIGN });
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("campaign_ai_packages");
  });

  it("never touches the database directly", async () => {
    materializeMock.mockResolvedValue(outcome());
    await post({ campaignId: CAMPAIGN });
    expect(supabaseAdmin.from).not.toHaveBeenCalled();
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  });

  it("is rate limited per address (30 per minute)", async () => {
    materializeMock.mockResolvedValue(outcome({ created: false }));
    const statuses: number[] = [];
    for (let i = 0; i < 31; i += 1) statuses.push((await post({ campaignId: CAMPAIGN }, { sameIp: "10.9.9.9" })).status);
    expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
  });
});
