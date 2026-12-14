import { describe, expect, it, jest } from "@jest/globals";

/**
 * Phase 8 Stage 2C, provider level: per-format `max_output_tokens`, the approved item-count ranges
 * checked on receipt, and fixed reason codes for unusable (incomplete, empty, non-JSON, invalid)
 * responses. Exercised through the REAL OpenAI SDK with a fake `fetch`; assertions read the JSON
 * body the SDK serialised. No network, OpenAI or database access.
 */

import {
  maxOutputTokensFor,
  OpenAIProvider,
  PROVIDER_MAX_OUTPUT_TOKENS,
  PROVIDER_OUTPUT_FORMATS,
} from "@/services/ai/providers/openai.provider";
import { AiProviderOutputLimitError } from "@/services/ai/ai-provider-errors";
import { aiGeneratedPayloadSchema } from "@/services/ai/ai-schemas";
import { GENERATED_ITEM_COUNT_RANGES } from "@/services/ai/content-validation.service";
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

const USAGE = { input_tokens: 1500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 900, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2400 };
const REPORTED_USAGE = { reported: true, inputTokens: 1500, outputTokens: 900, totalTokens: 2400, cachedInputTokens: 0, cacheWriteTokens: null, reasoningTokens: 0, model: "gpt-4.1-mini-2025-04-14" };

/** A Responses API body; `text` is the raw output text (so partial or non-JSON text can be sent). */
function responsesBody(text: string, extra: Record<string, unknown> = {}) {
  return {
    id: "resp_test", object: "response", created_at: 1_760_000_000, status: "completed", model: "gpt-4.1-mini-2025-04-14",
    output: [{ id: "msg_test", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }],
    usage: USAGE,
    ...extra,
  };
}

function providerReturning(body: unknown) {
  const sent: Array<Record<string, unknown>> = [];
  const fetch = jest.fn(async (_url: unknown, init: unknown) => {
    sent.push(JSON.parse((init as RequestInit).body as string) as Record<string, unknown>);
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  return { provider: new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }), sent, fetch: fetch as unknown as jest.Mock };
}
const providerWithPayload = (payload: unknown) => providerReturning(responsesBody(JSON.stringify(payload)));

type Call = (provider: OpenAIProvider) => Promise<{ success: boolean; data?: unknown; failureKind?: string; failureCode?: string; errors?: string[]; usage?: unknown }>;

