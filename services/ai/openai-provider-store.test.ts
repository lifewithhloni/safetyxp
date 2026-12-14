import { describe, expect, it, jest } from "@jest/globals";

/**
 * Phase 8 Stage 2A: every Responses API request is sent with `store: false`.
 *
 * Exercised through the REAL OpenAI SDK with a fake `fetch` (the approach of
 * openai-provider-request-policy.test.ts): the assertions read the JSON body the SDK actually
 * serialised for the HTTP request, not an internal object. No network, OpenAI or database access.
 */

import { GPT_6_LUNA_MODEL, OpenAIProvider, PROVIDER_MAX_OUTPUT_TOKENS, PROVIDER_OUTPUT_FORMATS, buildStrictTextFormat, toOutboundJsonSchema } from "@/services/ai/providers/openai.provider";
import { aiGeneratedPayloadSchema } from "@/services/ai/ai-schemas";
import type { PolicyAnalysis, PolicyDocumentMetadata } from "@/types/ai-content";
import {
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  validFlashcardListOutput,
  validGroundingOutput,
  validKeyRuleListOutput,
  validLessonListOutput,
  validPolicyAnalysisOutput,
  validQuizListOutput,
  validRiskInsightOutput,
  validScenarioListOutput,
  validSummaryOutput,
} from "@/test/fixtures/openai-provider-responses";

const metadata: PolicyDocumentMetadata = {
  id: POLICY_DOCUMENT_ID, name: POLICY_TITLE, type: "pdf", size: 1, uploadedAt: "", pages: 1, source: "test", status: "AI_GENERATED",
};
const analysis: PolicyAnalysis = {
  documentId: POLICY_DOCUMENT_ID, pagesAnalyzed: 1, topics: ["Evacuation"], estimatedReadingTimeMinutes: 5,
  majorSections: [], potentialAmbiguities: [], potentialSafetySensitiveStatements: [], status: "AI_GENERATED",
};

// A complete generated package (all from the shared fixtures), as the grounding call receives it.
const generatedPayload = aiGeneratedPayloadSchema.parse({
  analysis: validPolicyAnalysisOutput,
  summary: validSummaryOutput,
  learningObjectives: ["Apply evacuation requirements according to policy guidance."],
  lessons: validLessonListOutput.lessons,
  quizQuestions: validQuizListOutput.quizQuestions,
  scenarios: validScenarioListOutput.scenarios,
  flashcards: validFlashcardListOutput.flashcards,
  keyRules: validKeyRuleListOutput.keyRules,
  grounding: validGroundingOutput,
});

function responsesBody(payload: unknown) {
  return {
    id: "resp_test",
    object: "response",
    created_at: 1_760_000_000,
    status: "completed",
    model: "gpt-4.1-mini-2025-04-14",
    output: [{
      id: "msg_test",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: JSON.stringify(payload), annotations: [] }],
    }],
    usage: { input_tokens: 1500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 900, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2400 },
  };
}

type SentRequest = { url: string; method: string | undefined; body: Record<string, unknown> };

