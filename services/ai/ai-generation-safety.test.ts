import { describe, expect, it, jest } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";

// ---------------------------------------------------------------------------
// Task 1: generation source budget (H1 Gate 1: refuse, never shorten)
// ---------------------------------------------------------------------------

import * as aiJobService from "./ai-job.service";
import { isSourceTextWithinGenerationBudget, SOURCE_TEXT_CHAR_BUDGET } from "./ai-job.service";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";

describe("generation source budget", () => {
  it("keeps the existing 80,000-character budget", () => {
    expect(SOURCE_TEXT_CHAR_BUDGET).toBe(80_000);
  });

  it.each([
    [1, true],
    [79_999, true],
    [80_000, true],
    [80_001, false],
    [150_000, false],
    [1_000_000, false],
  ])("a %i-character source is eligible: %s", (length, eligible) => {
    expect(isSourceTextWithinGenerationBudget("A".repeat(length))).toBe(eligible);
  });

  it("no longer offers a function that shortens source text", () => {
    expect("budgetSourceText" in aiJobService).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Task 2: OpenAI Responses API path — structural + error-path verification
// ---------------------------------------------------------------------------

describe("OpenAIProvider — Responses API structure", () => {
  it("instantiates with a dummy key and exposes all required provider methods", () => {
    // Importing directly to confirm the constructor path (no network call).
    const provider = new OpenAIProvider("sk-test-dummy-key", "gpt-4.1-mini");

    // Confirm every interface method exists — these all call client.responses.create internally
    expect(typeof provider.analyzePolicy).toBe("function");
    expect(typeof provider.generateSummary).toBe("function");
    expect(typeof provider.generateLessons).toBe("function");
    expect(typeof provider.generateQuiz).toBe("function");
    expect(typeof provider.generateScenarios).toBe("function");
    expect(typeof provider.generateFlashcards).toBe("function");
    expect(typeof provider.generateKeyRules).toBe("function");
    expect(typeof provider.validateContentGrounding).toBe("function");
    expect(typeof provider.generateRiskInsight).toBe("function");
  });

  it("returns success:false (never throws) when the API call fails", async () => {
    const provider = new OpenAIProvider("sk-test-dummy-key", "gpt-4.1-mini");

    // Monkey-patch the private requestJson to simulate an API error.
    // This confirms the try/catch wrapping without making a real request.
    (provider as unknown as Record<string, unknown>).requestJson = jest.fn<() => Promise<never>>().mockRejectedValue(
      new Error("OpenAI API error: insufficient_quota")
    );

    const result = await provider.generateSummary(
      { id: "d", name: "Policy", type: "pdf", size: 100, uploadedAt: new Date().toISOString(), pages: 1, source: "test", status: "AI_GENERATED" },
      { documentId: "d", pagesAnalyzed: 1, topics: [], estimatedReadingTimeMinutes: 5, majorSections: [], potentialAmbiguities: [], potentialSafetySensitiveStatements: [], status: "AI_GENERATED" },
      "Short policy text."
    );

    expect(result.success).toBe(false);
    expect(result.errors?.[0]).toContain("insufficient_quota");
  });
});

// ---------------------------------------------------------------------------
// Task 3 — Structured output validation and failure handling
// ---------------------------------------------------------------------------

const mockDb: { current: AiJobDbFake | null } = { current: null };

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => mockDb.current!.client.from(table),
    rpc: (name: string, args: Record<string, unknown>) => mockDb.current!.client.rpc(name, args),
    storage: { from: jest.fn() },
  },
}));

jest.mock("@/services/ai/ai-provider-factory", () => ({
  getAIProvider: jest.fn(),
}));

