import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";

/**
 * End-to-end worker tests for the C1 provider output contract.
 *
 * The real OpenAIProvider is used with only the HTTP client replaced by
 * fixtures, and the stored policy text (POLICY_SOURCE_TEXT) is written
 * independently of the generated output: none of the generated descriptions,
 * explanations or answers appear in it. The worker's excerpt verification is
 * therefore checking genuine source excerpts, not the model's own text.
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

jest.mock("@/lib/security/sentry-server", () => ({
  reportServerError: (...args: unknown[]) => mockReportServerError(...args),
}));

jest.mock("@/services/ai/ai-provider-factory", () => {
  const actual = jest.requireActual<typeof import("@/services/ai/ai-provider-factory")>("@/services/ai/ai-provider-factory");
  return {
    AIProviderConfigurationError: actual.AIProviderConfigurationError,
    assertAIProviderConfiguration: jest.fn(),
    getAIProvider: jest.fn(),
  };
});

import { getAIProvider } from "@/services/ai/ai-provider-factory";
import { processQueuedAiGenerationJobs } from "./ai-job.service";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { MockAIProvider } from "@/services/ai/mock-ai-provider";
import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { composeLessonContent } from "@/services/ai/generated-package-rules";
import {
  EXCERPTS,
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  VALID_OUTPUT_BY_FORMAT,
  keyRuleFabricatedExcerptOutput,
  keyRuleParaphrasedExcerptOutput,
  keyRulesMissingSourceExcerptOutput,
  quizParaphrasedExcerptOutput,
  responsesApiResult,
  validFlashcardListOutput,
  validKeyRuleListOutput,
  validLessonListOutput,
  validQuizListOutput,
  validScenarioListOutput,
  withoutKey,
} from "@/test/fixtures/openai-provider-responses";

let db: AiJobDbFake;

const normalized = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
const inSource = (text: string) => normalized(POLICY_SOURCE_TEXT).includes(normalized(text));

/** Answers each Responses API call with the fixture for the requested output format. */
function serveFixtures(overrides: Record<string, unknown> = {}) {
  mockCreate.mockImplementation(async (args) => {
    const name = args.text.format.name;
    const payload = name in overrides ? overrides[name] : VALID_OUTPUT_BY_FORMAT[name];
    if (payload === undefined) throw new Error(`No fixture for output format ${name}`);
    return responsesApiResult(payload);
  });
}

function seed(extractedText = POLICY_SOURCE_TEXT) {
  db.tables.policies.push({ id: "policy-1", company_id: "company-a", title: POLICY_TITLE });
  db.tables.policy_documents.push({ id: POLICY_DOCUMENT_ID, policy_id: "policy-1", company_id: "company-a", ...readyV2Source(extractedText) });
  db.tables.ai_generation_jobs.push({
    // Stage 2E.3: created for this document's current source.
    ...sourcePinFor(extractedText),
    id: "job-1",
    company_id: "company-a",
    policy_id: "policy-1",
    policy_document_id: POLICY_DOCUMENT_ID,
    campaign_id: null,
    created_by: "admin-1",
    status: "QUEUED",
    attempt_count: 0,
    claimed_at: null,
    lease_expires_at: null,
    next_attempt_at: null,
    generation_requested_at: db.iso(db.now() - 60_000),
    worker_token: null,
    created_at: db.iso(db.now() - 60_000),
  });
}

const jobRow = () => db.tables.ai_generation_jobs.find((row) => row.id === "job-1")!;
const contentOf = (type: string) => {
  const row = db.tables.generated_content.find((candidate) => candidate.content_type === type);
  return (row?.content as { prompt_version: string; data: unknown } | undefined);
};
const reportedMessages = () => mockReportServerError.mock.calls.map(([error]) => (error instanceof Error ? error.message : String(error)));

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockReset();
  db = createAiJobDbFake();
  mockDb.current = db;
  (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider("sk-test-not-a-real-key", "gpt-test"));
});

