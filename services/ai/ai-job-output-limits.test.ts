import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";

/**
 * Phase 8 Stage 2C, worker and validation level: the approved item-count ranges in the trusted
 * prompts and in deterministic package validation, and what the worker does with out-of-range or
 * incomplete output (never persisted, never retried, reason code kept in the failure audit).
 * The real OpenAIProvider and worker run; only `responses.create` and the database are faked.
 */

type CreateArgs = { text: { format: { name: string } } };
const mockCreate = jest.fn<(args: CreateArgs, options?: unknown) => Promise<unknown>>();
const mockDb: { current: AiJobDbFake | null } = { current: null };
const mockReportServerError = jest.fn();

jest.mock("openai", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    responses: { create: (args: CreateArgs, options?: unknown) => mockCreate(args, options) },
  })),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => mockDb.current!.client.from(table),
    rpc: (name: string, args: Record<string, unknown>) => mockDb.current!.client.rpc(name, args),
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: (...args: unknown[]) => mockReportServerError(...args) }));
jest.mock("@/services/ai/ai-provider-factory", () => {
  const actual = jest.requireActual<typeof import("@/services/ai/ai-provider-factory")>("@/services/ai/ai-provider-factory");
  return { AIProviderConfigurationError: actual.AIProviderConfigurationError, assertAIProviderConfiguration: jest.fn(), getAIProvider: jest.fn() };
});

import { getAIProvider } from "@/services/ai/ai-provider-factory";
import { AI_JOB_MAX_ATTEMPTS, processQueuedAiGenerationJobs } from "./ai-job.service";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { MockAIProvider } from "@/services/ai/mock-ai-provider";
import { GENERATED_ITEM_COUNT_RANGES, validateGeneratedContent, type BoundedContentType } from "@/services/ai/content-validation.service";
import { buildPolicyAnalysisPrompt } from "@/services/ai/prompts/policy-analysis.prompt";
import { buildSummaryPrompt } from "@/services/ai/prompts/summary.prompt";
import { buildLessonPrompt } from "@/services/ai/prompts/lesson.prompt";
import { buildQuizPrompt } from "@/services/ai/prompts/quiz.prompt";
import { buildScenarioPrompt } from "@/services/ai/prompts/scenario.prompt";
import { buildFlashcardPrompt } from "@/services/ai/prompts/flashcard.prompt";
import { buildKeyRulePrompt } from "@/services/ai/prompts/key-rule.prompt";
import { buildGroundingPrompt } from "@/services/ai/prompts/grounding.prompt";
import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import type { GeneratedContentPackage } from "@/types/ai-content";
import {
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  VALID_OUTPUT_BY_FORMAT,
  responsesApiResult,
  validKeyRuleListOutput,
} from "@/test/fixtures/openai-provider-responses";

const RANGES: Array<[BoundedContentType, string, number, number]> = [
  ["lessons", "lessons", 4, 6],
  ["quizQuestions", "quiz questions", 8, 10],
  ["scenarios", "scenarios", 3, 5],
  ["flashcards", "flashcards", 10, 15],
  ["keyRules", "key rules", 8, 15],
];

it("implements exactly the approved ranges", () => {
  expect(GENERATED_ITEM_COUNT_RANGES).toEqual(Object.fromEntries(RANGES.map(([type, , min, max]) => [type, { min, max }])));
});

// ---------------------------------------------------------------------------------------------
// C. Trusted prompt instructions
// ---------------------------------------------------------------------------------------------

