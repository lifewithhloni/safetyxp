import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";

/**
 * Phase 8 Task 2: learning objectives, hazards, lesson and scenario details, server ids and the
 * pre-review validation, end to end through the real worker. The real OpenAIProvider runs with only its
 * HTTP client replaced by fixtures; no network, database or API key is used.
 */

type CreateArgs = { text: { format: { name: string } } };
const mockCreate = jest.fn<(args: CreateArgs) => Promise<unknown>>();
const mockDb: { current: AiJobDbFake | null } = { current: null };
const mockReportServerError = jest.fn();

jest.mock("openai", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({ responses: { create: (args: CreateArgs) => mockCreate(args) } })),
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
import type { AIProvider } from "@/services/ai/ai-provider";
import { aiGeneratedPayloadSchema, generatedLessonSchema, generatedScenarioSchema, scenarioConsequenceSchema } from "@/services/ai/ai-schemas";
import { findCampaignCopyIssues } from "@/services/ai/generated-package-rules";
import { MockAIProvider } from "@/services/ai/mock-ai-provider";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { processQueuedAiGenerationJobs } from "./ai-job.service";
import {
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  responsesApiResult,
  VALID_OUTPUT_BY_FORMAT,
  validFlashcardListOutput,
  validLessonListOutput,
  validPolicyAnalysisOutput,
  validQuizListOutput,
  validScenarioListOutput,
  validSummaryOutput,
} from "@/test/fixtures/openai-provider-responses";

let db: AiJobDbFake;
type Row = Record<string, unknown>;

function serve(overrides: Record<string, unknown> = {}) {
  mockCreate.mockImplementation(async (args) => {
    const name = args.text.format.name;
    return responsesApiResult(name in overrides ? overrides[name] : VALID_OUTPUT_BY_FORMAT[name]);
  });
}

function seed() {
  db.tables.policies.push({ id: "policy-1", company_id: "company-a", title: POLICY_TITLE });
  db.tables.policy_documents.push({ id: POLICY_DOCUMENT_ID, policy_id: "policy-1", company_id: "company-a", ...readyV2Source(POLICY_SOURCE_TEXT) });
  db.tables.ai_generation_jobs.push({
    ...sourcePinFor(POLICY_SOURCE_TEXT), id: "job-1", company_id: "company-a", policy_id: "policy-1", policy_document_id: POLICY_DOCUMENT_ID,
    campaign_id: null, created_by: "admin-1", status: "QUEUED", attempt_count: 0, claimed_at: null, lease_expires_at: null, next_attempt_at: null,
    generation_requested_at: db.iso(db.now() - 60_000), worker_token: null, created_at: db.iso(db.now() - 60_000),
  });
}

async function run(provider: AIProvider = new OpenAIProvider("sk-test-not-real", "gpt-test")) {
  (getAIProvider as unknown as jest.Mock).mockReturnValue(provider);
  seed();
  await processQueuedAiGenerationJobs({ now: db.now });
  return db.tables.ai_generation_jobs[0].status;
}
const dataOf = (type: string) => (db.tables.generated_content.find((row) => row.content_type === type)!.content as { data: unknown }).data;
const reported = () => mockReportServerError.mock.calls.map(([error]) => (error instanceof Error ? error.message : String(error)));
const employeeContent = () => ({ lessons: dataOf("lessons"), quizQuestions: dataOf("quiz_questions"), scenarios: dataOf("scenarios"), flashcards: dataOf("flashcards") });

beforeEach(() => {
  jest.clearAllMocks();
  db = createAiJobDbFake();
  mockDb.current = db;
  serve();
});

