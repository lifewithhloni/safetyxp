import { describe, expect, it, jest } from "@jest/globals";

/**
 * Request policy of the OpenAI provider, exercised through the REAL OpenAI SDK
 * with a fake `fetch`: no network access, but the SDK's own retry, timeout and
 * response-parsing logic runs exactly as in production.
 */

import {
  OPENAI_MAX_SDK_RETRIES,
  OPENAI_MIN_REQUEST_BUDGET_MS,
  OPENAI_REQUEST_TIMEOUT_MS,
  OPENAI_RETRY_BUDGET_MS,
  OpenAIProvider,
} from "@/services/ai/providers/openai.provider";
import type { PolicyAnalysis, PolicyDocumentMetadata } from "@/types/ai-content";
import {
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  validLessonListOutput,
} from "@/test/fixtures/openai-provider-responses";

const metadata: PolicyDocumentMetadata = {
  id: POLICY_DOCUMENT_ID, name: POLICY_TITLE, type: "pdf", size: 1, uploadedAt: "", pages: 1, source: "test", status: "AI_GENERATED",
};
const analysis: PolicyAnalysis = {
  documentId: POLICY_DOCUMENT_ID, pagesAnalyzed: 1, topics: ["Evacuation"], estimatedReadingTimeMinutes: 5,
  majorSections: [], potentialAmbiguities: [], potentialSafetySensitiveStatements: [], status: "AI_GENERATED",
};

type FakeReply = { status: number; body?: unknown; headers?: Record<string, string> };

/** A fetch stand-in that answers each call with the next reply and records every call. */
function fakeFetch(replies: FakeReply[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = jest.fn(async (url: unknown, init: unknown) => {
    calls.push({ url: String(url), init: init as RequestInit });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    return new Response(JSON.stringify(reply.body ?? { error: { message: `status ${reply.status}` } }), {
      status: reply.status,
      // retry-after-ms keeps the SDK's retry sleep at 1 ms in tests.
      headers: { "content-type": "application/json", "retry-after-ms": "1", ...reply.headers },
    });
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

function responsesBody(payload: unknown, usage: Record<string, unknown> | null = { input_tokens: 1500, output_tokens: 900, total_tokens: 2400 }) {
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
    ...(usage ? { usage: { input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 }, ...usage } } : {}),
  };
}

const errorReply = (status: number, code: string | null = null): FakeReply => ({ status, body: { error: { message: `status ${status}`, type: "error", code } } });

describe("OpenAIProvider — SDK client configuration", () => {
  it("configures a 60 s request timeout and at most one SDK retry", () => {
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test");
    const client = (provider as unknown as { client: { timeout: number; maxRetries: number } }).client;

    expect(OPENAI_REQUEST_TIMEOUT_MS).toBe(60_000);
    expect(OPENAI_MAX_SDK_RETRIES).toBe(1);
    expect(client.timeout).toBe(60_000);
    expect(client.maxRetries).toBe(1);
  });

  it("passes job-budget-bound timeout, retry and abort options with every request", async () => {
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test");
    const create = jest
      .spyOn((provider as unknown as { client: { responses: { create: (...args: unknown[]) => Promise<unknown> } } }).client.responses, "create")
      .mockResolvedValue(responsesBody(validLessonListOutput) as never);
    let clock = 1_000_000;
    provider.setRequestBudget({ deadline: clock + 240_000, now: () => clock });

    await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    const first = create.mock.calls[0][1] as { timeout: number; maxRetries: number; signal: AbortSignal };
    expect(first).toMatchObject({ timeout: 60_000, maxRetries: 1 });
    expect(first.signal).toBeInstanceOf(AbortSignal);

    // Less than two attempts plus the longest retry sleep left: no SDK retry, shorter timeout.
    clock += 240_000 - (OPENAI_RETRY_BUDGET_MS - 1);
    await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(create.mock.calls[1][1]).toMatchObject({ timeout: 60_000, maxRetries: 0 });

    clock = 1_000_000 + 240_000 - 30_000;
    await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(create.mock.calls[2][1]).toMatchObject({ timeout: 30_000, maxRetries: 0 });
  });

  it("does not start a request when less than the minimum budget remains", async () => {
    const { fetch, calls } = fakeFetch([{ status: 200, body: responsesBody(validLessonListOutput) }]);
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });
    provider.setRequestBudget({ deadline: 100_000, now: () => 100_000 - (OPENAI_MIN_REQUEST_BUDGET_MS - 1) });

    const result = await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(calls).toHaveLength(0);
    expect(result).toMatchObject({ success: false, failureKind: "deadline" });
    expect(result.usage).toBeUndefined();
  });
});

