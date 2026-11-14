import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { SOURCE_NOT_READY_CODE, SOURCE_NOT_READY_MESSAGE } from "@/services/ai/generation-source-readiness.service";
import { NextRequest } from "next/server";
import { readyV2Source } from "@/test/fixtures/generation-source";

const requireAuthenticatedRole = jest.fn() as jest.MockedFunction<
  () => Promise<{ profile: { id: string; company_id: string; role: string } | null; response: Response | null }>
>;
const enforceRateLimit = jest.fn(() => null) as jest.MockedFunction<() => null>;
const enforceSameOriginForMutations = jest.fn(() => null) as jest.MockedFunction<() => null>;
const reportUnexpectedApiError = jest.fn() as jest.MockedFunction<(error: unknown, operation: string) => void>;
const safeErrorResponse = jest.fn((status: number, message: string) =>
  Response.json({ error: message }, { status })
) as jest.MockedFunction<(status: number, message: string) => Response>;
const safeForbiddenOrNotFound = jest.fn(() =>
  Response.json({ error: "Not found." }, { status: 404 })
) as jest.MockedFunction<() => Response>;

const createServerSupabaseClient = jest.fn() as jest.MockedFunction<() => Promise<{ from: (table: string) => unknown }>>;
const canTriggerAiGeneration = jest.fn() as jest.MockedFunction<() => boolean>;
const createAiGenerationJob = jest.fn() as jest.MockedFunction<() => Promise<{ jobId: string; status: string }>>;
const processAiGenerationJob = jest.fn() as jest.MockedFunction<() => Promise<void>>;

jest.mock("@/lib/security/api-security", () => ({
  enforceRateLimit,
  enforceSameOriginForMutations,
  requireAuthenticatedRole,
  reportUnexpectedApiError,
  safeErrorResponse,
  safeForbiddenOrNotFound,
}));

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient,
}));

jest.mock("@/services/ai/ai-security.service", () => ({
  canTriggerAiGeneration,
}));

jest.mock("@/services/ai/ai-job.service", () => {
  // The real source-budget rule and message: only job creation and processing are faked.
  const actual = jest.requireActual<typeof import("@/services/ai/ai-job.service")>("@/services/ai/ai-job.service");
  return {
    AiJobEnqueueRejectedError: class AiJobEnqueueRejectedError extends Error {},
    AiJobSourcePinError: actual.AiJobSourcePinError,
    SOURCE_PIN_MESSAGE: actual.SOURCE_PIN_MESSAGE,
    createAiGenerationJob,
    processAiGenerationJob,
    isSourceTextWithinGenerationBudget: actual.isSourceTextWithinGenerationBudget,
    SOURCE_TEXT_CHAR_BUDGET: actual.SOURCE_TEXT_CHAR_BUDGET,
    SOURCE_TEXT_TOO_LARGE_CODE: actual.SOURCE_TEXT_TOO_LARGE_CODE,
    SOURCE_TEXT_TOO_LARGE_MESSAGE: actual.SOURCE_TEXT_TOO_LARGE_MESSAGE,
  };
});

import { POST } from "./route";
import { AiJobEnqueueRejectedError } from "@/services/ai/ai-job.service";

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest("https://example.com/api/ai/generate", {
    method: "POST",
    headers: {
      origin: "https://example.com",
      host: "example.com",
      "x-forwarded-for": "203.0.113.10",
    },
    body: JSON.stringify(body),
  });
}

function makeQuery(data: Record<string, unknown> | null) {
  return {
    select: jest.fn().mockReturnThis() as jest.MockedFunction<() => unknown>,
    eq: jest.fn().mockReturnThis() as jest.MockedFunction<() => unknown>,
    maybeSingle: jest.fn(async () => ({ data, error: null })) as jest.MockedFunction<() => Promise<{ data: Record<string, unknown> | null; error: null }>>,
  };
}