describe("learning objectives and hazards", () => {
  it("stores the generated objectives and hazards, with hazards kept apart from warnings", async () => {
    expect(await run()).toBe("READY_FOR_REVIEW");
    expect(dataOf("learning_objectives")).toEqual(validPolicyAnalysisOutput.learningObjectives);
    const analysis = dataOf("analysis") as Row;
    expect(analysis.learningObjectives).toEqual(validPolicyAnalysisOutput.learningObjectives);
    expect(analysis.riskAreas).toEqual(validPolicyAnalysisOutput.riskAreas);
    // No warning is lost: the analysis' own and the summary's.
    expect(analysis.importantWarnings).toEqual([...validPolicyAnalysisOutput.importantWarnings, ...validSummaryOutput.importantWarnings]);
    expect(JSON.stringify(db.tables.generated_content)).not.toContain("according to policy guidance");
    // Objectives cost no extra request: eight calls, as before.
    expect(mockCreate).toHaveBeenCalledTimes(8);
  });

  it("fails instead of substituting a generic objective when none is usable", async () => {
    serve({ policy_analysis: { ...validPolicyAnalysisOutput, learningObjectives: ["  "] } });
    expect(await run()).toBe("FAILED");
    expect(db.tables.generated_content).toEqual([]);
  });
});

describe("lesson and scenario details", () => {
  it("keeps them as structured fields and in the text campaigns copy, with source references intact", async () => {
    expect(await run()).toBe("READY_FOR_REVIEW");
    (dataOf("lessons") as Row[]).forEach((lesson, index) => {
      const fixture = validLessonListOutput.lessons[index];
      expect(lesson).toMatchObject({ workplaceExamples: fixture.workplaceExamples, keyTakeaways: fixture.keyTakeaways, learningObjectives: fixture.learningObjectives });
      for (const text of [...fixture.learningObjectives, fixture.content, ...fixture.workplaceExamples, ...fixture.keyTakeaways]) expect(lesson.content).toContain(text);
      expect((lesson.sourceReferences as Row[])[0]).toMatchObject({ sourceDocumentId: POLICY_DOCUMENT_ID, sourceExcerpt: fixture.sourceReferences[0].sourceExcerpt });
    });
    (dataOf("scenarios") as Row[]).forEach((scenario, index) => {
      const fixture = validScenarioListOutput.scenarios[index];
      expect(scenario).toMatchObject({ situation: fixture.situation, options: fixture.options, correctResponse: fixture.correctResponse, consequences: fixture.consequences });
      for (const { option, consequence } of fixture.consequences) expect(scenario.explanation).toContain(`- ${option}: ${consequence}`);
      expect((scenario.sourceReference as Row).sourceExcerpt).toBe(fixture.sourceReference.sourceExcerpt);
    });
  });

  it("requires the new fields from the model", () => {
    const [lesson] = validLessonListOutput.lessons;
    const [scenario] = validScenarioListOutput.scenarios;
    expect(generatedLessonSchema.safeParse(lesson).success).toBe(true);
    expect(generatedLessonSchema.safeParse({ ...lesson, workplaceExamples: undefined }).success).toBe(false);
    expect(generatedLessonSchema.safeParse({ ...lesson, keyTakeaways: [] }).success).toBe(false);
    expect(generatedScenarioSchema.safeParse(scenario).success).toBe(true);
    expect(generatedScenarioSchema.safeParse({ ...scenario, consequences: undefined }).success).toBe(false);
  });
});

describe("server-generated ids", () => {
  it("replaces duplicate, overlong and blank model ids, so the package can be copied into a campaign", async () => {
    const reId = <T extends object>(items: readonly T[], id: string) => items.map((item) => ({ ...item, id }));
    serve({
      lesson_list: { lessons: reId(validLessonListOutput.lessons, "same") },
      quiz_question_list: { quizQuestions: reId(validQuizListOutput.quizQuestions, "x".repeat(500)) },
      scenario_list: { scenarios: reId(validScenarioListOutput.scenarios, " ") },
      flashcard_list: { flashcards: reId(validFlashcardListOutput.flashcards, "same") },
    });
    expect(await run()).toBe("READY_FOR_REVIEW");
    const ids = (type: string) => (dataOf(type) as Row[]).map((item) => item.id);
    expect(ids("lessons")).toEqual(["lesson-1", "lesson-2", "lesson-3", "lesson-4"]);
    expect(ids("quiz_questions")[7]).toBe("quiz-8");
    expect(ids("scenarios")).toEqual(["scenario-1", "scenario-2", "scenario-3"]);
    expect(ids("flashcards")[9]).toBe("flashcard-10");
    expect(findCampaignCopyIssues(employeeContent())).toEqual([]);
  });
});

