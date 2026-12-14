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
import { APIError, RateLimitError } from "openai/error";
import {
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  validLessonListOutput,
  validQuizListOutput,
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

    // Stage R7.1: a billing-exhaustion 429 is no longer retried by the SDK either (x-should-retry: false).
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ success: false, failureKind: "provider_rejected" });
  });

  it("Stage R7: the live billing-exhaustion 429 body (type insufficient_quota, code credit_balance_exhausted) is provider_rejected through the real SDK", async () => {
    const live: FakeReply = { status: 429, body: { error: { message: "redacted", type: "insufficient_quota", param: null, code: "credit_balance_exhausted" } } };
    const { fetch, calls } = fakeFetch([live]);
    const result = await new OpenAIProvider("sk-test-not-real", "gpt-6-luna", { fetch }).generateSummary(metadata, analysis, POLICY_SOURCE_TEXT);

    // Stage R7.1: the SDK no longer retries a confirmed billing 429: exactly one send.
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ success: false, failureKind: "provider_rejected" });
  });

  it("Stage R7: a billing 429 under a budget without SDK retries is one send and provider_rejected", async () => {
    const live: FakeReply = { status: 429, body: { error: { message: "redacted", type: "insufficient_quota", param: null, code: "credit_balance_exhausted" } } };
    const { fetch, calls } = fakeFetch([live]);
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-6-luna", { fetch });
    provider.setRequestBudget({ deadline: Date.now() + OPENAI_RETRY_BUDGET_MS - 1_000, now: Date.now });

    const result = await provider.generateSummary(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(calls).toHaveLength(1);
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

describe("Stage R7.1: the SDK does not retry a confirmed billing-exhaustion 429", () => {
  const billingReply = (error: Record<string, unknown>): FakeReply => ({
    status: 429,
    body: { error: { message: "You exceeded your current quota.", param: null, ...error } },
    headers: { "x-request-id": "req_billing_test" },
  });

  it.each([
    ["the live response shape (type insufficient_quota, code credit_balance_exhausted)", { type: "insufficient_quota", code: "credit_balance_exhausted" }],
    ["type insufficient_quota only", { type: "insufficient_quota", code: null }],
    ["code credit_balance_exhausted only", { type: null, code: "credit_balance_exhausted" }],
    ["code insufficient_quota only (older shape)", { type: null, code: "insufficient_quota" }],
  ])("%s: exactly one send, provider_rejected, no fabricated usage", async (_label, error) => {
    const { fetch, calls } = fakeFetch([billingReply(error), { status: 200, body: responsesBody(validLessonListOutput) }]);
    const result = await new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }).generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ success: false, failureKind: "provider_rejected" });
    // Sent without reported usage: no token counts are invented.
    expect(result.usage).toEqual({ reported: false, model: "gpt-test" });
  });

  it.each([
    ["an ordinary request rate limit", { status: 429, body: { error: { message: "Rate limit reached", type: "requests", code: "rate_limit_exceeded" } } }],
    ["an ordinary token rate limit", { status: 429, body: { error: { message: "Rate limit reached", type: "tokens", code: "rate_limit_exceeded" } } }],
    ["a 429 without an error type or code", { status: 429, body: { error: { message: "Too many requests" } } }],
    ["a 429 whose body is not JSON", { status: 429, body: undefined, raw: "<html>Too Many Requests</html>" }],
    ["a 500 server error", { status: 500, body: { error: { message: "server error", type: "server_error", code: null } } }],
  ])("%s keeps the existing single SDK retry (two sends)", async (_label, reply) => {
    const calls: unknown[] = [];
    const fetch = jest.fn(async () => {
      calls.push(1);
      const r = reply as { status: number; body?: unknown; raw?: string };
      return new Response(r.raw ?? JSON.stringify(r.body), { status: r.status, headers: { "content-type": r.raw ? "text/html" : "application/json", "retry-after-ms": "1" } });
    }) as unknown as typeof globalThis.fetch;
    const result = await new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }).generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(calls).toHaveLength(2);
    expect(result).toMatchObject({ success: false, failureKind: "transient" });
  });

  it("a network failure keeps the existing single SDK retry (two sends)", async () => {
    let calls = 0;
    const fetch = (async () => { calls += 1; throw new TypeError("fetch failed"); }) as unknown as typeof globalThis.fetch;
    const result = await new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch }).generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(calls).toBe(2);
    expect(result).toMatchObject({ success: false, failureKind: "transient", usage: { reported: false } });
  });

  it("preserves the original 429 status, error body and headers in the SDK's error (only x-should-retry is added)", async () => {
    const original = { message: "You exceeded your current quota.", type: "insufficient_quota", param: null, code: "credit_balance_exhausted" };
    const { fetch, calls } = fakeFetch([{ status: 429, body: { error: original }, headers: { "x-request-id": "req_billing_test" } }]);
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });
    const client = (provider as unknown as { client: { responses: { create: (body: unknown) => Promise<unknown> } } }).client;

    const error = await client.responses.create({ model: "gpt-test", input: "x" }).then(() => null, (e: unknown) => e);

    expect(calls).toHaveLength(1);
    expect(error).toBeInstanceOf(RateLimitError);
    const apiError = error as APIError;
    expect(apiError.status).toBe(429);
    expect(apiError.error).toEqual(original);
    expect(apiError).toMatchObject({ type: "insufficient_quota", code: "credit_balance_exhausted", param: null, requestID: "req_billing_test" });
    expect(apiError.message).toBe(`429 ${original.message}`);
    expect(apiError.headers?.get("content-type")).toBe("application/json");
    expect(apiError.headers?.get("x-should-retry")).toBe("false");
  });

  it("concurrent requests keep their own retry behaviour: billing is not retried, a rate limit is", async () => {
    const sends: Record<string, number> = {};
    const fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      const format = (JSON.parse(String(init?.body)) as { text: { format: { name: string } } }).text.format.name;
      sends[format] = (sends[format] ?? 0) + 1;
      const headers = { "content-type": "application/json", "retry-after-ms": "1" };
      if (format === "lesson_list") {
        return new Response(JSON.stringify({ error: { message: "quota", type: "insufficient_quota", code: "credit_balance_exhausted" } }), { status: 429, headers });
      }
      if (sends[format] === 1) {
        return new Response(JSON.stringify({ error: { message: "rate", type: "requests", code: "rate_limit_exceeded" } }), { status: 429, headers });
      }
      return new Response(JSON.stringify(responsesBody(validQuizListOutput)), { status: 200, headers });
    }) as unknown as typeof globalThis.fetch;
    const provider = new OpenAIProvider("sk-test-not-real", "gpt-test", { fetch });

    const [billing, rateLimited] = await Promise.all([
      provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT),
      provider.generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT),
    ]);

    expect(sends).toEqual({ lesson_list: 1, quiz_question_list: 2 });
    expect(billing).toMatchObject({ success: false, failureKind: "provider_rejected" });
    expect(rateLimited).toMatchObject({ success: true });
  });
});
