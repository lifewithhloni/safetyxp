import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";

/**
 * Gate 1 follow-up: concise safety rules are kept and cited with contextual evidence. The evidence
 * rules are unchanged (verbatim in the complete source, at least eight words, never the omission
 * marker); key rules must also share their key words with the excerpt. Deterministic: the real
 * worker, the real MockAIProvider and an in-memory database fake. No network, no OpenAI.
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

import { reportServerError } from "@/lib/security/sentry-server";
import { MockAIProvider } from "@/services/ai/mock-ai-provider";
import { processQueuedAiGenerationJobs } from "./ai-job.service";
import { PROMPT_VERSION } from "./ai-schemas";
import {
  MIN_SOURCE_EXCERPT_WORDS,
  MINIMUM_CONTENT_COUNTS,
  ruleSharesWordsWithExcerpt,
  validateKeyRuleEvidenceRelevance,
  validateSourceExcerpts,
} from "./content-validation.service";
import { buildFlashcardPrompt } from "./prompts/flashcard.prompt";
import { buildGroundingPrompt } from "./prompts/grounding.prompt";
import { buildKeyRulePrompt } from "./prompts/key-rule.prompt";
import { buildLessonPrompt } from "./prompts/lesson.prompt";
import { buildQuizPrompt } from "./prompts/quiz.prompt";
import { buildScenarioPrompt } from "./prompts/scenario.prompt";
import { POLICY_SOURCE_TEXT as FIXTURE_TEXT, validKeyRuleListOutput } from "@/test/fixtures/openai-provider-responses";

const POLICY = [
  "1. Fire Safety",
  "All employees must ensure that fire exits and emergency escape routes remain clear at all times.",
  "Fire doors must never be wedged open, even for a short delivery.",
  "",
  "2. Personal Protective Equipment",
  "All personnel entering the construction area must wear the required protective equipment, including an approved safety helmet.",
  "",
  "3. Attendance",
  "Employees must record their attendance at the reception desk when they arrive each morning.",
  "",
  "4. Hot Work",
  "Hot work may only start once a hot work permit has been signed by the site safety officer, and a fire watch must remain for sixty minutes afterwards.",
].join("\n");

const EXIT_SENTENCE = "All employees must ensure that fire exits and emergency escape routes remain clear at all times.";
const HELMET_SENTENCE = "All personnel entering the construction area must wear the required protective equipment, including an approved safety helmet.";
const ATTENDANCE_SENTENCE = "Employees must record their attendance at the reception desk when they arrive each morning.";

function check(rule: string, excerpt: string) {
  return [
    ...validateSourceExcerpts([{ label: "Key rule 1", excerpt }], POLICY),
    ...validateKeyRuleEvidenceRelevance([{ label: "Key rule 1", rule, excerpt }]),
  ];
}

describe("short safety rules with contextual evidence", () => {
  it("keeps the eight-word evidence minimum", () => {
    expect(MIN_SOURCE_EXCERPT_WORDS).toBe(8);
  });

  it("passes a short rule cited with the full sentence that states it (brief example 1)", () => {
    expect(check("Keep fire exits clear.", EXIT_SENTENCE)).toEqual([]);
  });

  it("passes a short rule cited with a longer sentence that contains it (brief example 2)", () => {
    expect(check("Wear your safety helmet.", HELMET_SENTENCE)).toEqual([]);
  });

  it("passes the complete surrounding sentence of a seven-word instruction", () => {
    // The instruction alone ("Fire doors must never be wedged open") is seven words: refused as evidence.
    expect(validateSourceExcerpts([{ label: "Key rule 1", excerpt: "Fire doors must never be wedged open" }], POLICY))
      .toEqual(["Key rule 1 source excerpt is shorter than 8 words."]);
    // Its complete original sentence is accepted.
    expect(check("Never wedge fire doors open.", "Fire doors must never be wedged open, even for a short delivery.")).toEqual([]);
  });

  it("fails a short rule cited with a real but unrelated eight-word passage (brief invalid example 1)", () => {
    expect(validateSourceExcerpts([{ label: "Key rule 1", excerpt: ATTENDANCE_SENTENCE }], POLICY)).toEqual([]);
    expect(check("Keep fire exits clear.", ATTENDANCE_SENTENCE)).toEqual(["Key rule 1 source excerpt does not support the rule."]);
  });

  it("fails a short rule cited with a fabricated sentence (brief invalid example 2)", () => {
    expect(check("Never operate damaged machinery.", "Employees must never operate machinery that is damaged or faulty in any way."))
      .toEqual(["Key rule 1 source excerpt not found in source document."]);
  });

  it("fails evidence below eight words, even when it is verbatim and on topic", () => {
    // Seven words: "fire exits and emergency escape routes remain".
    expect(check("Keep fire exits clear.", "fire exits and emergency escape routes remain"))
      .toContain("Key rule 1 source excerpt is shorter than 8 words.");
    // The same passage plus its next word reaches eight and passes.
    expect(check("Keep fire exits clear.", "fire exits and emergency escape routes remain clear")).toEqual([]);
  });

  it("still passes long rules with long evidence", () => {
    const sentence = "Hot work may only start once a hot work permit has been signed by the site safety officer, and a fire watch must remain for sixty minutes afterwards.";
    expect(check("Do not start hot work until the site safety officer has signed a hot work permit.", sentence)).toEqual([]);
  });

  it("does not count function words or modal verbs as shared topic words", () => {
    expect(ruleSharesWordsWithExcerpt("All employees must be on time.", "Employees must record their attendance at the reception desk when they arrive each morning."))
      .toBe(false);
    expect(ruleSharesWordsWithExcerpt("Keep fire exits clear.", "The fire alarm is tested every week by the facilities team on Tuesday."))
      .toBe(false);
  });

  it("accepts every paraphrased key rule in the existing provider-contract fixture (no false rejections)", () => {
    const rules = validKeyRuleListOutput.keyRules.map((item, i) => ({ label: `Key rule ${i + 1}`, rule: item.rule, excerpt: item.sourceReference.sourceExcerpt }));
    expect(validateKeyRuleEvidenceRelevance(rules)).toEqual([]);
    expect(validateSourceExcerpts(rules, FIXTURE_TEXT)).toEqual([]);
  });
});

describe("prompt instructions (PROMPT_VERSION 1.5)", () => {
  // Stage 2B: the rules are the trusted `instructions`; the policy text is untrusted `input`.
  const built = {
    lessons: buildLessonPrompt("Site Policy", POLICY, "doc-001"),
    quiz: buildQuizPrompt("Site Policy", POLICY, "doc-001"),
    scenarios: buildScenarioPrompt("Site Policy", POLICY, "doc-001"),
    flashcards: buildFlashcardPrompt("Site Policy", POLICY, "doc-001"),
    keyRules: buildKeyRulePrompt("Site Policy", POLICY, "doc-001"),
    grounding: buildGroundingPrompt("Site Policy", POLICY, "{}", "doc-001"),
  };
  const prompts = Object.fromEntries(Object.entries(built).map(([name, prompt]) => [name, prompt.instructions])) as Record<keyof typeof built, string>;

  it.each(Object.entries(prompts))("the %s prompt states the contextual-evidence rules", (_name, prompt) => {
    expect(prompt).toContain(`PROMPT_VERSION=${PROMPT_VERSION}`);
    expect(prompt).toContain("may be short and concise. Do not drop a legitimate safety instruction because it is short");
    expect(prompt).toContain("do not invent, expand or change its meaning");
    expect(prompt).toContain("sourceExcerpt must contain at least 8 words. When the instruction itself is shorter, copy the complete original sentence, or the surrounding passage, that contains it.");
    expect(prompt).toContain("Never add unrelated text to reach the minimum length");
    expect(prompt).toContain("Never paraphrase, fabricate or complete an excerpt from memory");
    expect(prompt).toContain('Never cite an omission marker such as "[... content omitted for length ...]"');
    expect(prompt).toContain("leave that item out");
    expect(prompt).toMatch(/VERBATIM/);
  });

  it("the five list prompts keep their topical example word for word", () => {
    for (const prompt of [prompts.lessons, prompts.quiz, prompts.scenarios, prompts.flashcards, prompts.keyRules]) {
      expect(prompt).toContain('item "Keep fire exits clear." with sourceExcerpt "All employees must ensure that fire exits and emergency escape routes remain clear at all times."');
    }
  });

  it("the grounding prompt (PROMPT_VERSION 1.9) replaces the topical example with a labelled neutral one", () => {
    expect(prompts.grounding).not.toContain("All employees must ensure that fire exits and emergency escape routes remain clear at all times.");
    expect(prompts.grounding).not.toContain("Keep fire exits clear.");
    expect(prompts.grounding).toContain("Illustrative example only. This sentence is invented, is not from the supplied policy and must never be cited");
  });

  it("keeps the existing list-prompt rules word for word", () => {
    for (const prompt of [prompts.lessons, prompts.quiz, prompts.scenarios, prompts.flashcards, prompts.keyRules]) {
      expect(prompt).toContain("sourceExcerpt must be a single passage copied VERBATIM from the policy text in the POLICY_DOCUMENT block (same words, same order).");
      expect(prompt).toContain("never in sourceExcerpt");
      expect(prompt).toContain('sourceDocumentId must be "doc-001"');
    }
    expect(prompts.keyRules).toContain("If the policy text does not support a rule, leave it out.");
  });

  it("asks grounding for at least one verbatim reference", () => {
    expect(prompts.grounding).toContain("sourceReferences must contain at least one reference.");
    // The policy text reaches grounding unchanged, as untrusted input (never in the instructions).
    expect(built.grounding.input.some((message) => message.content.includes(`\n${POLICY}\n`))).toBe(true);
    expect(prompts.grounding).not.toContain(POLICY);
  });

  it("is version 1.10", () => {
    expect(PROMPT_VERSION).toBe("1.11");
  });
});

// ---------------------------------------------------------------------------------------------
// End to end through the worker
// ---------------------------------------------------------------------------------------------

function seed(text: string) {
  const db = createAiJobDbFake();
  mockDb.current = db;
  db.tables.policies.push({ id: "policy-001", company_id: "co-001", title: "Site Policy" });
  db.tables.policy_documents.push({ id: "doc-001", policy_id: "policy-001", company_id: "co-001", ...readyV2Source(text) });
  db.tables.ai_generation_jobs.push({
    // Stage 2E.3: created for this document's current source.
    ...sourcePinFor(text),
    id: "job-001", company_id: "co-001", policy_id: "policy-001", policy_document_id: "doc-001", campaign_id: null,
    created_by: "user-001", status: "QUEUED", attempt_count: 0, worker_token: null, lease_expires_at: null,
    generation_requested_at: db.iso(db.now() - 1000), next_attempt_at: null,
  });
  return db;
}

// Enough eight-word sentences for every mock item, including ones about hazards and exits.
const WORKER_TEXT_EXTRA_SENTENCES = [
  "Every employee must report all safety hazards to the shift supervisor immediately.",
  "Emergency exits must be kept clear of stock and waste at all times.",
  "Chemical containers must be labelled with the product name, hazard and date opened.",
  "First aid kits must be checked every month by the nominated first aider.",
  "Ladders must be inspected before each use and secured at the top when used.",
];
const WORKER_TEXT = [POLICY, ...WORKER_TEXT_EXTRA_SENTENCES].join("\n");

const PIPELINE_METHODS = [
  "analyzePolicy", "generateSummary", "generateLearningObjectives", "generateLessons", "generateQuiz",
  "generateScenarios", "generateFlashcards", "generateKeyRules", "validateContentGrounding",
] as const;

function spiedProvider(provider: MockAIProvider = new MockAIProvider()) {
  for (const name of PIPELINE_METHODS) jest.spyOn(provider, name);
  mockGetAIProvider.mockReturnValue(provider);
  return provider;
}

/**
 * Stage 2C: genuine, supporting key rules (each restates a WORKER_TEXT sentence) appended after a
 * test's own rules so the list reaches the approved minimum. The test's rules stay first, so
 * "Key rule 1" and "Key rule 2" in failure messages are still the rules under test.
 */