describe("AI generation route contract", () => {
  const adminProfile = { id: "admin-1", company_id: "company-a", role: "admin" };

  beforeEach(() => {
    jest.clearAllMocks();
    requireAuthenticatedRole.mockReset();
    createServerSupabaseClient.mockReset();
    canTriggerAiGeneration.mockReset();
    createAiGenerationJob.mockReset();
    processAiGenerationJob.mockReset();
    reportUnexpectedApiError.mockReset();
  });

  it("returns the existing 401 for unauthenticated requests and does not invoke generation", async () => {
    requireAuthenticatedRole.mockResolvedValue({
      profile: null,
      response: safeErrorResponse(401, "Unauthorized."),
    });

    const response = await POST(makeRequest({ policyId: "policy-1", policyDocumentId: "doc-1" }));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized." });
    expect(requireAuthenticatedRole).toHaveBeenCalledWith(["admin", "super_admin"]);
    expect(createServerSupabaseClient).not.toHaveBeenCalled();
    expect(createAiGenerationJob).not.toHaveBeenCalled();
    expect(reportUnexpectedApiError).not.toHaveBeenCalled();
  });

  it("denies insufficient-role requests before generation starts", async () => {
    requireAuthenticatedRole.mockResolvedValue({
      profile: null,
      response: safeErrorResponse(403, "Forbidden."),
    });

    const response = await POST(makeRequest({ policyId: "policy-1", policyDocumentId: "doc-1" }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "Forbidden." });
    expect(createServerSupabaseClient).not.toHaveBeenCalled();
    expect(createAiGenerationJob).not.toHaveBeenCalled();
  });

  it("rejects cross-company policy or document ownership without starting AI generation", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    createServerSupabaseClient.mockResolvedValue({
      from: jest.fn((table: string) => {
        if (table === "policies") {
          return makeQuery({ id: "policy-1", company_id: "company-b", title: "Other Company Policy" });
        }
        return makeQuery({ id: "doc-1", company_id: "company-b", policy_id: "policy-1", ...readyV2Source("A reasonably long paragraph for generation. ".repeat(6)) });
      }),
    });
    canTriggerAiGeneration.mockReturnValue(false);

    const response = await POST(makeRequest({ policyId: "policy-1", policyDocumentId: "doc-1" }));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Not found." });
    expect(createAiGenerationJob).not.toHaveBeenCalled();
    expect(processAiGenerationJob).not.toHaveBeenCalled();
  });

  it("returns the current 4xx contract for missing required fields and insufficient extracted text", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });

    const missingFieldsResponse = await POST(makeRequest({ policyDocumentId: "doc-1" }));
    expect(missingFieldsResponse.status).toBe(400);
    await expect(missingFieldsResponse.json()).resolves.toEqual({ error: "Invalid request payload." });

    createServerSupabaseClient.mockResolvedValue({
      from: jest.fn((table: string) => {
        if (table === "policies") {
          return makeQuery({ id: "policy-1", company_id: "company-a", title: "Current Policy" });
        }
        return makeQuery({ id: "doc-1", company_id: "company-a", policy_id: "policy-1", ...readyV2Source("too short") });
      }),
    });
    canTriggerAiGeneration.mockReturnValue(true);

    const invalidParametersResponse = await POST(makeRequest({ policyId: "policy-1", policyDocumentId: "doc-1" }));
    expect(invalidParametersResponse.status).toBe(409);
    // Stage 2E.2: refused by the source-readiness gate, with its one fixed response.
    await expect(invalidParametersResponse.json()).resolves.toEqual({ error: SOURCE_NOT_READY_MESSAGE, code: SOURCE_NOT_READY_CODE });
  });

  it("enqueues a durable job for a valid authorized request without processing it inline", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    createServerSupabaseClient.mockResolvedValue({
      from: jest.fn((table: string) => {
        if (table === "policies") {
          return makeQuery({ id: "policy-1", company_id: "company-a", title: "Current Policy" });
        }
        return makeQuery({ id: "doc-1", company_id: "company-a", policy_id: "policy-1", ...readyV2Source("A long extracted policy document body that clearly exceeds the ready threshold for AI generation.") });
      }),
    });
    canTriggerAiGeneration.mockReturnValue(true);
    createAiGenerationJob.mockImplementation(async () => ({ jobId: "job-123", status: "QUEUED" }));

    const response = await POST(makeRequest({ policyId: "policy-1", policyDocumentId: "doc-1", campaignId: "campaign-1" }));

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ success: true, jobId: "job-123", status: "QUEUED" });
    expect(createAiGenerationJob).toHaveBeenCalledWith({
      companyId: "company-a",
      policyId: "policy-1",
      policyDocumentId: "doc-1",
      createdBy: "admin-1",
      campaignId: "campaign-1",
      requestGeneration: true,
    });
    // The cron worker processes the job; the request no longer fires it off.
    expect(processAiGenerationJob).not.toHaveBeenCalled();
    expect(reportUnexpectedApiError).not.toHaveBeenCalled();
  });

  it("answers a campaign outside the requester's company or policy with the safe 404 and no job", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    createServerSupabaseClient.mockResolvedValue({
      from: jest.fn((table: string) => {
        if (table === "policies") {
          return makeQuery({ id: "policy-1", company_id: "company-a", title: "Current Policy" });
        }
        return makeQuery({ id: "doc-1", company_id: "company-a", policy_id: "policy-1", ...readyV2Source("A long extracted policy document body that clearly exceeds the ready threshold for AI generation.") });
      }),
    });
    canTriggerAiGeneration.mockReturnValue(true);
    createAiGenerationJob.mockImplementation(async () => {
      throw new AiJobEnqueueRejectedError("Campaign does not belong to the requester's company and policy.");
    });

    const response = await POST(makeRequest({ policyId: "policy-1", policyDocumentId: "doc-1", campaignId: "campaign-other" }));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Not found." });
    expect(createAiGenerationJob).toHaveBeenCalledWith(expect.objectContaining({ companyId: "company-a", campaignId: "campaign-other" }));
    expect(reportUnexpectedApiError).not.toHaveBeenCalled();
  });

  it("returns the real status of an existing job instead of a hardcoded QUEUED", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    createServerSupabaseClient.mockResolvedValue({
      from: jest.fn((table: string) => {
        if (table === "policies") {
          return makeQuery({ id: "policy-1", company_id: "company-a", title: "Current Policy" });
        }
        return makeQuery({ id: "doc-1", company_id: "company-a", policy_id: "policy-1", ...readyV2Source("A long extracted policy document body that clearly exceeds the ready threshold for AI generation.") });
      }),
    });
    canTriggerAiGeneration.mockReturnValue(true);
    createAiGenerationJob.mockImplementation(async () => ({ jobId: "job-under-review", status: "READY_FOR_REVIEW" }));

    const response = await POST(makeRequest({ policyId: "policy-1", policyDocumentId: "doc-1" }));

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ success: true, jobId: "job-under-review", status: "READY_FOR_REVIEW" });
  });

  it("rate limits before authenticating or enqueueing", async () => {
    enforceRateLimit.mockReturnValueOnce(Response.json({ error: "Too many requests." }, { status: 429 }) as never);

    const response = await POST(makeRequest({ policyId: "policy-1", policyDocumentId: "doc-1" }));

    expect(response.status).toBe(429);
    expect(requireAuthenticatedRole).not.toHaveBeenCalled();
    expect(createAiGenerationJob).not.toHaveBeenCalled();
  });

  it("does not enqueue when the document is not found for the policy", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    createServerSupabaseClient.mockResolvedValue({
      from: jest.fn((table: string) => {
        if (table === "policies") {
          return makeQuery({ id: "policy-1", company_id: "company-a", title: "Current Policy" });
        }
        return makeQuery(null);
      }),
    });

    const response = await POST(makeRequest({ policyId: "policy-1", policyDocumentId: "doc-other" }));

    expect(response.status).toBe(404);
    expect(createAiGenerationJob).not.toHaveBeenCalled();
  });

  it("reports unexpected generation failures once and does not leak request or policy data to Sentry", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    createServerSupabaseClient.mockResolvedValue({
      from: jest.fn((table: string) => {
        if (table === "policies") {
          return makeQuery({ id: "policy-1", company_id: "company-a", title: "Current Policy" });
        }
        return makeQuery({ id: "doc-1", company_id: "company-a", policy_id: "policy-1", ...readyV2Source("A long extracted policy document body that clearly exceeds the ready threshold for AI generation.") });
      }),
    });
    canTriggerAiGeneration.mockReturnValue(true);
    createAiGenerationJob.mockImplementation(async () => {
      throw new Error("AI generation failed.");
    });

    const response = await POST(makeRequest({ policyId: "policy-1", policyDocumentId: "doc-1" }));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Unable to start AI generation." });
    expect(reportUnexpectedApiError).toHaveBeenCalledTimes(1);
    expect(reportUnexpectedApiError.mock.calls[0][1]).toBe("generate_ai_content");
    expect(JSON.stringify(reportUnexpectedApiError.mock.calls[0][0])).not.toContain("policy-1");
    expect(JSON.stringify(reportUnexpectedApiError.mock.calls[0][0])).not.toContain("company-a");
    expect(JSON.stringify(reportUnexpectedApiError.mock.calls[0][0])).not.toContain("admin-1");
    expect(JSON.stringify(reportUnexpectedApiError.mock.calls[0][0])).not.toContain("sourceText");
    expect(JSON.stringify(reportUnexpectedApiError.mock.calls[0][0])).not.toContain("Current Policy");
  });
});