describe("unusable packages never reach review", () => {
  const first = <T extends object>(items: readonly T[], patch: object) => items.map((item, index) => (index === 0 ? { ...item, ...patch } : item));
  it.each([
    ["whitespace-only lesson text", { lesson_list: { lessons: first(validLessonListOutput.lessons, { content: " \n " }) } }, "Lesson 1 has no usable content."],
    ["repeated quiz options", { quiz_question_list: { quizQuestions: first(validQuizListOutput.quizQuestions, { options: ["Report it", "report it "], correctAnswer: "Report it" }) } }, "Quiz question 1 repeats an answer option."],
    ["a missing consequence", { scenario_list: { scenarios: first(validScenarioListOutput.scenarios, { consequences: validScenarioListOutput.scenarios[0].consequences.slice(1) }) } }, "Scenario 1 must give exactly one consequence for each option."],
    ["a blank flashcard category", { flashcard_list: { flashcards: first(validFlashcardListOutput.flashcards, { category: "  " }) } }, "Flashcard 1 has no usable category."],
  ])("fails the job, without retry or saved content, for %s", async (_label, overrides, message) => {
    serve(overrides);
    expect(await run()).toBe("FAILED");
    expect(db.tables.generated_content).toEqual([]);
    expect(reported()).toEqual([`Generated package failed validation: ${message}`]);
  });
});

describe("mock provider contract", () => {
  const text = POLICY_SOURCE_TEXT;
  const metadata = { id: "doc-1", name: "Policy", type: "pdf" as const, size: 1, uploadedAt: "", pages: 1, source: "test", status: "AI_GENERATED" as const };

  it("returns the same new fields as OpenAI and takes objectives from the analysis", async () => {
    const provider = new MockAIProvider();
    const analysis = (await provider.analyzePolicy(metadata, text)).data;
    expect(analysis.hazards!.length).toBeGreaterThan(0);
    expect(analysis.hazards!.some((hazard) => analysis.potentialSafetySensitiveStatements.includes(hazard))).toBe(false);
    for (const candidate of [provider, new OpenAIProvider("sk-test-not-real", "gpt-test")]) {
      expect(await candidate.generateLearningObjectives(metadata, analysis, text)).toEqual({ success: true, data: analysis.learningObjectives });
      expect(await candidate.generateLearningObjectives(metadata, { ...analysis, learningObjectives: [] }, text)).toMatchObject({ success: false, failureKind: "content" });
    }
    for (const lesson of (await provider.generateLessons(metadata, analysis, text)).data) {
      expect(generatedLessonSchema.pick({ workplaceExamples: true, keyTakeaways: true }).safeParse(lesson).success).toBe(true);
    }
    for (const scenario of (await provider.generateScenarios(metadata, analysis, text)).data) {
      expect(scenarioConsequenceSchema.array().safeParse(scenario.consequences).success).toBe(true);
      expect(scenario.consequences!.map((entry) => entry.option)).toEqual(scenario.options);
    }
  });

  it("produces a package that passes every rule through the worker", async () => {
    expect(await run(new MockAIProvider())).toBe("READY_FOR_REVIEW");
    expect(findCampaignCopyIssues(employeeContent())).toEqual([]);
    expect(aiGeneratedPayloadSchema.shape.lessons.safeParse(dataOf("lessons")).success).toBe(true);
  });
});