const OPERATIONS: Array<[string, string, number, unknown, Call]> = [
  ["analysis", "policy_analysis", 2_000, validPolicyAnalysisOutput, (p) => p.analyzePolicy(metadata, POLICY_SOURCE_TEXT)],
  ["summary", "policy_summary", 1_500, validSummaryOutput, (p) => p.generateSummary(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["lessons", "lesson_list", 8_000, validLessonListOutput, (p) => p.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["quiz", "quiz_question_list", 4_000, validQuizListOutput, (p) => p.generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["scenarios", "scenario_list", 4_000, validScenarioListOutput, (p) => p.generateScenarios(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["flashcards", "flashcard_list", 6_000, validFlashcardListOutput, (p) => p.generateFlashcards(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["key rules", "key_rule_list", 6_000, validKeyRuleListOutput, (p) => p.generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["grounding", "content_grounding_result", 2_500, validGroundingOutput, (p) => p.validateContentGrounding(metadata, POLICY_SOURCE_TEXT, generatedPayload)],
];

// ---------------------------------------------------------------------------------------------
// A. Output token limits
// ---------------------------------------------------------------------------------------------

describe("per-operation max_output_tokens", () => {
  it.each(OPERATIONS)("%s (%s) sends max_output_tokens %i", async (_name, formatName, limit, payload, call) => {
    const { provider, sent } = providerWithPayload(payload);
    await expect(call(provider)).resolves.toMatchObject({ success: true, usage: REPORTED_USAGE });
    expect(sent).toHaveLength(1);
    const [body] = sent;
    expect(body.max_output_tokens).toBe(limit);
    expect(body.text).toMatchObject({ format: { type: "json_schema", name: formatName, strict: true } });
    // Stage 2A and 2B are intact on the same body.
    expect(body.store).toBe(false);
    expect(typeof body.instructions).toBe("string");
    expect(Array.isArray(body.input)).toBe(true);
    expect(String(body.instructions)).not.toContain(POLICY_SOURCE_TEXT.slice(0, 80));
  });

  it("has exactly the eight approved limits and no default", () => {
    expect(PROVIDER_MAX_OUTPUT_TOKENS).toEqual({
      policy_analysis: 2_000,
      policy_summary: 1_500,
      lesson_list: 8_000,
      quiz_question_list: 4_000,
      scenario_list: 4_000,
      // PROMPT_VERSION 1.8 correction: the only two limits raised (from 3,500).
      flashcard_list: 6_000,
      key_rule_list: 6_000,
      content_grounding_result: 2_500,
    });
    // Every generation format has a distinct entry; nothing shares a single global limit by default.
    const generationFormats = Object.values(PROVIDER_OUTPUT_FORMATS).map((format) => format.name).filter((name) => name !== "risk_insight");
    expect(Object.keys(PROVIDER_MAX_OUTPUT_TOKENS).sort()).toEqual([...generationFormats].sort());
  });

  it.each(["risk_insight", "unknown_format", "", "__proto__", "toString"])("fails closed for a format without an approved limit (%j)", (name) => {
    expect(() => maxOutputTokensFor(name)).toThrow(AiProviderOutputLimitError);
  });

  it("sends nothing for a format without an approved limit (the dormant risk insight)", async () => {
    const { provider, fetch } = providerWithPayload({});
    const result = await provider.generateRiskInsight({
      employeeName: "", campaignName: "Fire Safety", currentProgress: 10, daysRemaining: 2, missedMissions: 0, completionVelocity: 1, riskScore: 90, riskLevel: "CRITICAL",
    });
    expect(result).toMatchObject({ success: false, failureKind: "unknown", errors: ['No approved output token limit for format "risk_insight"; the request was not sent.'] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("cannot be overridden by the job budget's request options", async () => {
    const { provider, sent } = providerWithPayload(validLessonListOutput);
    let clock = 1_000_000;
    provider.setRequestBudget({ deadline: clock + 240_000, now: () => clock });
    await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    clock += 200_000;
    await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(sent.map((body) => body.max_output_tokens)).toEqual([8_000, 8_000]);
  });
});

// ---------------------------------------------------------------------------------------------
// B. Item counts, checked on receipt
// ---------------------------------------------------------------------------------------------

/** `count` items: the fixture's own, then clones with fresh ids (never padded by the provider). */
function listOf<T extends { id: string }>(items: readonly T[], count: number): T[] {
  return Array.from({ length: count }, (_, i) => ({ ...items[i % items.length], id: `${items[i % items.length].id}-n${i + 1}` }));
}

const LISTS: Array<[string, keyof typeof GENERATED_ITEM_COUNT_RANGES, string, readonly { id: string }[], Call]> = [
  ["lessons", "lessons", "lessons", validLessonListOutput.lessons, (p) => p.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["quiz questions", "quizQuestions", "quizQuestions", validQuizListOutput.quizQuestions, (p) => p.generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["scenarios", "scenarios", "scenarios", validScenarioListOutput.scenarios, (p) => p.generateScenarios(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["flashcards", "flashcards", "flashcards", validFlashcardListOutput.flashcards, (p) => p.generateFlashcards(metadata, analysis, POLICY_SOURCE_TEXT)],
  ["key rules", "keyRules", "keyRules", validKeyRuleListOutput.keyRules, (p) => p.generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT)],
];

describe.each(LISTS)("%s count range on receipt", (_label, type, key, items, call) => {
  const { min, max } = GENERATED_ITEM_COUNT_RANGES[type];

  it.each([["exactly the minimum", min], ["exactly the maximum", max]])("accepts %s, unchanged (no truncation or padding)", async (_case, count) => {
    const { provider } = providerWithPayload({ [key]: listOf(items, count) });
    const result = await call(provider);
    expect(result.success).toBe(true);
    expect(result.data).toHaveLength(count);
  });

  it.each([
    ["one below the minimum", { [key]: listOf(items, min - 1) }],
    ["one above the maximum", { [key]: listOf(items, max + 1) }],
    ["an empty collection", { [key]: [] }],
    ["a missing collection", {}],
    ["malformed items", { [key]: Array.from({ length: min }, (_, i) => ({ id: `bad-${i}` })) }],
  ])("rejects %s as unusable content, keeping the billed usage", async (_case, payload) => {
    const { provider } = providerWithPayload(payload);
    const result = await call(provider);
    expect(result).toMatchObject({
      success: false,
      failureKind: "content",
      failureCode: "schema_validation_failed",
      errors: ["OpenAI response did not match the expected structure."],
      usage: REPORTED_USAGE,
    });
    expect(result.data).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// D. Incomplete and unusable responses
// ---------------------------------------------------------------------------------------------

describe("incomplete and unusable responses", () => {
  const validJson = JSON.stringify(validLessonListOutput);
  const cases: Array<[string, unknown, string, string]> = [
    ["max_output_tokens", responsesBody(validJson.slice(0, 200), { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }), "max_output_tokens", "OpenAI response was incomplete (max_output_tokens)."],
    ["content_filter", responsesBody(validJson.slice(0, 200), { status: "incomplete", incomplete_details: { reason: "content_filter" } }), "content_filter", "OpenAI response was incomplete (content_filter)."],
    ["a missing reason", responsesBody(validJson.slice(0, 200), { status: "incomplete", incomplete_details: null }), "unknown_incomplete_reason", "OpenAI response was incomplete (unknown_incomplete_reason)."],
    ["an unknown reason", responsesBody(validJson.slice(0, 200), { status: "incomplete", incomplete_details: { reason: "something_new" } }), "unknown_incomplete_reason", "OpenAI response was incomplete (unknown_incomplete_reason)."],
    ["an incomplete response whose partial text is valid JSON", responsesBody(validJson, { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }), "max_output_tokens", "OpenAI response was incomplete (max_output_tokens)."],
    ["invalid JSON", responsesBody('{"lessons": [{"id": "lesson-1", "title": "Spotting'), "invalid_json", "OpenAI response was not valid JSON."],
    ["an empty response", responsesBody(""), "empty_output", "OpenAI response was empty."],
  ];

  it.each(cases)("%s: fails with a fixed reason code, no content, no model text, usage kept", async (_label, body, code, message) => {
    const { provider } = providerReturning(body);
    const result = await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(result).toEqual({ success: false, data: [], errors: [message], failureKind: "content", failureCode: code, outputDiagnostics: expect.objectContaining({ version: 1, responseStatus: expect.any(String) }), usage: REPORTED_USAGE });
    // The diagnostics never carry model output or policy text.
    expect(JSON.stringify(result)).not.toMatch(/Spotting|lesson-1|Fire hazards include|shift supervisor/);
  });

  it("does not let the SDK retry an incomplete response (one request only)", async () => {
    const { provider, fetch } = providerReturning(responsesBody("{", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }));
    await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
