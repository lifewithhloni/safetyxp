import { describe, expect, it, jest } from "@jest/globals";

/**
 * Invalid-JSON investigation (2026-12-11): structural diagnostics for unusable provider responses.
 *
 * Part 1 tests the pure builder and sanitiser. Part 2 drives the grounding request through the REAL
 * OpenAI SDK (7.4.0) with a fake `fetch`, so `output_text` is assembled by the SDK's own
 * addOutputText exactly as in production. No network, OpenAI or database access.
 */

import {
  buildProviderOutputDiagnostics,
  classifyJsonParseError,
  MAX_DIAGNOSTIC_COUNT,
  MAX_PROVIDER_OUTPUT_DIAGNOSTICS_JSON_LENGTH,
  PROVIDER_OUTPUT_DIAGNOSTICS_VERSION,
  sanitizeProviderOutputDiagnostics,
  type ProviderOutputDiagnostics,
} from "@/services/ai/provider-output-diagnostics";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { aiGeneratedPayloadSchema } from "@/services/ai/ai-schemas";
import type { PolicyDocumentMetadata } from "@/types/ai-content";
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

/** Must never appear in a diagnostic: stands in for generated content and policy text. */
const SENTINEL = "SENTINEL-CONTENT-7731";

function parseErrorOf(text: string): unknown {
  try {
    JSON.parse(text);
  } catch (error) {
    return error;
  }
  throw new Error("expected JSON.parse to fail");
}

const message = (parts: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) =>
  ({ id: "msg", type: "message", role: "assistant", status: "completed", content: parts, ...extra });
const textPart = (text: string) => ({ type: "output_text", text, annotations: [] });

// ---------------------------------------------------------------------------------------------
// Part 1: the pure builder, classifier and sanitiser
// ---------------------------------------------------------------------------------------------

describe("classifyJsonParseError", () => {
  it.each([
    ['{"a":1}{"b":2}', "trailing_content", 7],
    ['{"a":1', "expected_delimiter", 6],
    ["", "unexpected_end", null],
    ['{"a":"x', "unterminated_string", 7],
    ['{"a":"\u0001"}', "bad_control_character", 6],
    ['{"a":"\\q"}', "bad_escape", 7],
    ["{,}", "expected_property_name", 1],
    ['{"a" 1}', "expected_delimiter", 5],
    ["[1 2]", "expected_delimiter", 3],
    [`${SENTINEL}`, "unexpected_token", null],
  ])("classifies %j as %s at %p", (text, category, position) => {
    expect(classifyJsonParseError(parseErrorOf(text))).toEqual({ category, position });
  });

  it("classifies a non-Error or unknown message as other, never echoing it", () => {
    expect(classifyJsonParseError("not an error")).toEqual({ category: "other", position: null });
    expect(classifyJsonParseError(new Error(`${SENTINEL} at position 12`))).toEqual({ category: "other", position: 12 });
  });
});

