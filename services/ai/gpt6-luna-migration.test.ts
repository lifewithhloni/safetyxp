import { afterEach, describe, expect, it, jest } from "@jest/globals";

/**
 * GPT-4.1 mini -> GPT-6 Luna migration (2026-12-07): the model-compatibility guarantees in one place.
 *
 * Driven through the REAL OpenAI SDK with a fake `fetch` (as openai-provider-store.test.ts): the
 * assertions read the JSON body the SDK serialised. No network, OpenAI, database or API credits.
 */

import { getAIProvider } from "@/services/ai/ai-provider-factory";
import { costColumnsFor } from "@/services/ai/ai-usage.service";
import {
  GPT_6_LUNA_MODEL,
  OpenAIProvider,
  PROVIDER_MAX_OUTPUT_TOKENS,
  PROVIDER_OUTPUT_FORMATS,
  buildStrictTextFormat,
  toOutboundJsonSchema,
} from "@/services/ai/providers/openai.provider";
import type { PolicyAnalysis, PolicyDocumentMetadata } from "@/types/ai-content";
import { POLICY_DOCUMENT_ID, POLICY_SOURCE_TEXT, POLICY_TITLE, validSummaryOutput } from "@/test/fixtures/openai-provider-responses";

const metadata: PolicyDocumentMetadata = {
  id: POLICY_DOCUMENT_ID, name: POLICY_TITLE, type: "pdf", size: 1, uploadedAt: "", pages: 1, source: "test", status: "AI_GENERATED",
};
const analysis: PolicyAnalysis = {
  documentId: POLICY_DOCUMENT_ID, pagesAnalyzed: 1, topics: ["Evacuation"], estimatedReadingTimeMinutes: 5,
  majorSections: [], potentialAmbiguities: [], potentialSafetySensitiveStatements: [], status: "AI_GENERATED",
};

const ORIGINAL_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

/** A Responses API reply as GPT-6 Luna reports it: its own model name and the full usage details. */
function lunaResponse(payload: unknown) {
  return {
    id: "resp_luna", object: "response", created_at: 1_765_000_000, status: "completed", model: "gpt-6-luna",
    output: [{ id: "msg_luna", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: JSON.stringify(payload), annotations: [] }] }],
    usage: {
      input_tokens: 2000, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 600, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2600,
    },
  };
}

function fakeFetch(payload: unknown) {
  const bodies: Array<Record<string, unknown>> = [];
  const fetch = jest.fn(async (_url: unknown, init: unknown) => {
    bodies.push(JSON.parse((init as RequestInit).body as string) as Record<string, unknown>);
    return new Response(JSON.stringify(lunaResponse(payload)), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, bodies };
}

/** Every key used anywhere in a JSON Schema (recursively). */
function schemaKeys(node: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(node)) node.forEach((item) => schemaKeys(item, keys));
  else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      keys.add(key);
      schemaKeys(value, keys);
    }
  }
  return keys;
}

describe("the model: gpt-6-luna", () => {
  it("is the fallback for direct construction when OPENAI_MODEL is unset, and is sent with reasoning effort none", async () => {
    delete process.env.OPENAI_MODEL;
    const { fetch, bodies } = fakeFetch(validSummaryOutput);
    const result = await new OpenAIProvider("sk-test-not-real", undefined, { fetch }).generateSummary(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(result.success).toBe(true);
    expect(GPT_6_LUNA_MODEL).toBe("gpt-6-luna");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ model: "gpt-6-luna", reasoning: { effort: "none" }, store: false, max_output_tokens: PROVIDER_MAX_OUTPUT_TOKENS.policy_summary });
  });

  it("an explicit OPENAI_MODEL still wins over the fallback (no reasoning field for other models)", async () => {
    process.env.OPENAI_MODEL = "gpt-test";
    const { fetch, bodies } = fakeFetch(validSummaryOutput);
    await new OpenAIProvider("sk-test-not-real", undefined, { fetch }).generateSummary(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(bodies[0].model).toBe("gpt-test");
    expect(bodies[0]).not.toHaveProperty("reasoning");
  });

  it("the factory still requires OPENAI_MODEL in production and builds a gpt-6-luna provider from it", () => {
    process.env = { ...ORIGINAL_ENV, NODE_ENV: "production", AI_PROVIDER: "openai", OPENAI_API_KEY: "sk-test-not-real", AI_GENERATION_ENABLED: "true" };
    delete process.env.OPENAI_MODEL;
    expect(() => getAIProvider()).toThrow(/OPENAI_MODEL/);
    process.env.OPENAI_MODEL = "gpt-6-luna";
    const provider = getAIProvider();
    expect(provider).toBeInstanceOf(OpenAIProvider);
    expect((provider as unknown as { model: string }).model).toBe("gpt-6-luna");
  });
});

describe("structured output compatibility", () => {
  it.each(Object.entries(PROVIDER_OUTPUT_FORMATS))("%s: the schema sent to OpenAI has no minLength and stays strict", (_key, format) => {
    const outbound = toOutboundJsonSchema(buildStrictTextFormat(format).schema);
    expect(schemaKeys(outbound).has("minLength")).toBe(false);
    expect(JSON.stringify(outbound)).toContain('"additionalProperties":false');
  });

  it("local Zod validation still refuses what minLength used to forbid (an empty required string)", () => {
    expect(PROVIDER_OUTPUT_FORMATS.summary.received.safeParse(validSummaryOutput).success).toBe(true);
    expect(PROVIDER_OUTPUT_FORMATS.summary.received.safeParse({ ...validSummaryOutput, shortSummary: "" }).success).toBe(false);
  });
});

describe("usage tracking and cost attribution with gpt-6-luna", () => {
  it("keeps every reported usage detail, labelled with the model the API reported", async () => {
    const { fetch } = fakeFetch(validSummaryOutput);
    const result = await new OpenAIProvider("sk-test-not-real", GPT_6_LUNA_MODEL, { fetch }).generateSummary(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(result.usage).toEqual({
      reported: true, inputTokens: 2000, outputTokens: 600, totalTokens: 2600,
      cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, model: "gpt-6-luna",
    });
  });

  it("is recorded unpriced (never an invented cost) until a verified gpt-6-luna rate is approved", () => {
    expect(costColumnsFor({ model: "gpt-6-luna", tokenSource: "provider_reported", inputTokens: 2000, outputTokens: 600, cachedInputTokens: 0, cacheWriteTokens: 0 }))
      .toMatchObject({ estimatedCost: null, costBasis: "unpriced", costQualifier: "unknown_model" });
  });
});
