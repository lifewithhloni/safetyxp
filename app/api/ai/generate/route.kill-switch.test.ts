import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

/**
 * Phase 8 Stage S1: POST /api/ai/generate with the central AI generation switch off. Mocks as in
 * route.source-readiness.test.ts; the real switch runs.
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
jest.mock("@/services/ai/ai-job.service", () => {
  const actual = jest.requireActual<typeof import("@/services/ai/ai-job.service")>("@/services/ai/ai-job.service");
  return {
    AiJobEnqueueRejectedError: class AiJobEnqueueRejectedError extends Error {},
    AiJobSourcePinError: actual.AiJobSourcePinError,
    SOURCE_PIN_MESSAGE: actual.SOURCE_PIN_MESSAGE,
    createAiGenerationJob,
    isSourceTextWithinGenerationBudget: actual.isSourceTextWithinGenerationBudget,
    SOURCE_TEXT_TOO_LARGE_CODE: actual.SOURCE_TEXT_TOO_LARGE_CODE,
    SOURCE_TEXT_TOO_LARGE_MESSAGE: actual.SOURCE_TEXT_TOO_LARGE_MESSAGE,
  };
});

import { POST } from "./route";
import { AiGenerationDisabledError } from "@/services/ai/ai-generation-switch";
import { readyV2Source } from "@/test/fixtures/generation-source";

const TEXT = "A long extracted policy document body that clearly exceeds the ready threshold for AI generation.";
const ADMIN = { id: "admin-1", company_id: "company-a", role: "admin" };
const DISABLED = { error: "AI generation is currently unavailable.", code: "ai_generation_disabled" };

const request = () => new NextRequest("https://example.com/api/ai/generate", {
  method: "POST",
  headers: { origin: "https://example.com", host: "example.com", "x-forwarded-for": "203.0.113.10" },
  body: JSON.stringify({ policyId: "policy-1", policyDocumentId: "doc-1" }),
});

function arrangeDatabase() {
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

const ORIGINAL = process.env.AI_GENERATION_ENABLED;
beforeEach(() => {
  jest.clearAllMocks();
  process.env.AI_GENERATION_ENABLED = "true";
  requireAuthenticatedRole.mockResolvedValue({ profile: ADMIN, response: null });
  canTriggerAiGeneration.mockReturnValue(true);
  createAiGenerationJob.mockResolvedValue({ jobId: "job-1", status: "QUEUED" });
  arrangeDatabase();
});
afterEach(() => {
  process.env.AI_GENERATION_ENABLED = ORIGINAL;
});

describe("generate route with AI generation disabled", () => {
  it.each<[string, string | undefined]>([["missing", undefined], ["false", "false"], ["invalid", "TRUE"]])(
    "answers 503 with the fixed code when the switch is %s; no job is created or released and no data is read",
    async (_label, value) => {
      if (value === undefined) delete process.env.AI_GENERATION_ENABLED;
      else process.env.AI_GENERATION_ENABLED = value;

      const response = await POST(request());

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual(DISABLED);
      expect(response.headers.get("retry-after")).toBeNull();
      expect(createAiGenerationJob).not.toHaveBeenCalled();
      expect(createServerSupabaseClient).not.toHaveBeenCalled();
      expect(reportUnexpectedApiError).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["401 for an unauthenticated caller", 401],
    ["403 for an employee", 403],
  ])("keeps the existing %s (checked before the switch)", async (_label, status) => {
    delete process.env.AI_GENERATION_ENABLED;
    requireAuthenticatedRole.mockResolvedValue({ profile: null, response: Response.json({ error: "x" }, { status }) });

    const response = await POST(request());

    expect(response.status).toBe(status);
    expect(createAiGenerationJob).not.toHaveBeenCalled();
  });

  it("maps a switch change between the route check and the job service to the same 503", async () => {
    createAiGenerationJob.mockRejectedValue(new AiGenerationDisabledError());

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(DISABLED);
    expect(reportUnexpectedApiError).not.toHaveBeenCalled();
  });

  it("works exactly as before while enabled", async () => {
    const response = await POST(request());
    expect(response.status).toBe(202);
    expect(createAiGenerationJob).toHaveBeenCalledWith(expect.objectContaining({ requestGeneration: true }));
  });
});