function padRules(rules: Array<{ rule: string; excerpt: string }>) {
  const padded = [...rules];
  for (let i = 0; padded.length < MINIMUM_CONTENT_COUNTS.keyRules; i += 1) {
    const sentence = WORKER_TEXT_EXTRA_SENTENCES[i % WORKER_TEXT_EXTRA_SENTENCES.length];
    padded.push({ rule: `Follow this requirement: ${sentence}`, excerpt: sentence });
  }
  return padded;
}

/** The mock provider, but with these short key rules and excerpts (padded to the minimum) in place of its own. */
function withKeyRules(rules: Array<{ rule: string; excerpt: string }>) {
  const provider = new MockAIProvider();
  provider.generateKeyRules = async (document) => ({
    success: true,
    data: padRules(rules).map((item, i) => ({
      id: `rule-${i + 1}`, rule: item.rule, category: "Safety", status: "AI_GENERATED" as const,
      sourceDocumentId: document.id, sourceSection: "1. Fire Safety", sourceExcerpt: item.excerpt,
    })),
  });
  return spiedProvider(provider);
}

const reported = () => (reportServerError as unknown as jest.Mock).mock.calls.map(([e]) => (e instanceof Error ? e.message : String(e)));

beforeEach(() => {
  mockGetAIProvider.mockReset();
  (reportServerError as unknown as jest.Mock).mockClear();
});