/** A fetch stand-in that answers with `payload` and records the parsed body of every request. */
function providerWithFakeFetch(payload: unknown, model = "gpt-test") {
  const sent: SentRequest[] = [];
  const fetch = jest.fn(async (url: unknown, init: unknown) => {
    const request = init as RequestInit;
    expect(typeof request.body).toBe("string");
    sent.push({ url: String(url), method: request.method, body: JSON.parse(request.body as string) as Record<string, unknown> });
    return new Response(JSON.stringify(responsesBody(payload)), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  return { provider: new OpenAIProvider("sk-test-not-real", model, { fetch }), sent };
}

// Every method that sends a Responses API request: the eight generation calls. (The dormant
// risk-insight method has no approved output limit since Stage 2C and sends nothing; see below.)
const REQUESTS: Array<[string, string, unknown, (provider: OpenAIProvider) => Promise<{ success: boolean }>]> = [
  ["analyzePolicy", "policy_analysis", validPolicyAnalysisOutput, (p) => p.analyzePolicy(metadata, POLICY_SOURCE_TEXT)],
  ["generateSummary", "policy_summary", validSummaryOutput, (p) => p.generateSummary(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["generateLessons", "lesson_list", validLessonListOutput, (p) => p.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["generateQuiz", "quiz_question_list", validQuizListOutput, (p) => p.generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["generateScenarios", "scenario_list", validScenarioListOutput, (p) => p.generateScenarios(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["generateFlashcards", "flashcard_list", validFlashcardListOutput, (p) => p.generateFlashcards(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["generateKeyRules", "key_rule_list", validKeyRuleListOutput, (p) => p.generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["validateContentGrounding", "content_grounding_result", validGroundingOutput, (p) => p.validateContentGrounding(metadata, POLICY_SOURCE_TEXT, generatedPayload)],
];

describe("OpenAIProvider — explicit response storage control (store: false)", () => {
  it.each(REQUESTS)("%s sends store: false in the serialised request body", async (_name, formatName, payload, call) => {
    const { provider, sent } = providerWithFakeFetch(payload);

    const result = await call(provider);

    // Response parsing and usage extraction are unchanged: the call succeeds with reported usage.
    expect(result).toMatchObject({ success: true, usage: { reported: true, inputTokens: 1500, outputTokens: 900, totalTokens: 2400 } });
    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request.url).toMatch(/\/responses$/);
    expect(request.method).toBe("POST");
    // Present, and exactly the boolean false (never omitted, never true, never a string).
    expect(Object.prototype.hasOwnProperty.call(request.body, "store")).toBe(true);
    expect(request.body.store).toBe(false);
    // The existing request fields are intact. Since Stage 2B the eight generation calls also send
    // trusted `instructions` with role-based `input`, and since Stage 2C a per-format output limit.
    expect(request.body.model).toBe("gpt-test");
    expect(request.body.text).toMatchObject({ format: { type: "json_schema", name: formatName, strict: true } });
    expect(typeof request.body.instructions).toBe("string");
    expect(Array.isArray(request.body.input)).toBe(true);
    expect(typeof request.body.max_output_tokens).toBe("number");
    expect(Object.keys(request.body).sort()).toEqual(["input", "instructions", "max_output_tokens", "model", "store", "text"]);
  });

  it("covers every request the provider can make: no request path omits store or sends true", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    for (const [, , payload, call] of REQUESTS) {
      const { provider, sent } = providerWithFakeFetch(payload);
      await call(provider);
      bodies.push(...sent.map((request) => request.body));
    }
    expect(bodies).toHaveLength(REQUESTS.length);
    expect(bodies.every((body) => body.store === false)).toBe(true);
    expect(JSON.stringify(bodies)).not.toMatch(/"store":true/);
  });

  it("the dormant risk-insight method sends no request at all (no approved output limit, fails closed)", async () => {
    const { provider, sent } = providerWithFakeFetch(validRiskInsightOutput);
    const result = await provider.generateRiskInsight({
      employeeName: "", campaignName: "Fire Safety", currentProgress: 10, daysRemaining: 2, missedMissions: 0, completionVelocity: 1, riskScore: 90, riskLevel: "CRITICAL",
    });
    expect(result).toMatchObject({ success: false, failureKind: "unknown" });
    expect(sent).toEqual([]);
  });

  it("keeps store: false on the SDK's retried attempt", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let calls = 0;
    const fetch = (async (_url: unknown, init: unknown) => {
      calls += 1;
      sent.push(JSON.parse((init as RequestInit).body as string) as Record<string, unknown>);
      return calls === 1
        ? new Response(JSON.stringify({ error: { message: "status 500", type: "error", code: null } }), { status: 500, headers: { "content-type": "application/json", "retry-after-ms": "1" } })
        : new Response(JSON.stringify(responsesBody(validLessonListOutput)), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    await expect(provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT)).resolves.toMatchObject({ success: true });
    expect(sent).toHaveLength(2);
    expect(sent.map((body) => body.store)).toEqual([false, false]);
  });

  it("cannot be overridden by the job budget's request options", async () => {
    const { provider, sent } = providerWithFakeFetch(validLessonListOutput);
    let clock = 1_000_000;
    provider.setRequestBudget({ deadline: clock + 240_000, now: () => clock });
    await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    clock += 200_000;
    await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(sent.map((request) => request.body.store)).toEqual([false, false]);
  });
});

/** The approved per-format output limits (Stage 2C); the GPT-6 Luna patch must not change them. */
const APPROVED_OUTPUT_LIMITS = {
  policy_analysis: 2_000, policy_summary: 1_500, lesson_list: 8_000, quiz_question_list: 4_000,
  scenario_list: 4_000, flashcard_list: 6_000, key_rule_list: 6_000, content_grounding_result: 2_500,
};

describe("OpenAIProvider — GPT-6 Luna reasoning effort (gpt-6-luna only)", () => {
  it("the model constant is exactly gpt-6-luna and the output limits are unchanged", () => {
    expect(GPT_6_LUNA_MODEL).toBe("gpt-6-luna");
    expect(PROVIDER_MAX_OUTPUT_TOKENS).toEqual(APPROVED_OUTPUT_LIMITS);
  });

  it.each(REQUESTS)("%s with gpt-6-luna sends reasoning effort \"none\" and keeps every other field", async (_name, formatName, payload, call) => {
    const { provider, sent } = providerWithFakeFetch(payload, "gpt-6-luna");

    const result = await call(provider);

    expect(result).toMatchObject({ success: true, usage: { reported: true } });
    expect(sent).toHaveLength(1);
    const [{ body }] = sent;
    expect(body.reasoning).toEqual({ effort: "none" });
    expect(body.model).toBe("gpt-6-luna");
    expect(body.store).toBe(false);
    expect(body.text).toMatchObject({ format: { type: "json_schema", name: formatName, strict: true } });
    expect(body.max_output_tokens).toBe(APPROVED_OUTPUT_LIMITS[formatName as keyof typeof APPROVED_OUTPUT_LIMITS]);
    expect(Object.keys(body).sort()).toEqual(["input", "instructions", "max_output_tokens", "model", "reasoning", "store", "text"]);
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("top_p");
  });

  it.each(REQUESTS)("%s with any other model sends no reasoning parameter (request unchanged)", async (_name, formatName, payload, call) => {
    for (const model of ["gpt-test", "gpt-4.1-mini", "gpt-6-astra", "GPT-6-LUNA", "gpt-6-luna-mini", "gpt-6-luna-2026-05-18"]) {
      const { provider, sent } = providerWithFakeFetch(payload, model);

      await call(provider);

      const [{ body }] = sent;
      expect(body.model).toBe(model);
      expect(body).not.toHaveProperty("reasoning");
      expect(body.max_output_tokens).toBe(APPROVED_OUTPUT_LIMITS[formatName as keyof typeof APPROVED_OUTPUT_LIMITS]);
      expect(Object.keys(body).sort()).toEqual(["input", "instructions", "max_output_tokens", "model", "store", "text"]);
    }
  });

  it.each(REQUESTS)("%s transmits its schema without minLength, every other keyword kept (any model)", async (_name, formatName, payload, call) => {
    const format = Object.values(PROVIDER_OUTPUT_FORMATS).find((f) => f.name === formatName)!;
    const built = buildStrictTextFormat(format).schema as Record<string, unknown>;
    for (const model of ["gpt-test", "gpt-6-luna"]) {
      const { provider, sent } = providerWithFakeFetch(payload, model);

      await call(provider);

      const transmitted = (sent[0].body.text as { format: { schema: unknown } }).format.schema;
      expect(JSON.stringify(transmitted)).not.toMatch(/"minLength"/);
      expect(transmitted).toEqual(toOutboundJsonSchema(built));
    }
    // The schema the request is built from still carries the non-empty-string constraints.
    expect(JSON.stringify(built)).toMatch(/"minLength"/);
  });

  it("keeps reasoning effort \"none\" on the SDK's retried attempt", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let calls = 0;
    const fetch = (async (_url: unknown, init: unknown) => {
      calls += 1;
      sent.push(JSON.parse((init as RequestInit).body as string) as Record<string, unknown>);
      return calls === 1
        ? new Response(JSON.stringify({ error: { message: "status 500", type: "error", code: null } }), { status: 500, headers: { "content-type": "application/json", "retry-after-ms": "1" } })
        : new Response(JSON.stringify(responsesBody(validLessonListOutput)), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-6-luna", { fetch });

    await expect(provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT)).resolves.toMatchObject({ success: true });
    expect(sent.map((body) => body.reasoning)).toEqual([{ effort: "none" }, { effort: "none" }]);
  });
});