describe("AI job worker — provider output contract with an independent source document", () => {
  it("the source document is independent of the generated output", () => {
    const generated = [
      ...validLessonListOutput.lessons.flatMap((lesson) => [lesson.description, lesson.content]),
      ...validQuizListOutput.quizQuestions.map((question) => question.explanation),
      ...validScenarioListOutput.scenarios.map((scenario) => scenario.explanation),
      ...validFlashcardListOutput.flashcards.map((card) => card.back),
      ...validKeyRuleListOutput.keyRules.map((rule) => rule.rule),
    ];
    expect(generated.filter(inSource)).toEqual([]);
  });

  it("completes a job and stores lesson bodies and genuine excerpts in their own fields", async () => {
    serveFixtures();
    seed();

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(reportedMessages()).toEqual([]);
    expect(summary).toMatchObject({ claimed: 1, completed: 1, failed: 0, retry_scheduled: 0 });
    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    expect(db.tables.generated_content).toHaveLength(9);
    expect(contentOf("lessons")?.prompt_version).toBe(PROMPT_VERSION);

    const lessons = contentOf("lessons")!.data as Array<{ description: string; content: string; sourceReferences: Array<{ sourceExcerpt: string; sourceDocumentId: string }> }>;
    lessons.forEach((lesson, index) => {
      const fixture = validLessonListOutput.lessons[index];
      expect(lesson.description).toBe(fixture.description);
      // Phase 8 Task 2: the objectives, the generated body, then its examples and takeaways (campaigns copy only content).
      expect(lesson.content).toBe(composeLessonContent(fixture.content, fixture.workplaceExamples, fixture.keyTakeaways, fixture.learningObjectives));
      expect(lesson.content.startsWith("Learning Objective")).toBe(true);
      expect(lesson.content).toContain(`

${fixture.content}

Workplace examples:
- `);
      expect(lesson.content).not.toBe(lesson.description);
      expect(lesson.sourceReferences[0].sourceExcerpt).toBe(fixture.sourceReferences[0].sourceExcerpt);
      expect(lesson.sourceReferences[0].sourceDocumentId).toBe(POLICY_DOCUMENT_ID);
    });

    const quiz = contentOf("quiz_questions")!.data as Array<{ explanation: string; sourceReference: { sourceExcerpt: string } }>;
    expect(quiz.map((question) => question.explanation)).toEqual(validQuizListOutput.quizQuestions.map((question) => question.explanation));
    expect(quiz.slice(0, 2).map((question) => question.sourceReference.sourceExcerpt)).toEqual([EXCERPTS.hazardReporting, EXCERPTS.hotWorkPermit]);
    expect(quiz.map((question) => question.sourceReference.sourceExcerpt)).toEqual(validQuizListOutput.quizQuestions.map((question) => question.sourceReference.sourceExcerpt));

    const scenarios = contentOf("scenarios")!.data as Array<{ explanation: string; sourceReference: { sourceExcerpt: string } }>;
    expect(scenarios[0].explanation.startsWith(`${validScenarioListOutput.scenarios[0].explanation}

Possible consequences:
- `)).toBe(true);
    expect(scenarios[0].sourceReference.sourceExcerpt).toBe(EXCERPTS.exitsClear);

    const flashcards = contentOf("flashcards")!.data as Array<{ back: string; sourceReference: { sourceExcerpt: string } }>;
    expect(flashcards.map((card) => card.back)).toEqual(validFlashcardListOutput.flashcards.map((card) => card.back));
    expect(flashcards.slice(0, 2).map((card) => card.sourceReference.sourceExcerpt)).toEqual([EXCERPTS.lifts, EXCERPTS.fireWatch]);
    expect(flashcards.map((card) => card.sourceReference.sourceExcerpt)).toEqual(validFlashcardListOutput.flashcards.map((card) => card.sourceReference.sourceExcerpt));

    const keyRules = contentOf("key_rules")!.data as Array<{ rule: string; sourceReference: { sourceSection: string; sourceExcerpt: string; sourceReference: string } }>;
    expect(keyRules.map((rule) => rule.rule)).toEqual(validKeyRuleListOutput.keyRules.map((rule) => rule.rule));
    expect(keyRules.slice(0, 3).map((rule) => rule.sourceReference.sourceExcerpt)).toEqual([EXCERPTS.fireDoors, EXCERPTS.lifts, EXCERPTS.hotWorkPermit]);
    expect(keyRules.map((rule) => rule.sourceReference.sourceExcerpt)).toEqual(validKeyRuleListOutput.keyRules.map((rule) => rule.sourceReference.sourceExcerpt));
    expect(keyRules.slice(0, 3).map((rule) => rule.sourceReference.sourceSection)).toEqual(["3. Emergency Exits", "4. Evacuation Procedure", "5. Hot Work"]);
    expect(keyRules.map((rule) => rule.sourceReference.sourceSection)).toEqual(validKeyRuleListOutput.keyRules.map((rule) => rule.sourceReference.sourceSection));
    expect(keyRules[0].sourceReference.sourceReference).toBe(`${POLICY_TITLE} - 3. Emergency Exits`);
    for (const rule of keyRules) {
      expect(inSource(rule.rule)).toBe(false);
      expect(rule.sourceReference.sourceExcerpt).not.toBe(rule.rule);
    }
    // analysis.keyRules mirrors the generated rule text.
    const storedAnalysis = contentOf("analysis")!.data as { keyRules: string[] };
    expect(storedAnalysis.keyRules).toEqual(validKeyRuleListOutput.keyRules.map((rule) => rule.rule));

    // Every stored excerpt is a real passage of the stored policy text.
    const storedExcerpts = [
      ...lessons.map((lesson) => lesson.sourceReferences[0].sourceExcerpt),
      ...quiz.map((question) => question.sourceReference.sourceExcerpt),
      ...scenarios.map((scenario) => scenario.sourceReference.sourceExcerpt),
      ...flashcards.map((card) => card.sourceReference.sourceExcerpt),
      ...keyRules.map((rule) => rule.sourceReference.sourceExcerpt),
    ];
    expect(storedExcerpts.every(inSource)).toBe(true);
  });

  it("fails excerpt verification and stores nothing when a schema-valid excerpt is not in the source", async () => {
    serveFixtures({ quiz_question_list: quizParaphrasedExcerptOutput });
    seed();

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 1, completed: 0 });
    expect(summary.failed + summary.retry_scheduled).toBe(1);
    expect(jobRow().status).not.toBe("READY_FOR_REVIEW");
    expect(db.tables.generated_content).toHaveLength(0);
    expect(reportedMessages()).toEqual(["Source excerpt verification failed: Quiz question 1 source excerpt not found in source document."]);
  });

  it.each([
    ["paraphrased", keyRuleParaphrasedExcerptOutput, 2],
    ["fabricated", keyRuleFabricatedExcerptOutput, 1],
  ])("fails excerpt verification and stores nothing when a key-rule excerpt is %s", async (_label, payload, ruleNumber) => {
    serveFixtures({ key_rule_list: payload });
    seed();

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 1, completed: 0 });
    expect(jobRow().status).not.toBe("READY_FOR_REVIEW");
    expect(db.tables.generated_content).toHaveLength(0);
    expect(reportedMessages()).toEqual([`Source excerpt verification failed: Key rule ${ruleNumber} source excerpt not found in source document.`]);
  });

  it("fails generation and stores nothing when a key-rule excerpt is missing", async () => {
    serveFixtures({ key_rule_list: keyRulesMissingSourceExcerptOutput });
    seed();

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary.completed).toBe(0);
    expect(db.tables.generated_content).toHaveLength(0);
    expect(reportedMessages()).toEqual(['AI provider step "key_rules" failed (content).']);
  });

  it("fails rather than substituting the rule text when a provider omits a key-rule excerpt", async () => {
    const mock = new MockAIProvider();
    const original = mock.generateKeyRules.bind(mock);
    mock.generateKeyRules = async (...args) => {
      const response = await original(...args);
      return { ...response, data: response.data.map((rule) => withoutKey(rule, "sourceExcerpt")) };
    };
    (getAIProvider as jest.Mock).mockImplementation(() => mock);
    seed();

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary.completed).toBe(0);
    expect(db.tables.generated_content).toHaveLength(0);
    expect(reportedMessages()[0]).toContain("sourceExcerpt");
  });

  it("fails excerpt verification when the same output is checked against a different policy document", async () => {
    serveFixtures();
    seed(
      "Working at Height Policy. All ladders must be inspected before use and secured at the top. " +
        "Harnesses must be worn on any platform above two metres. Report damaged equipment to the site manager.",
    );

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary.completed).toBe(0);
    expect(db.tables.generated_content).toHaveLength(0);
    expect(reportedMessages()[0]).toMatch(/^Source excerpt verification failed: Lesson 1 source excerpt not found/);
  });

  it("fails without storing content when the provider returns the pre-C1 bare-array shape", async () => {
    serveFixtures({ lesson_list: validLessonListOutput.lessons });
    seed();

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary.completed).toBe(0);
    expect(db.tables.generated_content).toHaveLength(0);
    expect(reportedMessages()).toEqual(['AI provider step "lessons" failed (content).']);
  });

  it("fails rather than substituting the description when a provider omits the lesson body", async () => {
    const mock = new MockAIProvider();
    const original = mock.generateLessons.bind(mock);
    mock.generateLessons = async (...args) => {
      const response = await original(...args);
      return { ...response, data: response.data.map((lesson) => withoutKey(lesson, "content")) };
    };
    (getAIProvider as jest.Mock).mockImplementation(() => mock);
    seed();

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary.completed).toBe(0);
    expect(db.tables.generated_content).toHaveLength(0);
    expect(mockReportServerError).toHaveBeenCalledTimes(1);
    expect(reportedMessages()[0]).toContain("content");
  });

  it("fails rather than substituting generated text when a provider omits a source excerpt", async () => {
    const mock = new MockAIProvider();
    const original = mock.generateFlashcards.bind(mock);
    mock.generateFlashcards = async (...args) => {
      const response = await original(...args);
      return { ...response, data: response.data.map((card) => withoutKey(card, "sourceExcerpt")) };
    };
    (getAIProvider as jest.Mock).mockImplementation(() => mock);
    seed();

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary.completed).toBe(0);
    expect(db.tables.generated_content).toHaveLength(0);
    expect(reportedMessages()[0]).toContain("sourceExcerpt");
  });

  it("completes with the mock provider against the same independent document", async () => {
    (getAIProvider as jest.Mock).mockImplementation(() => new MockAIProvider());
    seed();

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(reportedMessages()).toEqual([]);
    expect(summary).toMatchObject({ completed: 1 });
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