describe("count ranges in the trusted prompt instructions", () => {
  const prompts: Record<BoundedContentType, () => { instructions: string; input: Array<{ content: string }> }> = {
    lessons: () => buildLessonPrompt(POLICY_TITLE, POLICY_SOURCE_TEXT, POLICY_DOCUMENT_ID),
    quizQuestions: () => buildQuizPrompt(POLICY_TITLE, POLICY_SOURCE_TEXT, POLICY_DOCUMENT_ID),
    scenarios: () => buildScenarioPrompt(POLICY_TITLE, POLICY_SOURCE_TEXT, POLICY_DOCUMENT_ID),
    flashcards: () => buildFlashcardPrompt(POLICY_TITLE, POLICY_SOURCE_TEXT, POLICY_DOCUMENT_ID),
    keyRules: () => buildKeyRulePrompt(POLICY_TITLE, POLICY_SOURCE_TEXT, POLICY_DOCUMENT_ID),
  };

  it.each(RANGES)("%s: states the inclusive range and forbids padding", (type, label, min, max) => {
    const { instructions, input } = prompts[type]();
    expect(instructions).toContain(`- Return between ${min} and ${max} ${label} (inclusive). Never return fewer than ${min} or more than ${max}, and never invent, pad or repeat items to reach the minimum: every item must still meet the source reference rules.`);
    // Stage 2B intact: version, security rules first, no untrusted text in the instructions.
    expect(instructions.startsWith(`PROMPT_VERSION=${PROMPT_VERSION}\nSecurity rules for untrusted input`)).toBe(true);
    expect(PROMPT_VERSION).toBe("1.11");
    expect(instructions).not.toContain(POLICY_TITLE);
    expect(input.some((message) => message.content.includes(POLICY_SOURCE_TEXT))).toBe(true);
  });

  it("adds no count constraint to analysis, summary or grounding", () => {
    for (const prompt of [buildPolicyAnalysisPrompt(POLICY_TITLE, POLICY_SOURCE_TEXT), buildSummaryPrompt(POLICY_TITLE, POLICY_SOURCE_TEXT), buildGroundingPrompt(POLICY_TITLE, POLICY_SOURCE_TEXT, "{}", POLICY_DOCUMENT_ID)]) {
      expect(prompt.instructions).not.toMatch(/Return between \d+ and \d+/);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// B. Deterministic package validation
// ---------------------------------------------------------------------------------------------

const ref = { sourceDocumentId: "doc-001", sourceSection: "Section 1", sourceExcerpt: "Emergency exits must remain clear and unobstructed at all times." };
const make: Record<BoundedContentType, (n: number) => unknown> = {
  lessons: (n) => ({ id: `l${n}`, title: `Lesson ${n}`, description: "Lesson.", estimatedMinutes: 8, objectives: ["Obj"], order: n, status: "UNDER_REVIEW", ...ref }),
  quizQuestions: (n) => ({ id: `q${n}`, question: `Question ${n}?`, options: ["A", "B"], correctAnswer: "A", explanation: "A.", difficulty: "Easy", xpReward: 50, status: "UNDER_REVIEW", ...ref }),
  scenarios: (n) => ({ id: `s${n}`, title: `Scenario ${n}`, situation: "Alarm.", options: ["A", "B"], correctResponse: "A", explanation: "A.", learningObjective: "Obj.", xpReward: 100, status: "UNDER_REVIEW", ...ref }),
  flashcards: (n) => ({ id: `f${n}`, front: `Front ${n}?`, back: `Back ${n}.`, category: "Safety", difficulty: "Easy", status: "UNDER_REVIEW", ...ref }),
  keyRules: (n) => ({ id: `r${n}`, rule: `Rule ${n}.`, category: "Safety", status: "UNDER_REVIEW", ...ref }),
};
const items = (type: BoundedContentType, count: number) => Array.from({ length: count }, (_, i) => make[type](i + 1));

function packageWith(overrides: Partial<Record<BoundedContentType, unknown>> = {}): GeneratedContentPackage {
  const counts = Object.fromEntries(RANGES.map(([type, , min]) => [type, items(type, min)]));
  return {
    policyDocumentId: "doc-001",
    summary: { id: "s", sourceDocumentId: "doc-001", title: "T", summary: "Summary.", keyPoints: ["A"], warnings: [], status: "UNDER_REVIEW" },
    objectives: [{ id: "o1", text: "Obj", sourceDocumentId: "doc-001", status: "UNDER_REVIEW" }],
    ...counts,
    ...overrides,
    warnings: [],
    status: "UNDER_REVIEW",
    createdAt: "2026-11-13T00:00:00.000Z",
    updatedAt: "2026-11-13T00:00:00.000Z",
  } as GeneratedContentPackage;
}

describe.each(RANGES)("validateGeneratedContent: %s range", (type, label, min, max) => {
  it("accepts exactly the minimum and exactly the maximum", () => {
    expect(validateGeneratedContent(packageWith({ [type]: items(type, min) }))).toEqual({ valid: true, errors: [] });
    expect(validateGeneratedContent(packageWith({ [type]: items(type, max) }))).toEqual({ valid: true, errors: [] });
  });

  it.each([
    ["one below the minimum", () => items(type, min - 1), `Between ${min} and ${max} ${label} are required (received ${min - 1}).`],
    ["one above the maximum", () => items(type, max + 1), `Between ${min} and ${max} ${label} are required (received ${max + 1}).`],
    ["an empty collection", () => [], `Between ${min} and ${max} ${label} are required (received 0).`],
    ["a missing collection", () => undefined, `Generated ${label} are missing.`],
  ])("rejects %s with a fixed message", (_case, value, message) => {
    const result = validateGeneratedContent(packageWith({ [type]: value() }));
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(message);
  });

  it("rejects malformed items within the range", () => {
    const malformed = items(type, min).map((item) => ({ ...(item as object), sourceExcerpt: "" }));
    expect(validateGeneratedContent(packageWith({ [type]: malformed })).valid).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Worker: out-of-range or incomplete output is never persisted or retried
// ---------------------------------------------------------------------------------------------

let db: AiJobDbFake;
const FIXTURE_INPUT_TOKENS_PER_CALL = 1200; // input tokens per call in responsesApiResult

function serve(overrides: Record<string, unknown> = {}) {
  mockCreate.mockImplementation(async (args) => {
    const name = args.text.format.name;
    if (name in overrides) return overrides[name];
    return responsesApiResult(VALID_OUTPUT_BY_FORMAT[name]);
  });
}

function seed() {
  db.tables.policies.push({ id: "policy-1", company_id: "company-a", title: POLICY_TITLE });
  db.tables.policy_documents.push({ id: POLICY_DOCUMENT_ID, policy_id: "policy-1", company_id: "company-a", ...readyV2Source(POLICY_SOURCE_TEXT) });
  db.tables.ai_generation_jobs.push({
    // Stage 2E.3: created for this document's current source.
    ...sourcePinFor(POLICY_SOURCE_TEXT),
    id: "job-1", company_id: "company-a", policy_id: "policy-1", policy_document_id: POLICY_DOCUMENT_ID, campaign_id: null, created_by: "admin-1",
    status: "QUEUED", attempt_count: 0, claimed_at: null, lease_expires_at: null, next_attempt_at: null,
    generation_requested_at: db.iso(db.now() - 60_000), worker_token: null, created_at: db.iso(db.now() - 60_000),
  });
}

async function runUntilSettled() {
  for (let pass = 0; pass < AI_JOB_MAX_ATTEMPTS + 2; pass += 1) {
    await processQueuedAiGenerationJobs({ now: db.now });
    db.advanceClock(60 * 60_000);
  }
}

const jobRow = () => db.tables.ai_generation_jobs.find((row) => row.id === "job-1")!;
const failCalls = () => db.rpcCalls.filter((call) => call.name === "fail_ai_generation_job");
const failedAudit = () => db.tables.audit_logs.find((row) => row.action === "AI Generation Failed") as { metadata: Record<string, unknown> } | undefined;

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockReset();
  db = createAiJobDbFake();
  mockDb.current = db;
  (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider("sk-test-not-a-real-key", "gpt-test"));
});

describe("worker handling of output limits and counts", () => {
  it("completes with in-range fixtures: eight calls, nine rows, counts unchanged", async () => {
    serve();
    seed();
    await runUntilSettled();
    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    expect(mockCreate).toHaveBeenCalledTimes(8);
    const keyRules = db.tables.generated_content.find((row) => row.content_type === "key_rules") as { content: { data: unknown[] } };
    expect(keyRules.content.data).toHaveLength(validKeyRuleListOutput.keyRules.length);
    expect(db.tables.generated_content).toHaveLength(9);
  });

  it.each([
    ["max_output_tokens", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }],
    ["content_filter", { status: "incomplete", incomplete_details: { reason: "content_filter" } }],
    ["unknown_incomplete_reason", { status: "incomplete", incomplete_details: null }],
  ])("an incomplete lessons response (%s) fails the job once, persists nothing and records the reason", async (code, extra) => {
    serve({ lesson_list: { ...responsesApiResult(null, '{"lessons": ['), ...extra } });
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(mockCreate).toHaveBeenCalledTimes(3); // analysis, summary, lessons: nothing after the failure
    expect(db.tables.generated_content).toEqual([]);
    expect(failedAudit()?.metadata).toMatchObject({ failureStage: "generation", failureCode: code });
    expect(mockReportServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ error_code: code }));
    // The three billed responses are still recorded (provider-reported usage).
    const usage = db.tables.ai_usage_records as Array<{ operation: string; input_tokens: number }>;
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ operation: "generate_content_failed:provider_reported", input_tokens: 3 * FIXTURE_INPUT_TOKENS_PER_CALL });
    // No model output or policy text in any diagnostic.
    expect(JSON.stringify([failedAudit(), mockReportServerError.mock.calls.map(([, context]) => context)])).not.toMatch(/lessons": \[|shift supervisor/);
  });

  it("an over-maximum key-rule list fails at its own step and is never persisted", async () => {
    const tooMany = Array.from({ length: GENERATED_ITEM_COUNT_RANGES.keyRules.max + 1 }, (_, i) => ({ ...validKeyRuleListOutput.keyRules[i % 8], id: `rule-x${i}` }));
    serve({ key_rule_list: responsesApiResult({ keyRules: tooMany }) });
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(mockCreate).toHaveBeenCalledTimes(7); // grounding is never reached
    expect(db.tables.generated_content).toEqual([]);
    expect(failedAudit()?.metadata).toMatchObject({ failureCode: "schema_validation_failed" });
  });

  it("package validation still rejects out-of-range content from a provider that skips receipt checks", async () => {
    const provider = new MockAIProvider();
    const original = provider.generateLessons.bind(provider);
    provider.generateLessons = async (...args) => {
      const result = await original(...args);
      return { ...result, data: [...result.data, ...result.data, ...result.data].slice(0, GENERATED_ITEM_COUNT_RANGES.lessons.max + 1).map((lesson, i) => ({ ...lesson, title: `Lesson ${i + 1}` })) };
    };
    (getAIProvider as jest.Mock).mockImplementation(() => provider);
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(db.tables.generated_content).toEqual([]);
    expect(mockReportServerError.mock.calls.map(([error]) => (error as Error).message)[0]).toContain("Between 4 and 6 lessons are required (received 7).");
  });
});