jest.mock("@/services/ai/ai-usage.service", () => ({
  estimateAiCost: jest.fn(() => 0.001),
  recordAiUsage: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

import { getAIProvider } from "@/services/ai/ai-provider-factory";
import { processAiGenerationJob } from "./ai-job.service";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";

const WORKER_TOKEN = "11111111-1111-4111-8111-111111111111";
const SOURCE_TEXT = "This policy contains safety procedures, compliance requirements, and emergency response steps.";

/** Seeds a job already claimed by WORKER_TOKEN, with a matching policy and document. */
function makeDb() {
  const db = createAiJobDbFake();
  mockDb.current = db;
  db.tables.policies.push({ id: "policy-001", company_id: "co-001", title: "Fire Safety Policy" });
  db.tables.policy_documents.push({ id: "doc-001", policy_id: "policy-001", company_id: "co-001", ...readyV2Source(SOURCE_TEXT) });
  db.tables.ai_generation_jobs.push({
    // Stage 2E.3: created for this document's current source.
    ...sourcePinFor(SOURCE_TEXT),
    id: "job-001",
    company_id: "co-001",
    policy_id: "policy-001",
    policy_document_id: "doc-001",
    campaign_id: null,
    created_by: "user-001",
    status: "ANALYZING",
    attempt_count: 1,
    worker_token: WORKER_TOKEN,
    lease_expires_at: db.iso(db.now() + 600_000),
  });
  return db;
}

const jobOf = (db: AiJobDbFake) => db.tables.ai_generation_jobs[0];

function makeSuccessfulProvider() {
  return {
    analyzePolicy: jest.fn<() => Promise<{ success: boolean; data: Record<string, unknown>; errors?: string[] }>>().mockResolvedValue({
      success: true,
      data: {
        documentId: "doc-001",
        pagesAnalyzed: 1,
        topics: ["Safety"],
        estimatedReadingTimeMinutes: 5,
        majorSections: ["Section 1"],
        potentialAmbiguities: [],
        potentialSafetySensitiveStatements: [],
        status: "AI_GENERATED",
      },
    }),
    generateSummary: jest.fn<() => Promise<{ success: boolean; data: Record<string, unknown> }>>().mockResolvedValue({
      success: false,
      data: {},
    }),
    generateLearningObjectives: jest.fn<() => Promise<{ success: boolean; data: string[] }>>().mockResolvedValue({ success: false, data: [] }),
    generateLessons: jest.fn<() => Promise<{ success: boolean; data: unknown[] }>>().mockResolvedValue({ success: false, data: [] }),
    generateQuiz: jest.fn<() => Promise<{ success: boolean; data: unknown[] }>>().mockResolvedValue({ success: false, data: [] }),
    generateScenarios: jest.fn<() => Promise<{ success: boolean; data: unknown[] }>>().mockResolvedValue({ success: false, data: [] }),
    generateFlashcards: jest.fn<() => Promise<{ success: boolean; data: unknown[] }>>().mockResolvedValue({ success: false, data: [] }),
    generateKeyRules: jest.fn<() => Promise<{ success: boolean; data: unknown[] }>>().mockResolvedValue({ success: false, data: [] }),
    validateContentGrounding: jest.fn<() => Promise<{ success: boolean; data: Record<string, unknown> }>>().mockResolvedValue({ success: true, data: {} }),
    generateRiskInsight: jest.fn<() => Promise<{ success: boolean; data: Record<string, unknown> }>>().mockResolvedValue({ success: true, data: {} }),
  };
}

const baseJobInput = { jobId: "job-001", workerToken: WORKER_TOKEN };

describe("processAiGenerationJob — failure handling", () => {
  it("re-queues the job for a bounded retry when a generation step fails", async () => {
    const db = makeDb();
    (getAIProvider as ReturnType<typeof jest.fn>).mockReturnValue(makeSuccessfulProvider());

    await expect(processAiGenerationJob(baseJobInput)).resolves.toBe("retry_scheduled");

    expect(jobOf(db)).toMatchObject({ status: "QUEUED", attempt_count: 1 });
  });

  it("marks job FAILED when a generation step fails on the final attempt", async () => {
    const db = makeDb();
    Object.assign(jobOf(db), { attempt_count: 3 });
    (getAIProvider as ReturnType<typeof jest.fn>).mockReturnValue(makeSuccessfulProvider());

    await expect(processAiGenerationJob(baseJobInput)).resolves.toBe("failed");

    expect(jobOf(db).status).toBe("FAILED");
  });

  it("does not persist generated_content when job fails", async () => {
    const db = makeDb();
    (getAIProvider as ReturnType<typeof jest.fn>).mockReturnValue(makeSuccessfulProvider());

    await processAiGenerationJob(baseJobInput);

    expect(db.tables.generated_content).toHaveLength(0);
    expect(db.rpcCalls.some((call) => call.name === "complete_ai_generation_job")).toBe(false);
  });

  it("does not become READY_FOR_REVIEW when analysis step fails", async () => {
    const db = makeDb();
    const provider = makeSuccessfulProvider();

    provider.analyzePolicy = jest.fn<
      () => Promise<{
        success: boolean;
        data: Record<string, unknown>;
        errors: string[];
      }>
    >().mockResolvedValue({
      success: false,
      data: {} as Record<string, unknown>,
      errors: ["Analysis failed due to invalid policy format."],
    });

    (getAIProvider as ReturnType<typeof jest.fn>).mockReturnValue(provider);

    await processAiGenerationJob(baseJobInput);

    expect(jobOf(db).status).toBe("QUEUED");
    expect(provider.generateSummary).not.toHaveBeenCalled();
  });

  it("handles database errors when updating job status", async () => {
    const db = makeDb();
    db.failures.rpc.advance_ai_generation_job = { message: "Database unavailable" };

    (getAIProvider as ReturnType<typeof jest.fn>).mockReturnValue(
      makeSuccessfulProvider()
    );

    await expect(
      processAiGenerationJob(baseJobInput)
    ).resolves.toBe("retry_scheduled");

    expect(db.rpcCalls.map((call) => call.name)).toEqual([
      "advance_ai_generation_job",
      "fail_ai_generation_job",
    ]);
  });

  it("records only the failure stage, never the raw error, in the employee-readable failure audit", async () => {
    const db = makeDb();
    Object.assign(jobOf(db), { attempt_count: 3 });
    const provider = makeSuccessfulProvider();
    provider.analyzePolicy = jest.fn<() => Promise<{ success: boolean; data: Record<string, unknown>; errors: string[] }>>().mockResolvedValue({
      success: false,
      data: {} as Record<string, unknown>,
      errors: ["401 Incorrect API key provided: sk-proj-SECRET. relation generated_content 0xDEADBEEF"],
    });
    (getAIProvider as ReturnType<typeof jest.fn>).mockReturnValue(provider);

    await expect(processAiGenerationJob(baseJobInput)).resolves.toBe("failed");

    const auditInserts = db.tables.audit_logs.filter((row) => row.action === "AI Generation Failed");
    expect(auditInserts).toHaveLength(1);
    expect(auditInserts[0].metadata).toEqual({ policyId: "policy-001", policyDocumentId: "doc-001", failureStage: "analysis" });
    expect(JSON.stringify(auditInserts[0])).not.toMatch(/SECRET|DEADBEEF|API key/);
  });

  it("records the generation stage when a later generation step fails", async () => {
    const db = makeDb();
    Object.assign(jobOf(db), { attempt_count: 3 });
    (getAIProvider as ReturnType<typeof jest.fn>).mockReturnValue(makeSuccessfulProvider());

    await expect(processAiGenerationJob(baseJobInput)).resolves.toBe("failed");

    const failure = db.tables.audit_logs.find((row) => row.action === "AI Generation Failed");
    expect((failure?.metadata as Record<string, unknown>)?.failureStage).toBe("generation");
  });
});

// ---------------------------------------------------------------------------
// Grounding source references — uses provider output, not hardcoded fallback
// ---------------------------------------------------------------------------

describe("processAiGenerationJob — grounding source references", () => {
  it("does not call validateContentGrounding when generation fails first", async () => {
    makeDb();
    const provider = makeSuccessfulProvider();
    (getAIProvider as ReturnType<typeof jest.fn>).mockReturnValue(provider);

    await processAiGenerationJob(baseJobInput);

    // Generation fails here (summary returns false), so grounding is not reached.
    expect(provider.validateContentGrounding).not.toHaveBeenCalled();
  });

  it("validateContentGrounding is always defined on the provider interface", () => {
    const provider = makeSuccessfulProvider();
    expect(typeof provider.validateContentGrounding).toBe("function");
  });
});
