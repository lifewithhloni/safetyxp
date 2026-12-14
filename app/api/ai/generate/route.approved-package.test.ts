import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";
import { readyV2Source } from "@/test/fixtures/generation-source";

/**
 * Stage R10.3-2C.5.1: POST /api/ai/generate answers a document that already has an approved or
 * published package with a fixed 409 APPROVED_PACKAGE_EXISTS (refused atomically by the admission,
 * migration 041). Mocks as in route.source-readiness.test.ts, but the job service's real error class
 * and message are used.
 */

const requireAuthenticatedRole = jest.fn() as jest.MockedFunction<
  () => Promise<{ profile: { id: string; company_id: string; role: string } | null; response: Response | null }>
>;
const createServerSupabaseClient = jest.fn() as jest.MockedFunction<() => Promise<{ from: (table: string) => unknown }>>;
const canTriggerAiGeneration = jest.fn() as jest.MockedFunction<() => boolean>;
const createAiGenerationJob = jest.fn() as jest.MockedFunction<(input: unknown) => Promise<{ jobId: string; status: string }>>;
const reportUnexpectedApiError = jest.fn();

jest.mock("@/lib/security/api-security", () => ({
  enforceRateLimit: jest.fn(() => null),
  enforceSameOriginForMutations: jest.fn(() => null),
  requireAuthenticatedRole,
  reportUnexpectedApiError,
  safeErrorResponse: jest.fn((status: number, message: string) => Response.json({ error: message }, { status })),
  safeForbiddenOrNotFound: jest.fn(() => Response.json({ error: "Not found." }, { status: 404 })),
}));
jest.mock("@/lib/supabase/server", () => ({ createServerSupabaseClient }));
jest.mock("@/services/ai/ai-security.service", () => ({ canTriggerAiGeneration }));
jest.mock("@/services/ai/ai-job.service", () => ({
  ...(jest.requireActual("@/services/ai/ai-job.service") as object),
  createAiGenerationJob,
}));

import { AiJobApprovedPackageError, APPROVED_PACKAGE_EXISTS_MESSAGE } from "@/services/ai/ai-job.service";
import { POST } from "./route";

const TEXT = "A long extracted policy document body that clearly exceeds the ready threshold for AI generation.";
const ADMIN = { id: "admin-1", company_id: "company-a", role: "admin" };
const request = () => new NextRequest("https://example.com/api/ai/generate", {
  method: "POST",
  headers: { origin: "https://example.com", host: "example.com", "x-forwarded-for": "203.0.113.11" },
  body: JSON.stringify({ policyId: "policy-1", policyDocumentId: "doc-1" }),
});

function arrange() {
  const query = (data: Record<string, unknown>) => {
    const builder = { select: jest.fn(() => builder), eq: jest.fn(() => builder), maybeSingle: jest.fn(async () => ({ data, error: null })) };
    return builder;
  };
  createServerSupabaseClient.mockResolvedValue({
    from: jest.fn((table: string) => (table === "policies"
      ? query({ id: "policy-1", company_id: "company-a", title: "Policy" })
      : query({ id: "doc-1", company_id: "company-a", policy_id: "policy-1", ...readyV2Source(TEXT) }))),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  requireAuthenticatedRole.mockResolvedValue({ profile: ADMIN, response: null });
  canTriggerAiGeneration.mockReturnValue(true);
  arrange();
});

describe("generate route: approved or published package", () => {
  it("answers 409 APPROVED_PACKAGE_EXISTS with the fixed message only", async () => {
    createAiGenerationJob.mockRejectedValue(new AiJobApprovedPackageError());

    const response = await POST(request());

    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toEqual({ error: APPROVED_PACKAGE_EXISTS_MESSAGE, code: "APPROVED_PACKAGE_EXISTS" });
    expect(JSON.stringify(body)).not.toMatch(/job|[0-9a-f]{8}-|sha|path|policy-1|doc-1|company-a/i);
    expect(reportUnexpectedApiError).not.toHaveBeenCalled();
  });

  it("the job service was asked for the verified company and actor, never anything from the body beyond the ids", async () => {
    createAiGenerationJob.mockRejectedValue(new AiJobApprovedPackageError());
    await POST(request());
    expect(createAiGenerationJob).toHaveBeenCalledWith({
      companyId: "company-a", policyId: "policy-1", policyDocumentId: "doc-1", createdBy: "admin-1", campaignId: undefined, requestGeneration: true,
    });
  });

  it("an error that only resembles it by message is still a fixed 500", async () => {
    createAiGenerationJob.mockRejectedValue(new Error("approved_package_exists"));
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Unable to start AI generation." });
  });
});
