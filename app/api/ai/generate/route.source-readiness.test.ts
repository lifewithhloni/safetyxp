import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";
import { readyV2Source } from "@/test/fixtures/generation-source";
import { hashCanonicalText } from "@/services/ai/document-structure.service";
import { SOURCE_NOT_READY_CODE, SOURCE_NOT_READY_MESSAGE } from "@/services/ai/generation-source-readiness.service";

/**
 * Phase 8 Stage 2E.2: POST /api/ai/generate applies the source-readiness gate before any job is
 * created or released. Mocks as in route.test.ts; the real gate and source-budget rule run.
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

const TEXT = "A long extracted policy document body that clearly exceeds the ready threshold for AI generation.";
const ADMIN = { id: "admin-1", company_id: "company-a", role: "admin" };

const request = () => new NextRequest("https://example.com/api/ai/generate", {
  method: "POST",
  headers: { origin: "https://example.com", host: "example.com", "x-forwarded-for": "203.0.113.10" },
  body: JSON.stringify({ policyId: "policy-1", policyDocumentId: "doc-1" }),
});

const selects: string[] = [];
function arrange(document: Record<string, unknown> | null) {
  selects.length = 0;
  const query = (data: Record<string, unknown> | null) => {
    const builder = {
      select: jest.fn((columns: string) => { selects.push(columns); return builder; }),
      eq: jest.fn(() => builder),
      maybeSingle: jest.fn(async () => ({ data, error: null })),
    };
    return builder;
  };
  createServerSupabaseClient.mockResolvedValue({
    from: jest.fn((table: string) => (table === "policies" ? query({ id: "policy-1", company_id: "company-a", title: "Policy" }) : query(document))),
  });
}
const doc = (overrides: Record<string, unknown> = {}) => ({ id: "doc-1", company_id: "company-a", policy_id: "policy-1", ...readyV2Source(TEXT), ...overrides });

beforeEach(() => {
  jest.clearAllMocks();
  requireAuthenticatedRole.mockResolvedValue({ profile: ADMIN, response: null });
  canTriggerAiGeneration.mockReturnValue(true);
  createAiGenerationJob.mockResolvedValue({ jobId: "job-1", status: "QUEUED" });
});

describe("generate route: source-readiness gate", () => {
  it("accepts a ready extraction-v2 document and requests generation", async () => {
    arrange(doc());
    const response = await POST(request());
    expect(response.status).toBe(202);
    expect(createAiGenerationJob).toHaveBeenCalledWith(expect.objectContaining({ policyDocumentId: "doc-1", requestGeneration: true }));
    // The gate's columns are what the route reads (through the RLS client).
    expect(selects).toContain("id, company_id, policy_id, processing_status, extraction_version, text_sha256, extracted_text");
  });

  it.each([
    ["a legacy document (no extraction-v2 metadata)", { extraction_version: null, text_sha256: null, parser_versions: null }],
    ["a failed document", { processing_status: "failed" }],
    ["a queued document", { processing_status: "queued" }],
    ["an extracting document", { processing_status: "extracting" }],
    ["a hash mismatch", { text_sha256: hashCanonicalText("different text that is long enough to be a policy body.") }],
    ["a malformed hash", { text_sha256: "not-a-hash" }],
    ["an unsupported extraction version", { extraction_version: 3 }],
    ["missing text", { extracted_text: null }],
  ])("refuses %s with one fixed 409, and creates or releases no job", async (_label, overrides) => {
    arrange(doc(overrides));
    const response = await POST(request());
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: SOURCE_NOT_READY_MESSAGE, code: SOURCE_NOT_READY_CODE });
    expect(createAiGenerationJob).not.toHaveBeenCalled();
    expect(reportUnexpectedApiError).not.toHaveBeenCalled();
  });

  it("never reveals the text, hash or the specific reason in the response", async () => {
    arrange(doc({ text_sha256: hashCanonicalText("other text, long enough to count as a policy body here.") }));
    const body = JSON.stringify(await (await POST(request())).json());
    expect(body).not.toContain(TEXT.slice(0, 20));
    expect(body).not.toMatch(/[0-9a-f]{64}|mismatch|legacy/);
  });

  it("keeps the existing protections: unauthenticated callers and other companies' documents get no job", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: null, response: Response.json({ error: "Unauthorized." }, { status: 401 }) });
    arrange(doc());
    expect((await POST(request())).status).toBe(401);

    requireAuthenticatedRole.mockResolvedValue({ profile: ADMIN, response: null });
    canTriggerAiGeneration.mockReturnValue(false);
    arrange(doc({ company_id: "company-b" }));
    expect((await POST(request())).status).toBe(404);

    expect(createAiGenerationJob).not.toHaveBeenCalled();
  });

  it("still applies the source budget to a ready document (422)", async () => {
    const huge = "Policy text. ".repeat(7000).slice(0, 80_001);
    arrange(doc(readyV2Source(huge)));
    const response = await POST(request());
    expect(response.status).toBe(422);
    expect(createAiGenerationJob).not.toHaveBeenCalled();
  });
});

describe("generate route: source pins (Stage 2E.3)", () => {
  it("passes no pin: the job service derives it from the document row itself", async () => {
    arrange(doc());
    await POST(request());
    expect(createAiGenerationJob).toHaveBeenCalledWith({
      companyId: "company-a", policyId: "policy-1", policyDocumentId: "doc-1", createdBy: "admin-1", campaignId: undefined, requestGeneration: true,
    });
  });

  it.each(["source_pin_missing", "source_pin_mismatch"] as const)(
    "answers an existing job refused for reuse (%s) with 409 and a fixed code, never a hash",
    async (code) => {
      const { AiJobSourcePinError, SOURCE_PIN_MESSAGE } = jest.requireActual<typeof import("@/services/ai/ai-job.service")>("@/services/ai/ai-job.service");
      arrange(doc());
      createAiGenerationJob.mockRejectedValue(new AiJobSourcePinError(code));

      const response = await POST(request());
      const body = await response.json();

      expect(response.status).toBe(409);
      expect(body).toEqual({ error: SOURCE_PIN_MESSAGE, code });
      expect(JSON.stringify(body)).not.toMatch(/[0-9a-f]{64}/);
      expect(JSON.stringify(body)).not.toContain(hashCanonicalText(TEXT));
      expect(reportUnexpectedApiError).not.toHaveBeenCalled();
    },
  );

  it("answers a document that stopped being ready before the job was created with the readiness 409", async () => {
    const { AiJobSourcePinError } = jest.requireActual<typeof import("@/services/ai/ai-job.service")>("@/services/ai/ai-job.service");
    arrange(doc());
    createAiGenerationJob.mockRejectedValue(new AiJobSourcePinError("source_not_ready"));

    const response = await POST(request());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: SOURCE_NOT_READY_MESSAGE, code: SOURCE_NOT_READY_CODE });
  });
});
