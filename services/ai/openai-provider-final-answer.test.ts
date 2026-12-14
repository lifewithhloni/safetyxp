import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";

/**
 * PROMPT_VERSION 1.8 correction, provider level: phase-labelled responses.
 *
 * A live flashcard response held a "commentary" message (starting with "{") and a cut-off final
 * message. The SDK joins the text of every message into `output_text`, so commentary and answer run
 * together. With phase labels present, only the single "final_answer" message is parsed; everything
 * else fails closed. Unlabelled responses are unchanged.
 *
 * Exercised through the REAL OpenAI SDK (its addOutputText runs) with a fake `fetch`. No network,
 * OpenAI or database access.
 */

import { OpenAIProvider, selectResponseOutputText } from "@/services/ai/providers/openai.provider";
import { sanitizeProviderOutputDiagnostics } from "@/services/ai/provider-output-diagnostics";
import type { PolicyAnalysis, PolicyDocumentMetadata } from "@/types/ai-content";
import {
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  validFlashcardListOutput,
  validKeyRuleListOutput,
} from "@/test/fixtures/openai-provider-responses";

const metadata: PolicyDocumentMetadata = {
  id: POLICY_DOCUMENT_ID, name: POLICY_TITLE, type: "pdf", size: 1, uploadedAt: "", pages: 1, source: "test", status: "AI_GENERATED",
};
const analysis: PolicyAnalysis = {
  documentId: POLICY_DOCUMENT_ID, pagesAnalyzed: 1, topics: ["Evacuation"], estimatedReadingTimeMinutes: 5,
  majorSections: [], potentialAmbiguities: [], potentialSafetySensitiveStatements: [], status: "AI_GENERATED",
};

const USAGE = { input_tokens: 1500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 900, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2400 };
const REPORTED_USAGE = { reported: true, inputTokens: 1500, outputTokens: 900, totalTokens: 2400, cachedInputTokens: 0, cacheWriteTokens: null, reasoningTokens: 0, model: "gpt-6-luna" };

/** Commentary text that is itself valid JSON of the right shape: it must still never be used. */
const SENTINEL = "COMMENTARY-SENTINEL-4419";
const commentaryDraft = JSON.stringify({
  flashcards: validFlashcardListOutput.flashcards.map((card) => ({ ...card, front: `${SENTINEL} ${card.front}`, back: `${SENTINEL} draft` })),
});
const finalJson = JSON.stringify(validFlashcardListOutput);

type Part = { text: string } | { refusal: string };
type Message = { parts: Part[]; phase?: string | null; status?: string };

function message(m: Message, index: number) {
  return {
    id: `msg_${index}`, type: "message", role: "assistant", status: m.status ?? "completed",
    ...(m.phase !== undefined ? { phase: m.phase } : {}),
    content: m.parts.map((part) => ("text" in part ? { type: "output_text", text: part.text, annotations: [] } : { type: "refusal", refusal: part.refusal })),
  };
}

/** A Responses API body; no `output_text`: the real SDK builds it by joining every message's text. */
function body(messages: Message[], extra: Record<string, unknown> = {}) {
  return {
    id: "resp_test", object: "response", created_at: 1_760_000_000, status: "completed", model: "gpt-6-luna",
    output: messages.map(message), usage: USAGE, ...extra,
  };
}

