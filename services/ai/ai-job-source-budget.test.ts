import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";

/**
 * H1 Gate 1: the worker refuses a document whose complete extracted text exceeds the generation
 * budget before any provider exists, never shortens text, and verifies item and grounding evidence
 * against the complete source. Runs the real worker (claim, process, fail/complete RPCs) against an
 * in-memory database fake and the real MockAIProvider. No network, no OpenAI.
 */

const mockDb: { current: AiJobDbFake | null } = { current: null };
const mockGetAIProvider = jest.fn();

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => mockDb.current!.client.from(table),
    rpc: (name: string, args: Record<string, unknown>) => mockDb.current!.client.rpc(name, args),
    storage: { from: jest.fn() },
  },
}));

jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

jest.mock("@/services/ai/ai-provider-factory", () => ({
  assertAIProviderConfiguration: jest.fn(),
  getAIProvider: () => mockGetAIProvider(),
}));

import { MockAIProvider } from "@/services/ai/mock-ai-provider";
import {
  processAiGenerationJob,
  processQueuedAiGenerationJobs,
  SOURCE_TEXT_CHAR_BUDGET,
  SOURCE_TEXT_TOO_LARGE_CODE,
  SOURCE_TEXT_TOO_LARGE_MESSAGE,
} from "./ai-job.service";
import { LEGACY_OMISSION_MARKER } from "./content-validation.service";
import { reportServerError } from "@/lib/security/sentry-server";

const SENTENCES = [
  "Every employee must report a fire hazard to the shift supervisor before the task ends.",
  "Emergency exits and escape routes must be kept clear of stock and waste at all times.",
  "When the fire alarm sounds, stop work immediately and leave by the nearest safe exit.",
  "Hot work may only start once the site safety officer has signed a hot work permit.",
  "A trained fire watch must remain in the work area for sixty minutes after hot work.",
  "Visitors must be escorted by a trained member of staff whenever they are on site.",
  "Chemical containers must be labelled with the product name, hazard and date opened.",
  "First aid kits must be checked every month and restocked by the nominated first aider.",
  "Spills must be contained straight away using the nearest spill kit and then reported.",
  "Ladders must be inspected before each use and must be secured at the top when used.",
];

/** A policy text of exactly `length` characters built from real sentences (padded with filler). */
function policyText(length: number) {
  let text = "";
  for (let i = 0; text.length < length; i++) text += `${SENTENCES[i % SENTENCES.length]}\n\n`;
  return text.slice(0, length);
}

const WORKER_TOKEN = "11111111-1111-4111-8111-111111111111";

function seed(extractedText: string, job: Record<string, unknown> = {}) {
  const db = createAiJobDbFake();
  mockDb.current = db;
  db.tables.policies.push({ id: "policy-001", company_id: "co-001", title: "Site Safety Policy" });
  db.tables.policy_documents.push({
    id: "doc-001", policy_id: "policy-001", company_id: "co-001", ...readyV2Source(extractedText),
  });
  db.tables.ai_generation_jobs.push({
    // Stage 2E.3: created for this document's current source.
    ...sourcePinFor(extractedText),
    id: "job-001", company_id: "co-001", policy_id: "policy-001", policy_document_id: "doc-001", campaign_id: null,
    created_by: "user-001", status: "QUEUED", attempt_count: 0, worker_token: null, lease_expires_at: null,
    generation_requested_at: db.iso(db.now() - 1000), next_attempt_at: null, ...job,
  });
  return db;
}

/** The real MockAIProvider with every method spied on, so calls and their text can be checked. */
function spiedProvider(overrides: Partial<Record<keyof MockAIProvider, unknown>> = {}) {
  const provider = new MockAIProvider();
  Object.assign(provider, overrides);
  const methods = [
    "analyzePolicy", "generateSummary", "generateLearningObjectives", "generateLessons", "generateQuiz",
    "generateScenarios", "generateFlashcards", "generateKeyRules", "validateContentGrounding",
  ] as const;
  for (const name of methods) jest.spyOn(provider, name);
  mockGetAIProvider.mockReturnValue(provider);
  return provider;
}

const PIPELINE_METHODS = [
  "analyzePolicy", "generateSummary", "generateLearningObjectives", "generateLessons", "generateQuiz",
  "generateScenarios", "generateFlashcards", "generateKeyRules", "validateContentGrounding",
] as const;

const totalProviderCalls = (provider: MockAIProvider) =>
  PIPELINE_METHODS.reduce((sum, name) => sum + (provider[name] as unknown as jest.Mock).mock.calls.length, 0);

const reportedMessages = () =>
  (reportServerError as unknown as jest.Mock).mock.calls.map(([error]) => (error instanceof Error ? error.message : String(error)));