describe("OpenAIProvider — retries through the real SDK", () => {
  it("retries a transient 503 at most once (two HTTP attempts in total)", async () => {
    const { fetch, calls } = fakeFetch([errorReply(503)]);
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    const result = await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(calls).toHaveLength(1 + OPENAI_MAX_SDK_RETRIES);
    expect(result).toMatchObject({ success: false, failureKind: "transient" });
  });

  it("retries a 429 rate limit at most once", async () => {
    const { fetch, calls } = fakeFetch([errorReply(429, "rate_limit_exceeded")]);
    const result = await new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }).generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(calls).toHaveLength(2);
    expect(result.failureKind).toBe("transient");
  });

  it("succeeds when the single SDK retry succeeds", async () => {
    const { fetch, calls } = fakeFetch([errorReply(500), { status: 200, body: responsesBody(validLessonListOutput) }]);
    const result = await new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }).generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(calls).toHaveLength(2);
    expect(result.success).toBe(true);
  });

  it.each([
    [400, "invalid_json_schema"],
    [401, "invalid_api_key"],
    [404, "model_not_found"],
    [429, "insufficient_quota"],
  ])("does not retry a %i (%s) and reports it as provider_rejected", async (status, code) => {
    const { fetch, calls } = fakeFetch([errorReply(status, code)]);
    const result = await new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }).generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    // 429 is retried by the SDK itself regardless of code; the job-level classification still refuses another attempt.
    expect(calls).toHaveLength(status === 429 ? 2 : 1);
    expect(result).toMatchObject({ success: false, failureKind: "provider_rejected" });
  });

  it("makes a single HTTP attempt when the remaining budget cannot fit a retry", async () => {
    const { fetch, calls } = fakeFetch([errorReply(503)]);
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });
    provider.setRequestBudget({ deadline: Date.now() + OPENAI_RETRY_BUDGET_MS - 1_000, now: Date.now });

    const result = await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(calls).toHaveLength(1);
    expect(result.failureKind).toBe("transient");
  });

  it("does not retry invalid structured output at the SDK level", async () => {
    const { fetch, calls } = fakeFetch([{ status: 200, body: responsesBody({ lessons: [] }) }]);
    const result = await new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }).generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ success: false, failureKind: "content" });
  });
});

describe("OpenAIProvider — provider-reported usage", () => {
  it("returns the usage and model the API reported", async () => {
    const { fetch } = fakeFetch([{ status: 200, body: responsesBody(validLessonListOutput) }]);
    const result = await new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }).generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result.success).toBe(true);
    expect(result.usage).toEqual({ reported: true, inputTokens: 1500, outputTokens: 900, totalTokens: 2400, cachedInputTokens: 0, cacheWriteTokens: null, reasoningTokens: 0, model: "gpt-4.1-mini-2025-04-14" });
  });

  it("keeps the usage of a billed response whose content was unusable", async () => {
    const { fetch } = fakeFetch([{ status: 200, body: responsesBody({ modules: [] }, { input_tokens: 700, output_tokens: 20, total_tokens: 720 }) }]);
    const result = await new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }).generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result).toMatchObject({ success: false, failureKind: "content" });
    expect(result.usage).toEqual({ reported: true, inputTokens: 700, outputTokens: 20, totalTokens: 720, cachedInputTokens: 0, cacheWriteTokens: null, reasoningTokens: 0, model: "gpt-4.1-mini-2025-04-14" });
  });

  it("reports missing usage as unreported instead of zero", async () => {
    const { fetch } = fakeFetch([{ status: 200, body: responsesBody(validLessonListOutput, null) }]);
    const result = await new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }).generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result.success).toBe(true);
    expect(result.usage).toEqual({ reported: false, model: "gpt-4.1-mini-2025-04-14" });
  });

  it("keeps total tokens null when the API omits them", async () => {
    const { fetch } = fakeFetch([{ status: 200, body: responsesBody(validLessonListOutput, { input_tokens: 10, output_tokens: 5 }) }]);
    const result = await new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }).generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result.usage).toEqual({ reported: true, inputTokens: 10, outputTokens: 5, totalTokens: null, cachedInputTokens: 0, cacheWriteTokens: null, reasoningTokens: 0, model: "gpt-4.1-mini-2025-04-14" });
  });

  // Stage 2D.2: the request was sent, so it is accounted as attempted without usage (never zero usage).
  it("reports a sent request that got no usable response as unreported usage", async () => {
    const { fetch } = fakeFetch([errorReply(503)]);
    const result = await new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }).generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result.usage).toEqual({ reported: false, model: "gpt-test" });
  });
});