describe("buildProviderOutputDiagnostics", () => {
  it("describes a valid single-part response", () => {
    const text = '{"ok":true}';
    expect(buildProviderOutputDiagnostics({ status: "completed", output: [message([textPart(text)])], output_text: text })).toEqual({
      version: PROVIDER_OUTPUT_DIAGNOSTICS_VERSION,
      responseStatus: "completed",
      outputStructure: "array",
      outputItemCount: 1,
      messageItemCount: 1,
      incompleteMessageCount: 0,
      commentaryMessageCount: 0,
      textPartCount: 1,
      refusalPartCount: 0,
      textPartsJoined: false,
      individuallyParsableTextPartCount: 1,
      outputTextMatchesTextParts: true,
      outputTextLength: text.length,
      leadingCharacter: "object_open",
      trailingCharacter: "object_close",
    });
  });

  it("records the part boundary when two joined JSON parts fail to parse", () => {
    const a = `{"x":"${SENTINEL}"}`;
    const b = '{"y":2}';
    const diagnostics = buildProviderOutputDiagnostics(
      { status: "completed", output: [message([textPart(a)], { phase: "commentary" }), message([textPart(b)], { phase: "final_answer" })], output_text: a + b },
      parseErrorOf(a + b),
    );
    expect(diagnostics).toMatchObject({
      messageItemCount: 2, commentaryMessageCount: 1, textPartCount: 2, textPartsJoined: true, individuallyParsableTextPartCount: 2,
      jsonParse: { category: "trailing_content", position: a.length, positionAtPartBoundary: true, positionAtEndOfText: false },
    });
  });

  it.each([
    ["null", null],
    ["a string", "text"],
    ["output not an array", { status: "completed", output: "x", output_text: "y" }],
    ["output with non-object items", { status: "weird", output: [null, 5, "s"], output_text: 7 }],
    ["a message whose content is not an array", { output: [{ type: "message", content: "x" }] }],
  ])("never throws on %s", (_label, response) => {
    const diagnostics = buildProviderOutputDiagnostics(response as never);
    expect(sanitizeProviderOutputDiagnostics(diagnostics)).toEqual(diagnostics);
  });

  it("classifies unexpected structures with fixed codes", () => {
    expect(buildProviderOutputDiagnostics({ status: "weird", output: [null, 5], output_text: 7 })).toMatchObject({
      responseStatus: "other", outputStructure: "unexpected", outputItemCount: 2, messageItemCount: 0, outputTextLength: 0, leadingCharacter: "none",
    });
    expect(buildProviderOutputDiagnostics({})).toMatchObject({ responseStatus: "missing", outputStructure: "missing", outputItemCount: 0 });
  });

  it("caps counts", () => {
    const many = Array.from({ length: MAX_DIAGNOSTIC_COUNT + 5 }, () => ({ type: "reasoning" }));
    expect(buildProviderOutputDiagnostics({ output: many }).outputItemCount).toBe(MAX_DIAGNOSTIC_COUNT);
  });
});