const audit = (db: AiJobDbFake, action: string) => db.tables.audit_logs.filter((row) => row.action === action);

beforeEach(() => {
  mockGetAIProvider.mockReset();
  (reportServerError as unknown as jest.Mock).mockClear();
});

describe("worker source budget (H1 Gate 1)", () => {
  it.each([80_001, 150_000, 1_000_000])(
    "refuses a requested job whose source has %i characters before any provider is created",
    async (length) => {
      const text = policyText(length);
      const db = seed(text);
      const summary = await processQueuedAiGenerationJobs({ now: db.now });

      const job = db.tables.ai_generation_jobs[0];
      expect(summary).toMatchObject({ claimed: 1, failed: 1, retry_scheduled: 0, completed: 0 });
      // Not retried: FAILED on the first claim, with the administrator-facing explanation.
      expect(job).toMatchObject({ status: "FAILED", attempt_count: 1, lease_expires_at: null, next_attempt_at: null });
      expect(job.last_message).toBe(SOURCE_TEXT_TOO_LARGE_MESSAGE);
      // No provider was created or called, nothing was generated and no usage was recorded.
      expect(mockGetAIProvider).not.toHaveBeenCalled();
      expect(db.tables.generated_content).toEqual([]);
      expect(db.tables.ai_usage_records).toEqual([]);
      // The document itself is untouched.
      expect(db.tables.policy_documents[0]).toMatchObject({ processing_status: "ready" });
      expect(db.tables.policy_documents[0].extracted_text).toBe(text);
      // The audit records why, with character counts only.
      const failed = audit(db, "AI Generation Failed");
      expect(failed).toHaveLength(1);
      expect(failed[0].metadata).toMatchObject({
        reason: SOURCE_TEXT_TOO_LARGE_CODE,
        failureStage: "setup",
        source: { totalCharacters: length, suppliedCharacters: 0, budgetCharacters: SOURCE_TEXT_CHAR_BUDGET, completeSourceSupplied: false },
      });
      expect(JSON.stringify(db.tables.audit_logs)).not.toContain(SENTENCES[0]);
    },
  );

  it("does not schedule a retry for an oversized job that already had earlier attempts", async () => {
    const db = seed(policyText(150_000), { attempt_count: 1, next_attempt_at: null });
    await processQueuedAiGenerationJobs({ now: db.now });

    expect(db.tables.ai_generation_jobs[0]).toMatchObject({ status: "FAILED", attempt_count: 2 });
    expect(mockGetAIProvider).not.toHaveBeenCalled();
  });

  it.each([79_999, 80_000])(
    "completes a %i-character job with the complete, unshortened text in every source-reading step",
    async (length) => {
      const text = policyText(length);
      const db = seed(text);
      const provider = spiedProvider();

      const summary = await processQueuedAiGenerationJobs({ now: db.now });

      expect(summary).toMatchObject({ claimed: 1, completed: 1 });
      expect(db.tables.ai_generation_jobs[0].status).toBe("READY_FOR_REVIEW");
      // The existing nine-row package, written once.
      expect(db.tables.generated_content).toHaveLength(9);
      expect(new Set(db.tables.generated_content.map((row) => row.content_type)).size).toBe(9);
      // The same eight-step sequence, each step once; every text argument is the complete source.
      for (const name of ["analyzePolicy", "generateSummary", "generateLessons", "generateQuiz", "generateScenarios", "generateFlashcards", "generateKeyRules"] as const) {
        const spy = provider[name] as unknown as jest.Mock;
        expect(spy).toHaveBeenCalledTimes(1);
        const textArg = spy.mock.calls[0].find((arg) => typeof arg === "string") as string;
        expect(textArg).toBe(text);
      }
      expect(provider.validateContentGrounding as unknown as jest.Mock).toHaveBeenCalledTimes(1);
      expect((provider.validateContentGrounding as unknown as jest.Mock).mock.calls[0][1]).toBe(text);
      expect(provider.generateLearningObjectives as unknown as jest.Mock).toHaveBeenCalledTimes(1);
      expect(totalProviderCalls(provider)).toBe(9);
      // Usage accounting is unchanged (mock reports none, so the labelled estimate from the full text).
      expect(db.tables.ai_usage_records).toHaveLength(1);
      expect(db.tables.ai_usage_records[0]).toMatchObject({ operation: "generate_content:estimated", input_tokens: Math.ceil(length / 4) });
      // Source usage: the complete text was supplied. No claim about semantic coverage.
      expect(audit(db, "AI Generation Completed")[0].metadata).toMatchObject({
        source: { totalCharacters: length, suppliedCharacters: length, budgetCharacters: SOURCE_TEXT_CHAR_BUDGET, completeSourceSupplied: true },
      });
    },
  );
});

