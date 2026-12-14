import { describe, expect, it, jest, beforeEach } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import {
  validateGeneratedContent,
  validateSourceExcerpts,
  normalizeForExcerptCheck,
  MINIMUM_CONTENT_COUNTS,
  GROUNDING_CONFIDENCE_THRESHOLD,
  countExcerptWords,
  LEGACY_OMISSION_MARKER,
  MIN_SOURCE_EXCERPT_WORDS,
} from "@/services/ai/content-validation.service";
import type { GeneratedContentPackage } from "@/types/ai-content";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SOURCE_TEXT = "Emergency exits must remain clear and unobstructed at all times. Report hazards immediately to your supervisor. Hot work requires a permit, PPE, and supervisor approval. Follow evacuation routes during any emergency.";

function makeFullBase(): GeneratedContentPackage {
  const lesson = (n: number) => ({
    id: `l${n}`, title: `Lesson ${n}`, description: "Intro lesson.",
    estimatedMinutes: 8, objectives: ["Obj"], order: n, status: "UNDER_REVIEW" as const,
    sourceDocumentId: "doc-001", sourceSection: "Section 1",
    sourceExcerpt: "Emergency exits must remain clear and unobstructed at all times.",
  });
  const quiz = (n: number) => ({
    id: `q${n}`, question: `Question ${n}?`, options: ["A", "B"], correctAnswer: "A",
    explanation: "Report hazards immediately to your supervisor.", difficulty: "Easy" as const,
    xpReward: 50, status: "UNDER_REVIEW" as const,
    sourceDocumentId: "doc-001", sourceSection: "Section 2",
    sourceExcerpt: "Report hazards immediately to your supervisor.",
  });
  const scenario = (n: number) => ({
    id: `sc${n}`, title: `Scenario ${n}`, situation: "Fire alarm.", options: ["A", "B"],
    correctResponse: "A", explanation: "Follow evacuation routes during any emergency.",
    learningObjective: "Safe evacuation.", xpReward: 100, status: "UNDER_REVIEW" as const,
    sourceDocumentId: "doc-001", sourceSection: "Section 3",
    sourceExcerpt: "Follow evacuation routes during any emergency.",
  });
  const flashcard = (n: number) => ({
    id: `f${n}`, front: `Front ${n}?`, back: "Hot work requires a permit, PPE, and supervisor approval.",
    category: "Safety", difficulty: "Easy" as const, status: "UNDER_REVIEW" as const,
    sourceDocumentId: "doc-001", sourceSection: "Section 4",
    sourceExcerpt: "Hot work requires a permit, PPE, and supervisor approval.",
  });
  const rule = (n: number) => ({
    id: `r${n}`, rule: `Rule ${n}.`, category: "Safety", status: "UNDER_REVIEW" as const,
    sourceDocumentId: "doc-001", sourceSection: "Section 5",
    sourceExcerpt: "Emergency exits must remain clear and unobstructed at all times.",
  });

  return {
    policyDocumentId: "doc-001",
    summary: { id: "s1", sourceDocumentId: "doc-001", title: "T", summary: "Non-empty summary.", keyPoints: ["A"], warnings: [], status: "UNDER_REVIEW" },
    objectives: [{ id: "o1", text: "Obj 1", sourceDocumentId: "doc-001", status: "UNDER_REVIEW" }],
    // Stage 2C: exactly the approved minimum of each list.
    lessons: Array.from({ length: MINIMUM_CONTENT_COUNTS.lessons }, (_, i) => lesson(i + 1)),
    quizQuestions: Array.from({ length: MINIMUM_CONTENT_COUNTS.quizQuestions }, (_, i) => quiz(i + 1)),
    scenarios: Array.from({ length: MINIMUM_CONTENT_COUNTS.scenarios }, (_, i) => scenario(i + 1)),
    flashcards: Array.from({ length: MINIMUM_CONTENT_COUNTS.flashcards }, (_, i) => flashcard(i + 1)),
    keyRules: Array.from({ length: MINIMUM_CONTENT_COUNTS.keyRules }, (_, i) => rule(i + 1)),
    warnings: [],
    status: "UNDER_REVIEW",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Minimum content count checks
// ---------------------------------------------------------------------------

describe("validateGeneratedContent — minimum content counts", () => {
  it("passes with exactly the minimum number of each content type", () => {
    expect(validateGeneratedContent(makeFullBase()).valid).toBe(true);
  });

  it("fails with 1 lesson (below the minimum)", () => {
    const c = makeFullBase();
    c.lessons = c.lessons.slice(0, 1);
    const r = validateGeneratedContent(c);
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.includes("lesson"))).toBe(true);
  });

  it("passes with the minimum number of lessons", () => {
    expect(validateGeneratedContent(makeFullBase()).valid).toBe(true);
  });

  it("fails with 1 quiz question (below the minimum)", () => {
    const c = makeFullBase();
    c.quizQuestions = c.quizQuestions.slice(0, 1);
    const r = validateGeneratedContent(c);
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.includes("quiz"))).toBe(true);
  });

  it("passes with the minimum number of quiz questions", () => {
    expect(validateGeneratedContent(makeFullBase()).valid).toBe(true);
  });

  it("fails with 0 scenarios (below the minimum)", () => {
    const c = makeFullBase();
    c.scenarios = [];
    const r = validateGeneratedContent(c);
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.includes("scenario"))).toBe(true);
  });

  it("passes with the minimum number of scenarios", () => {
    expect(validateGeneratedContent(makeFullBase()).valid).toBe(true);
  });

  it("fails with 1 flashcard (below the minimum)", () => {
    const c = makeFullBase();
    c.flashcards = c.flashcards.slice(0, 1);
    const r = validateGeneratedContent(c);
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.includes("flashcard"))).toBe(true);
  });

  it("passes with the minimum number of flashcards", () => {
    expect(validateGeneratedContent(makeFullBase()).valid).toBe(true);
  });

  it("fails with 1 key rule (below the minimum)", () => {
    const c = makeFullBase();
    c.keyRules = c.keyRules.slice(0, 1);
    const r = validateGeneratedContent(c);
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.includes("key rule"))).toBe(true);
  });

  it("passes with the minimum number of key rules", () => {
    expect(validateGeneratedContent(makeFullBase()).valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Source excerpt verification
// ---------------------------------------------------------------------------

describe("validateSourceExcerpts", () => {
  it("passes when exact excerpt is present in source text", () => {
    const errors = validateSourceExcerpts(
      [{ label: "Lesson 1", excerpt: "Emergency exits must remain clear and unobstructed at all times." }],
      SOURCE_TEXT
    );
    expect(errors).toHaveLength(0);
  });

  it("passes when excerpt has different capitalization", () => {
    const errors = validateSourceExcerpts(
      [{ label: "Lesson 1", excerpt: "EMERGENCY EXITS MUST REMAIN CLEAR AND UNOBSTRUCTED AT ALL TIMES." }],
      SOURCE_TEXT
    );
    expect(errors).toHaveLength(0);
  });

  it("passes when excerpt has different whitespace", () => {
    const errors = validateSourceExcerpts(
      [{ label: "Lesson 1", excerpt: "Emergency   exits  must  remain  clear\nand\tunobstructed  at all  times." }],
      SOURCE_TEXT
    );
    expect(errors).toHaveLength(0);
  });

  // H1 Gate 1: evidence must be a meaningful passage of the complete source.
  describe("evidence threshold and the omission marker", () => {
    const EIGHT_WORDS = "Hot work requires a permit, PPE, and supervisor";
    const SEVEN_WORDS = "Hot work requires a permit, PPE, and";

    it("uses an eight-word minimum", () => {
      expect(MIN_SOURCE_EXCERPT_WORDS).toBe(8);
      expect(countExcerptWords(EIGHT_WORDS)).toBe(8);
      expect(countExcerptWords(SEVEN_WORDS)).toBe(7);
    });

    it("passes a verbatim eight-word excerpt", () => {
      expect(validateSourceExcerpts([{ label: "Key rule 1", excerpt: EIGHT_WORDS }], SOURCE_TEXT)).toEqual([]);
    });

    it.each([
      ["one word", "Emergency"],
      ["a common word", "the"],
      ["seven words", SEVEN_WORDS],
    ])("fails %s even though it is in the source", (_label, excerpt) => {
      expect(validateSourceExcerpts([{ label: "Key rule 1", excerpt }], SOURCE_TEXT)).toEqual([
        "Key rule 1 source excerpt is shorter than 8 words.",
      ]);
    });

    it("does not count punctuation-only tokens as words", () => {
      expect(countExcerptWords("- - - - , , ; ; Hot work")).toBe(2);
    });

    it("fails the omission marker, even when a document contains the same text", () => {
      const sourceWithMarker = `${SOURCE_TEXT} ${LEGACY_OMISSION_MARKER} and more policy words follow here today.`;
      for (const excerpt of [
        LEGACY_OMISSION_MARKER,
        `Follow evacuation routes during any emergency. ${LEGACY_OMISSION_MARKER} and more policy words`,
      ]) {
        expect(validateSourceExcerpts([{ label: "Lesson 1", excerpt }], sourceWithMarker)).toEqual([
          "Lesson 1 source excerpt cites an omission marker, not policy text.",
        ]);
      }
    });

    it("validates against the complete source, including what the old clipping removed from the middle", () => {
      const middle = "Lockout tags must be removed only by the person who applied them.";
      const full = `${"Opening text. ".repeat(4000)}${middle} ${"Closing text. ".repeat(4000)}`;
      expect(full.length).toBeGreaterThan(80_000);
      expect(validateSourceExcerpts([{ label: "Lesson 1", excerpt: middle }], full)).toEqual([]);
    });

    it("fails an eight-word excerpt that is not in the source", () => {
      expect(validateSourceExcerpts([{ label: "Lesson 1", excerpt: "Visitors must sign the register before entering any building." }], SOURCE_TEXT))
        .toEqual(["Lesson 1 source excerpt not found in source document."]);
    });

    it("still requires the same words in the same order and punctuation", () => {
      expect(validateSourceExcerpts([{ label: "Lesson 1", excerpt: "Emergency exits must remain clear and unobstructed at all times!" }], SOURCE_TEXT))
        .toEqual(["Lesson 1 source excerpt not found in source document."]);
    });

    it("never modifies the excerpt it checks, and never echoes it in an error", () => {
      const items = [{ label: "Lesson 1", excerpt: "  EMERGENCY exits   must remain clear and unobstructed at all times.  " }];
      const before = JSON.stringify(items);
      const errors = validateSourceExcerpts(items, SOURCE_TEXT);
      expect(errors).toEqual([]);
      expect(JSON.stringify(items)).toBe(before);
      expect(validateSourceExcerpts([{ label: "Lesson 1", excerpt: "secret words that are not anywhere in this policy" }], SOURCE_TEXT)[0])
        .not.toContain("secret");
    });
  });

  it("fails when excerpt is not in source text", () => {
    const errors = validateSourceExcerpts(
      [{ label: "Lesson 1", excerpt: "Employees must wear hard hats at all construction sites." }],
      SOURCE_TEXT
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain("not found in source document");
  });

  it("fails when excerpt is empty string", () => {
    const errors = validateSourceExcerpts(
      [{ label: "Lesson 1", excerpt: "" }],
      SOURCE_TEXT
    );
    expect(errors.length).toBeGreaterThan(0);
  });

  it("fails safely when source text is empty", () => {
    const errors = validateSourceExcerpts(
      [{ label: "Lesson 1", excerpt: "Emergency exits must remain clear." }],
      ""
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain("unavailable");
  });

  it("fails safely when source text is undefined", () => {
    const errors = validateSourceExcerpts(
      [{ label: "Lesson 1", excerpt: "Some excerpt." }],
      undefined as unknown as string
    );
    expect(errors.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// normalizeForExcerptCheck helper
// ---------------------------------------------------------------------------

describe("normalizeForExcerptCheck", () => {
  it("lowercases text", () => {
    expect(normalizeForExcerptCheck("HELLO WORLD")).toBe("hello world");
  });

  it("normalizes multiple spaces to single space", () => {
    expect(normalizeForExcerptCheck("hello   world")).toBe("hello world");
  });

  it("trims leading and trailing whitespace", () => {
    expect(normalizeForExcerptCheck("  hello  ")).toBe("hello");
  });
});

// ---------------------------------------------------------------------------
// Grounding confidence constants
// ---------------------------------------------------------------------------

describe("GROUNDING_CONFIDENCE_THRESHOLD", () => {
  it("is 0.70", () => {
    expect(GROUNDING_CONFIDENCE_THRESHOLD).toBe(0.70);
  });
});

// ---------------------------------------------------------------------------
// Grounding enforcement in ai-job.service — mocked pipeline tests
// ---------------------------------------------------------------------------

const mockDb: { current: AiJobDbFake | null } = { current: null };

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => mockDb.current!.client.from(table),
    rpc: (name: string, args: Record<string, unknown>) => mockDb.current!.client.rpc(name, args),
    storage: { from: jest.fn() },
  },
}));
jest.mock("@/services/ai/ai-provider-factory", () => ({ getAIProvider: jest.fn() }));
// Stage R9.5: the real module (costColumnsFor is used when a job completes); only the write is stubbed.
// The previous stub predated Stage 2D (estimateAiCost, no costColumnsFor) and was never reached.
jest.mock("@/services/ai/ai-usage.service", () => ({
  ...jest.requireActual<typeof import("@/services/ai/ai-usage.service")>("@/services/ai/ai-usage.service"),
  recordAiUsage: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

import { getAIProvider } from "@/services/ai/ai-provider-factory";
import { processAiGenerationJob } from "@/services/ai/ai-job.service";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";
import { MockAIProvider } from "@/services/ai/mock-ai-provider";
import { POLICY_SOURCE_TEXT } from "@/test/fixtures/openai-provider-responses";

const WORKER_TOKEN = "11111111-1111-4111-8111-111111111111";

/**
 * Seeds a job already claimed by WORKER_TOKEN, with a matching policy and document. Stage R9.5: the
 * document is the shared fixture text that the MockAIProvider's generated content validates against
 * (the short SOURCE_TEXT above cannot satisfy the item-count and excerpt rules), so a job can complete.
 */
function makeDb(extractedText = POLICY_SOURCE_TEXT) {
  const db = createAiJobDbFake();
  mockDb.current = db;
  db.tables.policies.push({ id: "policy-001", company_id: "co-001", title: "Fire Safety Policy" });
  db.tables.policy_documents.push({ id: "doc-001", policy_id: "policy-001", company_id: "co-001", ...readyV2Source(extractedText) });
  db.tables.ai_generation_jobs.push({
    // Stage 2E.3: created for this document's current source.
    ...sourcePinFor(extractedText),
    id: "job-001", company_id: "co-001", policy_id: "policy-001", policy_document_id: "doc-001",
    campaign_id: null, created_by: "user-001", status: "ANALYZING", attempt_count: 1,
    worker_token: WORKER_TOKEN, lease_expires_at: db.iso(db.now() + 600_000),
  });
  return db;
}

/**
 * Stage R9.5: the real MockAIProvider completes every generation step; only its grounding verdict is
 * replaced. The job therefore reaches the actual grounding gate in processAiGenerationJob (and, when
 * the verdict is eligible, the actual atomic completion), instead of failing at the first step.
 */
function makeGroundingProvider(patch: { grounded: boolean; confidence: number }) {
  const provider = new MockAIProvider();
  const realGrounding = provider.validateContentGrounding.bind(provider);
  const groundingCalls = { count: 0 };
  provider.validateContentGrounding = async (document, text, generatedPayload) => {
    groundingCalls.count += 1;
    const response = await realGrounding(document, text, generatedPayload);
    return { ...response, data: { ...response.data, ...patch } };
  };
  return { provider, groundingCalls };
}

const jobInput = { jobId: "job-001", workerToken: WORKER_TOKEN };
const failCalls = (db: AiJobDbFake) => db.rpcCalls.filter((call) => call.name === "fail_ai_generation_job");
const completeCalls = (db: AiJobDbFake) => db.rpcCalls.filter((call) => call.name === "complete_ai_generation_job");

describe("processAiGenerationJob — grounding confidence enforcement (reaches the real gate)", () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it.each([
    ["grounded=true, confidence=0.69 (below the threshold)", { grounded: true, confidence: 0.69 }],
    ["grounded=false, confidence=0.95", { grounded: false, confidence: 0.95 }],
  ])("blocks %s: FAILED without retry, completion never called, nothing persisted", async (_label, patch) => {
    const db = makeDb();
    const { provider, groundingCalls } = makeGroundingProvider(patch);
    (getAIProvider as ReturnType<typeof jest.fn>).mockReturnValue(provider);

    await expect(processAiGenerationJob(jobInput)).resolves.toBe("failed");

    expect(groundingCalls.count).toBe(1); // the gate was reached, not an earlier step
    expect(db.tables.ai_generation_jobs[0].status).toBe("FAILED");
    expect(failCalls(db)).toHaveLength(1);
    expect(failCalls(db)[0].args.p_retryable).toBe(false);
    expect(completeCalls(db)).toHaveLength(0);
    expect(db.tables.generated_content).toHaveLength(0);
  });

  it.each([
    ["confidence=0.70 (exactly the threshold)", { grounded: true, confidence: 0.70 }],
    ["confidence=0.95", { grounded: true, confidence: 0.95 }],
  ])("lets grounded=true with %s through to READY_FOR_REVIEW with all nine rows", async (_label, patch) => {
    expect(patch.confidence >= GROUNDING_CONFIDENCE_THRESHOLD).toBe(true);
    const db = makeDb();
    const { provider, groundingCalls } = makeGroundingProvider(patch);
    (getAIProvider as ReturnType<typeof jest.fn>).mockReturnValue(provider);

    await expect(processAiGenerationJob(jobInput)).resolves.toBe("completed");

    expect(groundingCalls.count).toBe(1);
    expect(db.tables.ai_generation_jobs[0].status).toBe("READY_FOR_REVIEW");
    expect(completeCalls(db)).toHaveLength(1);
    expect(db.tables.generated_content).toHaveLength(9);
  });
});
