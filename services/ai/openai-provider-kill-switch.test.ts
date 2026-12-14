import { afterEach, describe, expect, it, jest } from "@jest/globals";

/**
 * Phase 8 Stage S1: the provider and HTTP boundary of the kill switch, through the REAL OpenAI SDK
 * with a counting fake `fetch` (the existing test seam). No network access.
 */

import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import type { PolicyAnalysis, PolicyDocumentMetadata } from "@/types/ai-content";
import {
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  VALID_OUTPUT_BY_FORMAT,
  validLessonListOutput,
} from "@/test/fixtures/openai-provider-responses";

const metadata: PolicyDocumentMetadata = {
  id: POLICY_DOCUMENT_ID, name: POLICY_TITLE, type: "pdf", size: 1, uploadedAt: "", pages: 1, source: "test", status: "AI_GENERATED",
};
const analysis: PolicyAnalysis = {
  documentId: POLICY_DOCUMENT_ID, pagesAnalyzed: 1, topics: ["Evacuation"], estimatedReadingTimeMinutes: 5,
  majorSections: [], potentialAmbiguities: [], potentialSafetySensitiveStatements: [], learningObjectives: ["Evacuate safely"], status: "AI_GENERATED",
};

function responsesBody(payload: unknown) {
  return {
    id: "resp_test", object: "response", created_at: 1_760_000_000, status: "completed", model: "gpt-4.1-mini-2025-04-14",
    output: [{ id: "msg_test", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify(payload), annotations: [] }] }],
    usage: { input_tokens: 1500, output_tokens: 900, total_tokens: 2400, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  };
}

/** Counts every HTTP send the SDK makes; answers with the given replies in order. */
function countingFetch(replies: Array<{ status: number; body: unknown }>, onCall?: (n: number) => void) {
  let calls = 0;
  const fn = jest.fn(async () => {
    calls += 1;
    onCall?.(calls);
    const reply = replies[Math.min(calls - 1, replies.length - 1)];
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json", "retry-after-ms": "1" } });
  });
  return { fetch: fn as unknown as typeof fetch, count: () => calls };
}

const ORIGINAL = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL };
});

type Operation = [string, (provider: OpenAIProvider) => Promise<{ success: boolean }>, string];
const OPERATIONS: Operation[] = [
  ["analyzePolicy", (p) => p.analyzePolicy(metadata, POLICY_SOURCE_TEXT), "policy_analysis"],
  ["generateSummary", (p) => p.generateSummary(metadata, analysis, POLICY_SOURCE_TEXT), "policy_summary"],
  ["generateLessons", (p) => p.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT), "lesson_list"],
  ["generateQuiz", (p) => p.generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT), "quiz_question_list"],
  ["generateScenarios", (p) => p.generateScenarios(metadata, analysis, POLICY_SOURCE_TEXT), "scenario_list"],
  ["generateFlashcards", (p) => p.generateFlashcards(metadata, analysis, POLICY_SOURCE_TEXT), "flashcard_list"],
  ["generateKeyRules", (p) => p.generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT), "key_rule_list"],
  ["validateContentGrounding", (p) => p.validateContentGrounding(metadata, POLICY_SOURCE_TEXT, {}), "content_grounding_result"],
];

describe("OpenAIProvider while AI generation is disabled", () => {
  it.each(OPERATIONS)("%s sends nothing (zero fetch calls)", async (_name, run, format) => {
    delete process.env.AI_GENERATION_ENABLED;
    const { fetch, count } = countingFetch([{ status: 200, body: responsesBody(VALID_OUTPUT_BY_FORMAT[format]) }]);
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    const result = await run(provider);

    expect(result.success).toBe(false);
    expect(count()).toBe(0);
  });

  it("a directly constructed provider (no factory) cannot send either", async () => {
    process.env.AI_GENERATION_ENABLED = "false";
    const { fetch, count } = countingFetch([{ status: 200, body: responsesBody(validLessonListOutput) }]);
    const direct = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    const result = await direct.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result.success).toBe(false);
    expect(count()).toBe(0);
  });

  it("guards the SDK's own fetch even when requestJson's check is bypassed (SDK retries included)", async () => {
    process.env.AI_GENERATION_ENABLED = "false";
    const { fetch, count } = countingFetch([{ status: 200, body: responsesBody(validLessonListOutput) }]);
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });
    const client = (provider as unknown as { client: { responses: { create: (body: unknown) => Promise<unknown> } } }).client;

    await expect(client.responses.create({ model: "gpt-test", input: "x" })).rejects.toMatchObject({
      cause: expect.objectContaining({ name: "AiGenerationDisabledError" }),
    });
    expect(count()).toBe(0);
  });
});