describe("sanitizeProviderOutputDiagnostics", () => {
  const valid = buildProviderOutputDiagnostics(
    { status: "completed", output: [message([textPart('{"a":1')])], output_text: '{"a":1' },
    parseErrorOf('{"a":1'),
  );

  it("keeps a valid diagnostic unchanged and small", () => {
    expect(sanitizeProviderOutputDiagnostics(valid)).toEqual(valid);
    expect(JSON.stringify(valid).length).toBeLessThan(MAX_PROVIDER_OUTPUT_DIAGNOSTICS_JSON_LENGTH);
  });

  it("drops unknown fields, including smuggled text", () => {
    const sanitized = sanitizeProviderOutputDiagnostics({ ...valid, outputText: SENTINEL, jsonParse: { ...valid.jsonParse, message: SENTINEL } });
    expect(JSON.stringify(sanitized)).not.toContain(SENTINEL);
    expect(sanitized).toEqual(valid);
  });

  it.each([
    ["a wrong version", { version: 2 }],
    ["an unknown status", { responseStatus: SENTINEL }],
    ["a text count", { textPartCount: "2" }],
    ["a negative length", { outputTextLength: -1 }],
    ["a non-boolean flag", { textPartsJoined: "yes" }],
    ["an unknown JSON error category", { jsonParse: { category: SENTINEL, position: 1, positionAtPartBoundary: false, positionAtEndOfText: false } }],
    ["a fractional position", { jsonParse: { category: "other", position: 1.5, positionAtPartBoundary: false, positionAtEndOfText: false } }],
  ])("rejects %s", (_label, override) => {
    expect(sanitizeProviderOutputDiagnostics({ ...valid, ...override })).toBeNull();
  });

  it("rejects non-objects", () => {
    expect(sanitizeProviderOutputDiagnostics(null)).toBeNull();
    expect(sanitizeProviderOutputDiagnostics("x")).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// Part 2: the grounding request through the real SDK
// ---------------------------------------------------------------------------------------------

const metadata: PolicyDocumentMetadata = {
  id: POLICY_DOCUMENT_ID, name: POLICY_TITLE, type: "pdf", size: 1, uploadedAt: "", pages: 1, source: "test", status: "AI_GENERATED",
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

/** A Responses API body with the given output items. `output_text` is NOT supplied: the SDK builds it. */
function body(output: unknown, extra: Record<string, unknown> = {}) {
  return { id: "resp_test", object: "response", created_at: 1_760_000_000, status: "completed", model: "gpt-6-luna", output, usage: USAGE, ...extra };
}

async function groundWith(responseBody: unknown) {
  const fetch = jest.fn(async () => new Response(JSON.stringify(responseBody), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof globalThis.fetch;
  const provider = new OpenAIProvider("sk-test-not-real", "gpt-6-luna", { fetch });
  const result = await provider.validateContentGrounding(metadata, POLICY_SOURCE_TEXT, generatedPayload);
  return { result, fetch: fetch as unknown as jest.Mock };
}

/** No diagnostic may carry output text, policy text or the sentinel. */
function expectContentFree(diagnostics: ProviderOutputDiagnostics | undefined) {
  const serialised = JSON.stringify(diagnostics ?? null);
  expect(serialised).not.toContain(SENTINEL);
  expect(serialised).not.toContain(POLICY_SOURCE_TEXT.slice(0, 30));
  expect(serialised).not.toMatch(/sourceReferences|issues|grounded"/);
  expect(serialised.length).toBeLessThan(MAX_PROVIDER_OUTPUT_DIAGNOSTICS_JSON_LENGTH);
  if (diagnostics) expect(sanitizeProviderOutputDiagnostics(diagnostics)).toEqual(diagnostics);
}

const groundingJson = JSON.stringify(validGroundingOutput);
const withSentinel = JSON.stringify({ ...validGroundingOutput, issues: [{ message: SENTINEL, severity: "warning", category: "ambiguity" }] });

describe("grounding responses through the real SDK", () => {
  it("1. a valid single-part JSON response succeeds without diagnostics", async () => {
    const { result, fetch } = await groundWith(body([message([textPart(groundingJson)])]));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect(result.outputDiagnostics).toBeUndefined();
  });

  it("2a. multiple output items (a reasoning item, then one message) still succeed", async () => {
    const { result } = await groundWith(body([{ id: "rs", type: "reasoning", summary: [] }, message([textPart(groundingJson)])]));
    expect(result.success).toBe(true);
  });

  // PROMPT_VERSION 1.8 correction: with phase labels (commentary + final_answer) only the final answer
  // is now parsed (openai-provider-final-answer.test.ts). The SDK still joins UNLABELLED messages, so
  // this case is kept with the labels removed.
  it("2b. two unlabelled message items are joined by the SDK into invalid JSON", async () => {
    const { result } = await groundWith(body([
      message([textPart(withSentinel)], { id: "m1" }),
      message([textPart(groundingJson)], { id: "m2" }),
    ]));
    expect(result).toMatchObject({ success: false, failureKind: "content", failureCode: "invalid_json" });
    expect(result.outputDiagnostics).toMatchObject({
      responseStatus: "completed", outputStructure: "array", outputItemCount: 2, messageItemCount: 2, commentaryMessageCount: 0,
      textPartCount: 2, textPartsJoined: true, individuallyParsableTextPartCount: 2, outputTextMatchesTextParts: true,
      outputTextLength: withSentinel.length + groundingJson.length, leadingCharacter: "object_open", trailingCharacter: "object_close",
      jsonParse: { category: "trailing_content", position: withSentinel.length, positionAtPartBoundary: true, positionAtEndOfText: false },
    });
    expectContentFree(result.outputDiagnostics);
  });

  it("3a. multiple text parts in one message are joined with no separator (a split object still parses)", async () => {
    const cut = Math.floor(groundingJson.length / 2);
    const { result } = await groundWith(body([message([textPart(groundingJson.slice(0, cut)), textPart(groundingJson.slice(cut))])]));
    expect(result.success).toBe(true);
  });

  it("3b. two complete JSON text parts in one message fail at the part boundary", async () => {
    const { result } = await groundWith(body([message([textPart(groundingJson), textPart(withSentinel)])]));
    expect(result).toMatchObject({ success: false, failureCode: "invalid_json" });
    expect(result.outputDiagnostics).toMatchObject({
      messageItemCount: 1, textPartCount: 2, textPartsJoined: true, individuallyParsableTextPartCount: 2,
      jsonParse: { category: "trailing_content", position: groundingJson.length, positionAtPartBoundary: true },
    });
    expectContentFree(result.outputDiagnostics);
  });

  it("4. two JSON objects concatenated inside ONE text part are told apart from joined parts", async () => {
    const { result } = await groundWith(body([message([textPart(groundingJson + withSentinel)])]));
    expect(result).toMatchObject({ success: false, failureCode: "invalid_json" });
    expect(result.outputDiagnostics).toMatchObject({
      textPartCount: 1, textPartsJoined: false, individuallyParsableTextPartCount: 0,
      jsonParse: { category: "trailing_content", position: groundingJson.length, positionAtPartBoundary: false, positionAtEndOfText: false },
    });
    expectContentFree(result.outputDiagnostics);
  });

  it("5. truncated JSON in a response marked completed is recorded as ending mid-value", async () => {
    const truncated = withSentinel.slice(0, withSentinel.indexOf(SENTINEL) + 5);
    const { result } = await groundWith(body([message([textPart(truncated)])]));
    expect(result).toMatchObject({ success: false, failureCode: "invalid_json" });
    expect(result.outputDiagnostics).toMatchObject({
      responseStatus: "completed", textPartCount: 1, textPartsJoined: false, individuallyParsableTextPartCount: 0,
      leadingCharacter: "object_open", trailingCharacter: "other",
      jsonParse: { category: "unterminated_string", positionAtPartBoundary: false, positionAtEndOfText: true },
    });
    expectContentFree(result.outputDiagnostics);
  });

  it("5b. an incomplete response is never parsed, and still gets structural diagnostics", async () => {
    const { result } = await groundWith(body([message([textPart('{"issues": [')], { status: "incomplete" })], {
      status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
    }));
    expect(result).toMatchObject({ success: false, failureCode: "max_output_tokens" });
    expect(result.outputDiagnostics).toMatchObject({ responseStatus: "incomplete", incompleteMessageCount: 1, leadingCharacter: "object_open", trailingCharacter: "other" });
    expect(result.outputDiagnostics?.jsonParse).toBeUndefined();
  });

  it.each([
    ["no output items", []],
    ["a message with no parts", [message([])]],
    ["a message with an empty text part", [message([textPart("")])]],
  ])("6. empty output (%s) is empty_output with zeroed text fields", async (_label, output) => {
    const { result } = await groundWith(body(output));
    expect(result).toMatchObject({ success: false, failureCode: "empty_output" });
    expect(result.outputDiagnostics).toMatchObject({ outputTextLength: 0, leadingCharacter: "none", trailingCharacter: "none" });
    expect(result.outputDiagnostics?.jsonParse).toBeUndefined();
  });

  it("6b. a refusal-only message is empty_output (the SDK leaves refusals out of output_text)", async () => {
    const { result } = await groundWith(body([message([{ type: "refusal", refusal: SENTINEL }])]));
    expect(result).toMatchObject({ success: false, failureCode: "empty_output" });
    expect(result.outputDiagnostics).toMatchObject({ messageItemCount: 1, textPartCount: 0, refusalPartCount: 1 });
    expectContentFree(result.outputDiagnostics);
  });

  it("7a. an unexpected structure (not marked object=response) leaves output_text unbuilt: recorded, not trusted", async () => {
    const { result } = await groundWith(body([message([textPart(groundingJson)])], { object: "unexpected" }));
    expect(result).toMatchObject({ success: false, failureCode: "empty_output" });
    expect(result.outputDiagnostics).toMatchObject({ textPartCount: 1, outputTextLength: 0, outputTextMatchesTextParts: false });
  });

  it("7b. a response with no output array makes the SDK itself throw: unclassified, no diagnostics, no crash", async () => {
    const { result } = await groundWith(body(undefined));
    expect(result).toMatchObject({ success: false, failureKind: "unknown" });
    expect(result.outputDiagnostics).toBeUndefined();
    expect(result.failureCode).toBeUndefined();
  });

  it("8. valid JSON that fails the grounding schema is schema_validation_failed, with no JSON parse error", async () => {
    const { result } = await groundWith(body([message([textPart(JSON.stringify({ grounded: true, note: SENTINEL }))])]));
    expect(result).toMatchObject({ success: false, failureKind: "content", failureCode: "schema_validation_failed" });
    expect(result.outputDiagnostics).toMatchObject({ textPartCount: 1, individuallyParsableTextPartCount: 1 });
    expect(result.outputDiagnostics?.jsonParse).toBeUndefined();
    expectContentFree(result.outputDiagnostics);
  });

  it("never copies output text into the error message", async () => {
    const { result } = await groundWith(body([message([textPart(groundingJson + withSentinel)])]));
    expect(JSON.stringify(result.errors)).not.toContain(SENTINEL);
  });
});