describe("worker with short key rules", () => {
  it("completes with short rules cited by contextual evidence: nine rows, eight-step sequence, excerpts stored as cited", async () => {
    const db = seed(WORKER_TEXT);
    const provider = withKeyRules([
      { rule: "Keep fire exits clear.", excerpt: EXIT_SENTENCE },
      { rule: "Wear your safety helmet.", excerpt: HELMET_SENTENCE },
    ]);

    await processQueuedAiGenerationJobs({ now: db.now });

    expect(db.tables.ai_generation_jobs[0].status).toBe("READY_FOR_REVIEW");
    expect(db.tables.generated_content).toHaveLength(9);
    expect(new Set(db.tables.generated_content.map((row) => row.content_type)).size).toBe(9);
    for (const name of PIPELINE_METHODS) expect(provider[name] as unknown as jest.Mock).toHaveBeenCalledTimes(1);
    const keyRules = db.tables.generated_content.find((row) => row.content_type === "key_rules") as {
      content: { prompt_version: string; data: Array<{ rule: string; sourceReference: { sourceExcerpt: string } }> };
    };
    expect(keyRules.content.prompt_version).toBe("1.11");
    expect(keyRules.content.data.slice(0, 2).map((item) => [item.rule, item.sourceReference.sourceExcerpt])).toEqual([
      ["Keep fire exits clear.", EXIT_SENTENCE],
      ["Wear your safety helmet.", HELMET_SENTENCE],
    ]);
    expect(keyRules.content.data).toHaveLength(MINIMUM_CONTENT_COUNTS.keyRules);
  });

  it("fails and stores nothing when a short rule cites a real but unrelated passage", async () => {
    const db = seed(WORKER_TEXT);
    withKeyRules([
      { rule: "Keep fire exits clear.", excerpt: EXIT_SENTENCE },
      { rule: "Wear your safety helmet.", excerpt: ATTENDANCE_SENTENCE },
    ]);

    await processQueuedAiGenerationJobs({ now: db.now });

    expect(db.tables.ai_generation_jobs[0].status).toBe("FAILED");
    expect(db.tables.generated_content).toEqual([]);
    expect(reported()).toEqual(["Source excerpt relevance check failed: Key rule 2 source excerpt does not support the rule."]);
  });

  it("fails and stores nothing when a short rule cites fabricated evidence", async () => {
    const db = seed(WORKER_TEXT);
    withKeyRules([{ rule: "Never operate damaged machinery.", excerpt: "Employees must never operate machinery that is damaged or faulty in any way." }, { rule: "Keep fire exits clear.", excerpt: EXIT_SENTENCE }]);

    await processQueuedAiGenerationJobs({ now: db.now });

    expect(db.tables.ai_generation_jobs[0].status).toBe("FAILED");
    expect(db.tables.generated_content).toEqual([]);
    expect(reported()).toEqual(["Source excerpt verification failed: Key rule 1 source excerpt not found in source document."]);
  });

  it("fails and stores nothing when a short rule's excerpt is below eight words", async () => {
    const db = seed(WORKER_TEXT);
    withKeyRules([{ rule: "Never wedge fire doors open.", excerpt: "Fire doors must never be wedged open" }, { rule: "Keep fire exits clear.", excerpt: EXIT_SENTENCE }]);

    await processQueuedAiGenerationJobs({ now: db.now });

    expect(db.tables.ai_generation_jobs[0].status).toBe("FAILED");
    expect(db.tables.generated_content).toEqual([]);
    expect(reported()).toEqual(["Source excerpt verification failed: Key rule 1 source excerpt is shorter than 8 words."]);
  });

  it("keeps grounding validation unchanged: a seven-word grounding reference still fails", async () => {
    const db = seed(WORKER_TEXT);
    const provider = new MockAIProvider();
    provider.validateContentGrounding = async (document) => ({
      success: true,
      data: {
        grounded: true, confidence: 0.9, issues: [],
        sourceReferences: [{ sourceDocumentId: document.id, sourceSection: "1", sourcePage: null, sourceExcerpt: "Fire doors must never be wedged open", sourceReference: "Site Policy - 1" }],
      },
    });
    spiedProvider(provider);

    await processQueuedAiGenerationJobs({ now: db.now });

    expect(db.tables.ai_generation_jobs[0].status).toBe("FAILED");
    expect(db.tables.generated_content).toEqual([]);
    expect(reported()).toEqual(["Grounding reference verification failed: Grounding reference 1 source excerpt is shorter than 8 words."]);
  });

  it("completes with the mock provider's own key rules, which now cite supporting sentences", async () => {
    const db = seed(WORKER_TEXT);
    spiedProvider();

    await processQueuedAiGenerationJobs({ now: db.now });

    expect(db.tables.ai_generation_jobs[0].status).toBe("READY_FOR_REVIEW");
    expect(db.tables.generated_content).toHaveLength(9);
  });
});