describe("OpenAIProvider when the switch goes off during a request", () => {
  it("an SDK retry is never sent once the switch is off", async () => {
    process.env.AI_GENERATION_ENABLED = "true";
    // The first send gets a retryable 500; the switch goes off before the SDK's retry.
    const { fetch, count } = countingFetch(
      [{ status: 500, body: { error: { message: "status 500", type: "error", code: null } } }, { status: 200, body: responsesBody(validLessonListOutput) }],
      (n) => { if (n === 1) process.env.AI_GENERATION_ENABLED = "false"; },
    );
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    const result = await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result.success).toBe(false);
    expect(count()).toBe(1);
  });

  it("works exactly as before while enabled (one send, success)", async () => {
    process.env.AI_GENERATION_ENABLED = "true";
    const { fetch, count } = countingFetch([{ status: 200, body: responsesBody(validLessonListOutput) }]);
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    const result = await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result.success).toBe(true);
    expect(count()).toBe(1);
  });

  it("R6 (S2.2D): a real send followed by a refused SDK retry is a failed step that keeps the send, as sent without reported usage", async () => {
    // Before S2.2D this send was lost (usage undefined), so the attempt could look completely reported.
    process.env.AI_GENERATION_ENABLED = "true";
    const { fetch, count } = countingFetch(
      [{ status: 500, body: { error: { message: "status 500", type: "error", code: null } } }, { status: 200, body: responsesBody(validLessonListOutput) }],
      (n) => { if (n === 1) process.env.AI_GENERATION_ENABLED = "false"; },
    );
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    const result = await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT) as { success: boolean; usage?: unknown };

    expect(count()).toBe(1); // the first send reached the provider; the retry was refused before fetch
    expect(result.success).toBe(false);
    expect(result.usage).toEqual({ reported: false, model: "gpt-test" }); // no tokens invented
  });

  it("every successful request-backed operation returns usage; the local learning-objectives step sends nothing and returns none", async () => {
    // Phase 8 Stage S2.2B relies on this: a successful step with usage was sent; one without usage was local.
    process.env.AI_GENERATION_ENABLED = "true";
    for (const [, run, format] of OPERATIONS.filter(([name]) => name !== "validateContentGrounding")) {
      const { fetch, count } = countingFetch([{ status: 200, body: responsesBody(VALID_OUTPUT_BY_FORMAT[format]) }]);
      const result = await run(new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch })) as { success: boolean; usage?: unknown };
      expect(result.success).toBe(true);
      expect(count()).toBe(1);
      expect(result.usage).toBeDefined();
    }
    const { fetch, count } = countingFetch([{ status: 200, body: responsesBody(validLessonListOutput) }]);
    const local = await new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }).generateLearningObjectives(metadata, analysis, POLICY_SOURCE_TEXT) as { success: boolean; usage?: unknown };
    expect(local.success).toBe(true);
    expect(count()).toBe(0);
    expect(local.usage).toBeUndefined();
  });

  it("a first SDK send refused by the guarded fetch (switch off after requestJson's own check) is not marked as sent", async () => {
    process.env.AI_GENERATION_ENABLED = "true";
    const { fetch, count } = countingFetch([{ status: 200, body: responsesBody(validLessonListOutput) }]);
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    // requestJson's check passes synchronously; the SDK then reaches the guarded fetch after an await.
    const pending = provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT) as Promise<{ success: boolean; usage?: unknown }>;
    process.env.AI_GENERATION_ENABLED = "false";
    const result = await pending;

    expect(count()).toBe(0);
    expect(result.success).toBe(false);
    expect(result.usage).toBeUndefined();
  });

  it("a request refused for lack of job budget never reaches the SDK: no send, no usage, deadline classification kept", async () => {
    process.env.AI_GENERATION_ENABLED = "true";
    const { fetch, count } = countingFetch([{ status: 200, body: responsesBody(validLessonListOutput) }]);
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });
    provider.setRequestBudget({ deadline: Date.now() + 1_000, now: Date.now });

    const result = await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT) as { success: boolean; usage?: unknown; failureKind?: string };

    expect(count()).toBe(0);
    expect(result).toMatchObject({ success: false, failureKind: "deadline" });
    expect(result.usage).toBeUndefined();
  });

  it("a retryable 5xx followed by a successful retry: two sends, one logical success with the final reported usage", async () => {
    process.env.AI_GENERATION_ENABLED = "true";
    const { fetch, count } = countingFetch([
      { status: 500, body: { error: { message: "status 500", type: "error", code: null } } },
      { status: 200, body: responsesBody(validLessonListOutput) },
    ]);
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    const result = await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT) as { success: boolean; usage?: { reported: boolean; inputTokens?: number } };

    expect(count()).toBe(2);
    expect(result.success).toBe(true);
    expect(result.usage).toMatchObject({ reported: true, inputTokens: 1500 });
  });

  it("a retryable 5xx followed by a failed retry (switch on): two sends, one failed request sent without usage", async () => {
    process.env.AI_GENERATION_ENABLED = "true";
    const { fetch, count } = countingFetch([{ status: 500, body: { error: { message: "status 500", type: "error", code: null } } }]);
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    const result = await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT) as { success: boolean; usage?: unknown; failureKind?: string };

    expect(count()).toBe(2);
    expect(result).toMatchObject({ success: false, failureKind: "transient" });
    expect(result.usage).toEqual({ reported: false, model: "gpt-test" });
  });

  it("a timeout after the send was dispatched is a request sent without usage", async () => {
    process.env.AI_GENERATION_ENABLED = "true";
    let calls = 0;
    const timingOut = (async () => { calls += 1; throw new Error("Request timed out"); }) as unknown as typeof fetch;
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch: timingOut });

    const result = await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT) as { success: boolean; usage?: unknown; failureKind?: string };

    expect(calls).toBe(2); // the SDK retried the timed-out send once
    expect(result).toMatchObject({ success: false, failureKind: "transient" });
    expect(result.usage).toEqual({ reported: false, model: "gpt-test" });
  });

  it("concurrent requests on one provider keep separate send counts: only the request with an earlier send is marked", async () => {
    process.env.AI_GENERATION_ENABLED = "true";
    const sends: Record<string, number> = {};
    let releaseLessons!: () => void;
    const lessonsGate = new Promise<void>((resolve) => { releaseLessons = resolve; });
    let lessonsSent!: () => void;
    const lessonsFirstSend = new Promise<void>((resolve) => { lessonsSent = resolve; });
    const fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      const format = (JSON.parse(String(init?.body)) as { text: { format: { name: string } } }).text.format.name;
      sends[format] = (sends[format] ?? 0) + 1;
      const headers = { "content-type": "application/json", "retry-after-ms": "1" };
      if (format === "lesson_list") {
        lessonsSent();
        await lessonsGate; // held until request B has been refused
        return new Response(JSON.stringify({ error: { message: "status 500", type: "error", code: null } }), { status: 500, headers });
      }
      return new Response(JSON.stringify(responsesBody(VALID_OUTPUT_BY_FORMAT[format])), { status: 200, headers });
    }) as unknown as typeof globalThis.fetch;
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    // A: its first send is in flight.
    const a = provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT) as Promise<{ success: boolean; usage?: unknown }>;
    await lessonsFirstSend;
    // B: passes requestJson's check, then the switch goes off before B's first SDK fetch.
    const b = provider.generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT) as Promise<{ success: boolean; usage?: unknown }>;
    process.env.AI_GENERATION_ENABLED = "false";
    // A's first send now fails; its SDK retry is refused (R6).
    releaseLessons();
    const [resultA, resultB] = await Promise.all([a, b]);

    expect(sends).toEqual({ lesson_list: 1 });
    expect(resultA).toMatchObject({ success: false, usage: { reported: false, model: "gpt-test" } }); // marked: it had a send
    expect(resultB.success).toBe(false);
    expect(resultB.usage).toBeUndefined(); // not marked: A's send and A's retry are not B's
  });

  it("concurrent requests while enabled: a retry in one request does not change the other", async () => {
    process.env.AI_GENERATION_ENABLED = "true";
    const sends: Record<string, number> = {};
    const fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      const format = (JSON.parse(String(init?.body)) as { text: { format: { name: string } } }).text.format.name;
      sends[format] = (sends[format] ?? 0) + 1;
      const headers = { "content-type": "application/json", "retry-after-ms": "1" };
      if (format === "lesson_list" && sends[format] === 1) {
        return new Response(JSON.stringify({ error: { message: "status 500", type: "error", code: null } }), { status: 500, headers });
      }
      return new Response(JSON.stringify(responsesBody(VALID_OUTPUT_BY_FORMAT[format])), { status: 200, headers });
    }) as unknown as typeof globalThis.fetch;
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    const [resultA, resultB] = await Promise.all([
      provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT) as Promise<{ success: boolean; usage?: unknown }>,
      provider.generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT) as Promise<{ success: boolean; usage?: unknown }>,
    ]);

    expect(sends).toEqual({ lesson_list: 2, quiz_question_list: 1 });
    expect(resultA).toMatchObject({ success: true, usage: { reported: true } });
    expect(resultB).toMatchObject({ success: true, usage: { reported: true } });
  });

  it("a refused send is not accounted as a sent request (no usage marker)", async () => {
    process.env.AI_GENERATION_ENABLED = "false";
    const { fetch } = countingFetch([{ status: 200, body: responsesBody(validLessonListOutput) }]);
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    const result = await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT) as { success: boolean; usage?: unknown };

    expect(result.success).toBe(false);
    expect(result.usage).toBeUndefined();
  });
});