function providerReturning(responseBody: unknown) {
  const sent: Array<Record<string, unknown>> = [];
  const fetch = jest.fn(async (_url: unknown, init: unknown) => {
    sent.push(JSON.parse((init as RequestInit).body as string) as Record<string, unknown>);
    return new Response(JSON.stringify(responseBody), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  return { provider: new OpenAIProvider("sk-test-not-real", "gpt-6-luna", { fetch }), sent, fetch: fetch as unknown as jest.Mock };
}

const flashcards = (b: unknown) => providerReturning(b).provider.generateFlashcards(metadata, analysis, POLICY_SOURCE_TEXT);

const consoleSpies: Array<ReturnType<typeof jest.spyOn>> = [];
beforeEach(() => {
  for (const method of ["log", "info", "warn", "error", "debug"] as const) consoleSpies.push(jest.spyOn(console, method).mockImplementation(() => undefined));
});
afterEach(() => {
  // Nothing the provider did may have logged the commentary (or any model text).
  for (const spy of consoleSpies.splice(0)) {
    expect(JSON.stringify(spy.mock.calls)).not.toContain(SENTINEL);
    spy.mockRestore();
  }
});

describe("selectResponseOutputText (pure)", () => {
  it("unlabelled: output_text exactly as given (unchanged behaviour)", () => {
    expect(selectResponseOutputText({ output: [message({ parts: [{ text: "a" }] }, 0)], output_text: "a" })).toEqual({ kind: "unlabelled", text: "a" });
    expect(selectResponseOutputText({ output_text: "legacy" })).toEqual({ kind: "unlabelled", text: "legacy" });
    expect(selectResponseOutputText({})).toEqual({ kind: "unlabelled", text: undefined });
    // phase null on every message is "no label".
    expect(selectResponseOutputText({ output: [message({ parts: [{ text: "a" }], phase: null }, 0)], output_text: "a" })).toMatchObject({ kind: "unlabelled" });
  });

  it("labelled: the final answer is found by its label, whatever its position", () => {
    const commentary = message({ parts: [{ text: "C" }], phase: "commentary" }, 0);
    const final = message({ parts: [{ text: "F1" }, { text: "F2" }], phase: "final_answer" }, 1);
    for (const output of [[commentary, final], [final, commentary]]) {
      expect(selectResponseOutputText({ output, output_text: "ignored" })).toEqual({ kind: "final_answer", text: "F1F2", message: final });
    }
  });

  it.each([
    ["no final answer", [{ parts: [{ text: "C" }], phase: "commentary" }], "empty_output"],
    ["two final answers", [{ parts: [{ text: "{}" }], phase: "final_answer" }, { parts: [{ text: "{}" }], phase: "final_answer" }], "schema_validation_failed"],
    ["an incomplete final answer", [{ parts: [{ text: "{}" }], phase: "final_answer", status: "incomplete" }], "unknown_incomplete_reason"],
    ["an in-progress final answer", [{ parts: [{ text: "{}" }], phase: "final_answer", status: "in_progress" }], "unknown_incomplete_reason"],
  ] as Array<[string, Message[], string]>)("labelled: rejects %s (fails closed)", (_label, messages, code) => {
    expect(selectResponseOutputText({ output: messages.map(message), output_text: "x" })).toEqual({ kind: "rejected", code });
  });
});

describe("phase-labelled responses: only the single final answer is parsed", () => {
  it.each([
    ["commentary JSON first, then the final answer", [{ parts: [{ text: commentaryDraft }], phase: "commentary" }, { parts: [{ text: finalJson }], phase: "final_answer" }]],
    ["the final answer first, then commentary JSON", [{ parts: [{ text: finalJson }], phase: "final_answer" }, { parts: [{ text: commentaryDraft }], phase: "commentary" }]],
    ["prose commentary and an unknown-phase message beside the final answer", [
      { parts: [{ text: `${SENTINEL}: drafting the cards now.` }], phase: "commentary" },
      { parts: [{ text: commentaryDraft }], phase: "something_new" },
      { parts: [{ text: finalJson }], phase: "final_answer" },
    ]],
    ["an unlabelled message beside the final answer", [{ parts: [{ text: commentaryDraft }] }, { parts: [{ text: finalJson }], phase: "final_answer" }]],
  ] as Array<[string, Message[]]>)("%s: success with the final answer's cards only", async (_label, messages) => {
    const result = await flashcards(body(messages));
    expect(result.success).toBe(true);
    expect(result.usage).toEqual(REPORTED_USAGE);
    expect(result.data.map((card) => card.front)).toEqual(validFlashcardListOutput.flashcards.map((card) => card.front));
    // The commentary never reaches the payload.
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
  });

  it("key rules (the other raised limit) are selected the same way", async () => {
    const { provider } = providerReturning(body([
      { parts: [{ text: JSON.stringify({ keyRules: validKeyRuleListOutput.keyRules.map((r) => ({ ...r, rule: SENTINEL })) }) }], phase: "commentary" },
      { parts: [{ text: JSON.stringify(validKeyRuleListOutput) }], phase: "final_answer" },
    ]));
    const result = await provider.generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(result.success).toBe(true);
    expect(result.data.map((rule) => rule.rule)).toEqual(validKeyRuleListOutput.keyRules.map((rule) => rule.rule));
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
  });
});

describe("phase-labelled responses that fail closed", () => {
  const cases: Array<[string, Message[], string, string]> = [
    ["zero final answers (commentary only, even though it is valid JSON)", [{ parts: [{ text: finalJson }], phase: "commentary" }], "empty_output", "OpenAI response was empty."],
    ["multiple final answers (each valid on its own)", [{ parts: [{ text: finalJson }], phase: "final_answer" }, { parts: [{ text: finalJson }], phase: "final_answer" }], "schema_validation_failed", "OpenAI response did not match the expected structure."],
    ["an empty final answer", [{ parts: [{ text: commentaryDraft }], phase: "commentary" }, { parts: [{ text: "" }], phase: "final_answer" }], "empty_output", "OpenAI response was empty."],
    ["a final answer that is only a refusal", [{ parts: [{ text: commentaryDraft }], phase: "commentary" }, { parts: [{ refusal: "I can't help with that." }], phase: "final_answer" }], "empty_output", "OpenAI response was empty."],
    ["an invalid-JSON final answer", [{ parts: [{ text: commentaryDraft }], phase: "commentary" }, { parts: [{ text: finalJson.slice(0, 120) }], phase: "final_answer" }], "invalid_json", "OpenAI response was not valid JSON."],
    ["a final answer that is valid JSON but the wrong shape", [{ parts: [{ text: commentaryDraft }], phase: "commentary" }, { parts: [{ text: JSON.stringify({ flashcards: [] }) }], phase: "final_answer" }], "schema_validation_failed", "OpenAI response did not match the expected structure."],
    ["an incomplete final answer in a 'completed' response", [{ parts: [{ text: commentaryDraft }], phase: "commentary" }, { parts: [{ text: finalJson }], phase: "final_answer", status: "incomplete" }], "unknown_incomplete_reason", "OpenAI response was incomplete (unknown_incomplete_reason)."],
  ];

  it.each(cases)("%s: fixed code, no content, no model text, usage kept, one request", async (_label, messages, code, errorMessage) => {
    const { provider, fetch } = providerReturning(body(messages));
    const result = await provider.generateFlashcards(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(result).toEqual({
      success: false, data: [], errors: [errorMessage], failureKind: "content", failureCode: code,
      outputDiagnostics: expect.objectContaining({ version: 1, responseStatus: "completed" }), usage: REPORTED_USAGE,
    });
    // Classified as content: the SDK does not retry and the worker treats it as non-retryable.
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sanitizeProviderOutputDiagnostics(result.outputDiagnostics)).toEqual(result.outputDiagnostics);
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
    expect(JSON.stringify(result)).not.toContain(validFlashcardListOutput.flashcards[0].front);
  });

  it("invalid final-answer JSON: the parse failure is located within the final answer, not the joined text", async () => {
    const truncated = finalJson.slice(0, 120);
    const result = await flashcards(body([{ parts: [{ text: commentaryDraft }], phase: "commentary" }, { parts: [{ text: truncated }], phase: "final_answer" }]));
    expect(result.outputDiagnostics).toMatchObject({
      // The whole response's structure, unchanged.
      messageItemCount: 2, commentaryMessageCount: 1, textPartCount: 2, textPartsJoined: true, outputTextLength: commentaryDraft.length + truncated.length,
      // The parse of the final answer alone: it ends mid-value, at the end of the parsed text.
      jsonParse: { positionAtPartBoundary: false, positionAtEndOfText: true },
    });
  });
});

describe("incomplete responses are rejected before any message is selected or parsed", () => {
  it("the live flashcard case: commentary starting with '{' plus a cut-off final message", async () => {
    const result = await flashcards(body(
      [{ parts: [{ text: commentaryDraft.slice(0, 900) }], phase: "commentary" }, { parts: [{ text: finalJson.slice(0, 700) }], phase: "final_answer", status: "incomplete" }],
      { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
    ));
    expect(result).toMatchObject({ success: false, data: [], failureKind: "content", failureCode: "max_output_tokens", usage: REPORTED_USAGE });
    expect(result.outputDiagnostics).toEqual({
      version: 1, responseStatus: "incomplete", outputStructure: "array", outputItemCount: 2, messageItemCount: 2,
      incompleteMessageCount: 1, commentaryMessageCount: 1, textPartCount: 2, refusalPartCount: 0, textPartsJoined: true,
      individuallyParsableTextPartCount: 0, outputTextMatchesTextParts: true, outputTextLength: 1_600,
      leadingCharacter: "object_open", trailingCharacter: "other",
    });
  });

  it("an incomplete response whose final answer is complete, valid JSON is still rejected unparsed", async () => {
    const result = await flashcards(body(
      [{ parts: [{ text: commentaryDraft }], phase: "commentary" }, { parts: [{ text: finalJson }], phase: "final_answer" }],
      { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
    ));
    expect(result).toMatchObject({ success: false, data: [], failureCode: "max_output_tokens", usage: REPORTED_USAGE });
    // Never parsed: no JSON parse diagnostic exists.
    expect(result.outputDiagnostics).not.toHaveProperty("jsonParse");
  });
});

describe("unlabelled responses: behaviour unchanged", () => {
  it("one unlabelled message: parsed from output_text as before", async () => {
    const result = await flashcards(body([{ parts: [{ text: finalJson }] }]));
    expect(result).toMatchObject({ success: true, usage: REPORTED_USAGE });
    expect(result.data).toHaveLength(validFlashcardListOutput.flashcards.length);
  });

  it("two unlabelled messages are still joined by the SDK and rejected as invalid JSON at the part boundary", async () => {
    const result = await flashcards(body([{ parts: [{ text: finalJson }] }, { parts: [{ text: finalJson }] }]));
    expect(result).toMatchObject({ success: false, failureCode: "invalid_json", usage: REPORTED_USAGE });
    expect(result.outputDiagnostics).toMatchObject({
      commentaryMessageCount: 0, textPartsJoined: true, individuallyParsableTextPartCount: 2,
      jsonParse: { category: "trailing_content", position: finalJson.length, positionAtPartBoundary: true, positionAtEndOfText: false },
    });
  });

  it("messages whose phase is null are unlabelled: the joined text is used, as before", async () => {
    const result = await flashcards(body([{ parts: [{ text: finalJson }], phase: null }, { parts: [{ text: finalJson }], phase: null }]));
    expect(result).toMatchObject({ success: false, failureCode: "invalid_json" });
  });
});