describe("AI generation route — source budget (H1 Gate 1)", () => {
  const adminProfile = { id: "admin-1", company_id: "company-a", role: "admin" };

  /** A ready document whose complete extracted text is exactly `length` characters. */
  function arrange(length: number) {
    const documentQuery = makeQuery({
      id: "doc-1",
      company_id: "company-a",
      policy_id: "policy-1",
      ...readyV2Source("Policy text. ".repeat(Math.ceil(length / 13)).slice(0, length)),
    });
    const from = jest.fn((table: string) =>
      table === "policies" ? makeQuery({ id: "policy-1", company_id: "company-a", title: "Current Policy" }) : documentQuery,
    );
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    createServerSupabaseClient.mockResolvedValue({ from });
    canTriggerAiGeneration.mockReturnValue(true);
    createAiGenerationJob.mockImplementation(async () => ({ jobId: "job-123", status: "QUEUED" }));
    return { from, documentQuery };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    requireAuthenticatedRole.mockReset();
    createServerSupabaseClient.mockReset();
    canTriggerAiGeneration.mockReset();
    createAiGenerationJob.mockReset();
    processAiGenerationJob.mockReset();
    reportUnexpectedApiError.mockReset();
  });

  it("keeps the existing 80,000-character budget", async () => {
    const { SOURCE_TEXT_CHAR_BUDGET } = await import("@/services/ai/ai-job.service");
    expect(SOURCE_TEXT_CHAR_BUDGET).toBe(80_000);
  });

  it.each([79_999, 80_000])("requests generation for a document of %i characters", async (length) => {
    arrange(length);
    const response = await POST(makeRequest({ policyId: "policy-1", policyDocumentId: "doc-1" }));

    expect(response.status).toBe(202);
    expect(createAiGenerationJob).toHaveBeenCalledTimes(1);
    expect(createAiGenerationJob).toHaveBeenCalledWith(expect.objectContaining({ requestGeneration: true }));
  });

  it.each([80_001, 150_000, 1_000_000])(
    "refuses a document of %i characters with 422 before any job is created or requested",
    async (length) => {
      const { from, documentQuery } = arrange(length);
      const response = await POST(makeRequest({ policyId: "policy-1", policyDocumentId: "doc-1" }));

      expect(response.status).toBe(422);
      const body = await response.json();
      expect(body.code).toBe("source_text_too_large");
      expect(createAiGenerationJob).not.toHaveBeenCalled();
      expect(processAiGenerationJob).not.toHaveBeenCalled();
      expect(reportUnexpectedApiError).not.toHaveBeenCalled();
      // Read-only: the document is only selected, never updated, so it stays ready.
      expect(from.mock.calls.map(([table]) => table)).toEqual(["policies", "policy_documents"]);
      expect(Object.keys(documentQuery)).toEqual(["select", "eq", "maybeSingle"]);
    },
  );

  it("explains the refusal safely: upload succeeded, nothing generated, document unchanged, larger documents not yet supported", async () => {
    arrange(150_000);
    const body = await (await POST(makeRequest({ policyId: "policy-1", policyDocumentId: "doc-1" }))).json();

    expect(body.error).toMatch(/uploaded and its text was extracted successfully/);
    expect(body.error).toMatch(/has not been changed or deleted/);
    expect(body.error).toMatch(/longer than 80,000 characters/);
    expect(body.error).toMatch(/no training content was generated/);
    expect(body.error).toMatch(/until larger-document processing is available/);
    expect(body.error).not.toMatch(/Policy text\.|openai|provider|stack|\.ts\b|budgetSourceText/i);
    // Distinguishable from the temporary and readiness failures.
    expect(body.code).not.toBe(undefined);
    expect(body.error).not.toBe("Unable to start AI generation.");
    expect(body.error).not.toBe("Policy text is not ready for AI generation.");
  });
});