describe("grounding reference verification (H1 Gate 1)", () => {
  const TEXT = policyText(4_000);
  const VALID = SENTENCES[2];

  /** What the grounding step was shown, captured at call time (the payload object is updated later). */
  let groundingSeen: Record<string, unknown> | null = null;

  function groundingReturning(sourceReferences: Array<Record<string, unknown>>) {
    return jest.fn(async (_document: unknown, _text: unknown, payload: unknown) => {
      groundingSeen = structuredClone((payload as { grounding: Record<string, unknown> }).grounding);
      return { success: true, data: { grounded: true, confidence: 0.9, issues: [], sourceReferences } };
    });
  }

  const ref = (excerpt: string, sourceDocumentId = "doc-001") => ({
    sourceDocumentId, sourceSection: "4. Evacuation", sourcePage: null, sourceExcerpt: excerpt, sourceReference: "Site Safety Policy - 4. Evacuation",
  });

  async function runWith(sourceReferences: Array<Record<string, unknown>>) {
    const db = seed(TEXT);
    const provider = spiedProvider({ validateContentGrounding: groundingReturning(sourceReferences) });
    await processQueuedAiGenerationJobs({ now: db.now });
    return { db, provider, job: db.tables.ai_generation_jobs[0] };
  }

  it("accepts a verbatim reference, keeps its excerpt exactly, and attributes it to the job's document", async () => {
    const original = `  ${VALID.toUpperCase()}  `;
    const { db, job } = await runWith([ref(original, "some-model-invented-id")]);

    expect(job.status).toBe("READY_FOR_REVIEW");
    const grounding = db.tables.generated_content.find((row) => row.content_type === "grounding") as { content: { data: { sourceReferences: Array<{ sourceExcerpt: string; sourceDocumentId: string }> } } };
    expect(grounding.content.data.sourceReferences).toEqual([expect.objectContaining({ sourceExcerpt: original, sourceDocumentId: "doc-001" })]);
  });

  it.each([
    ["an unsupported reference", "Contractors must attend a two hour induction before starting any work on site."],
    ["a trivial reference", "fire"],
    ["a seven-word reference", "stop work immediately and leave by the"],
    ["the omission marker", LEGACY_OMISSION_MARKER],
  ])("fails the job and stores nothing for %s", async (_label, excerpt) => {
    const { db, job } = await runWith([ref(VALID), ref(excerpt)]);

    expect(job.status).toBe("FAILED");
    expect(db.tables.generated_content).toEqual([]);
    expect(job.last_message).toBe("Generation failed. Please retry.");
    // Failed for the grounding citation itself (the generated items' own excerpts passed).
    expect(reportedMessages()).toEqual([expect.stringMatching(/^Grounding reference verification failed: Grounding reference 2 /)]);
  });

  it("fails the job and stores nothing for an empty reference (refused by the existing schema rule first)", async () => {
    const { db, job } = await runWith([ref(VALID), ref("")]);

    expect(job.status).toBe("FAILED");
    expect(db.tables.generated_content).toEqual([]);
    expect(reportedMessages()).toEqual([expect.stringMatching(/^Generated content failed schema validation: [\s\S]*"grounding",\s*"sourceReferences",\s*1,\s*"sourceExcerpt"/)]);
  });

  it("fails rather than falling back to an unverified reference when grounding cites nothing", async () => {
    const { db, job } = await runWith([]);

    expect(job.status).toBe("FAILED");
    expect(db.tables.generated_content).toEqual([]);
    expect(reportedMessages()).toEqual(["Content grounding returned no source references."]);
  });

  it("does not present a pre-filled grounding claim to the grounding step", async () => {
    groundingSeen = null;
    await runWith([ref(VALID)]);

    expect(groundingSeen).toMatchObject({ grounded: false, confidence: 0, sourceReferences: [] });
    expect(Object.keys(groundingSeen ?? {}).sort()).toEqual(["confidence", "grounded", "issues", "sourceReferences"]);
  });
});

describe("processAiGenerationJob direct call (H1 Gate 1)", () => {
  it("refuses an oversized source even when called directly with a valid lease", async () => {
    const db = seed(policyText(SOURCE_TEXT_CHAR_BUDGET + 1), {
      status: "ANALYZING", attempt_count: 1, worker_token: WORKER_TOKEN,
    });
    db.tables.ai_generation_jobs[0].lease_expires_at = db.iso(db.now() + 600_000);

    await expect(processAiGenerationJob({ jobId: "job-001", workerToken: WORKER_TOKEN, now: db.now })).resolves.toBe("failed");
    expect(mockGetAIProvider).not.toHaveBeenCalled();
    expect(db.tables.generated_content).toEqual([]);
  });
});
