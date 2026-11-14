import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { APIConnectionTimeoutError, APIError, APIUserAbortError } from "openai/error";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";

/**
 * C2 failure economics: which worker failures are retried, how many paid
 * provider calls an attempt can make, and how provider usage is recorded.
 * The real OpenAIProvider and worker run against fixtures; only the HTTP client
 * (`responses.create`) and the database are faked. No network access.
 */

type CreateArgs = { text: { format: { name: string } } };
const mockCreate = jest.fn<(args: CreateArgs, options?: unknown) => Promise<unknown>>();
const mockDb: { current: AiJobDbFake | null } = { current: null };
const mockReportServerError = jest.fn();

jest.mock("openai", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    responses: { create: (args: CreateArgs, options?: unknown) => mockCreate(args, options) },
  })),
}));

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => mockDb.current!.client.from(table),
    rpc: (name: string, args: Record<string, unknown>) => mockDb.current!.client.rpc(name, args),
  },
}));

jest.mock("@/lib/security/sentry-server", () => ({
  reportServerError: (...args: unknown[]) => mockReportServerError(...args),
}));

jest.mock("@/services/ai/ai-provider-factory", () => {
  const actual = jest.requireActual<typeof import("@/services/ai/ai-provider-factory")>("@/services/ai/ai-provider-factory");
  return {
    AIProviderConfigurationError: actual.AIProviderConfigurationError,
    assertAIProviderConfiguration: jest.fn(),
    getAIProvider: jest.fn(),
  };
});

import { getAIProvider } from "@/services/ai/ai-provider-factory";
import {
  AI_JOB_MAX_ATTEMPTS,
  AI_JOB_MIN_PROVIDER_CALL_BUDGET_MS,
  processAiGenerationJob,
  processQueuedAiGenerationJobs,
} from "./ai-job.service";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { MockAIProvider } from "@/services/ai/mock-ai-provider";
import {
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  VALID_OUTPUT_BY_FORMAT,
  quizParaphrasedExcerptOutput,
  responsesApiResult,
  validGroundingOutput,
  validLessonListOutput,
} from "@/test/fixtures/openai-provider-responses";

const PIPELINE = [
  "policy_analysis", "policy_summary", "lesson_list", "quiz_question_list",
  "scenario_list", "flashcard_list", "key_rule_list", "content_grounding_result",
];
const FIXTURE_USAGE = { input: 1200, output: 800, total: 2000 }; // per call, see responsesApiResult
const WORKER_TOKEN = "11111111-1111-4111-8111-111111111111";
const headers = new Headers();

let db: AiJobDbFake;

type Override = unknown | ((attempt: number) => unknown);
type Overrides = Record<string, Override>;
const THROW = Symbol("throw");
/** Fixture override that makes the call reject with `error`. */
const fail = (error: unknown) => ({ [THROW]: error });

/** Answers each request with the fixture for its output format, or an override (payload, rejection, or a raw response). */
function serve(overrides: Overrides = {}, raw: Record<string, (payload: unknown) => unknown> = {}) {
  const attempts: Record<string, number> = {};
  mockCreate.mockImplementation(async (args) => {
    const name = args.text.format.name;
    attempts[name] = (attempts[name] ?? 0) + 1;
    let payload: unknown = name in overrides ? overrides[name] : VALID_OUTPUT_BY_FORMAT[name];
    if (typeof payload === "function") payload = (payload as (attempt: number) => unknown)(attempts[name]);
    if (payload && typeof payload === "object" && THROW in payload) throw (payload as Record<symbol, unknown>)[THROW];
    return raw[name] ? raw[name](payload) : responsesApiResult(payload);
  });
}

const requestedFormats = () => mockCreate.mock.calls.map(([args]) => args.text.format.name);

function seed(job: Record<string, unknown> = {}) {
  db.tables.policies.push({ id: "policy-1", company_id: "company-a", title: POLICY_TITLE });
  db.tables.policy_documents.push({ id: POLICY_DOCUMENT_ID, policy_id: "policy-1", company_id: "company-a", ...readyV2Source(POLICY_SOURCE_TEXT) });
  db.tables.ai_generation_jobs.push({
    // Stage 2E.3: created for this document's current source.
    ...sourcePinFor(POLICY_SOURCE_TEXT),
    id: "job-1",
    company_id: "company-a",
    policy_id: "policy-1",
    policy_document_id: POLICY_DOCUMENT_ID,
    campaign_id: null,
    created_by: "admin-1",
    status: "QUEUED",
    attempt_count: 0,
    claimed_at: null,
    lease_expires_at: null,
    next_attempt_at: null,
    generation_requested_at: db.iso(db.now() - 60_000),
    worker_token: null,
    created_at: db.iso(db.now() - 60_000),
    ...job,
  });
}

async function claim(token = WORKER_TOKEN) {
  const result = await db.client.rpc("claim_ai_generation_jobs", { p_worker_token: token, p_batch_size: 1, p_lease_seconds: 600 });
  expect((result.data as unknown[]).length).toBe(1);
  return token;
}

/** Runs cron passes until the job leaves the queue, advancing past every backoff. */
async function runUntilSettled() {
  for (let pass = 0; pass < AI_JOB_MAX_ATTEMPTS + 2; pass += 1) {
    await processQueuedAiGenerationJobs({ now: db.now });
    db.advanceClock(60 * 60_000);
  }
}

const jobRow = () => db.tables.ai_generation_jobs.find((row) => row.id === "job-1")!;
const failCalls = () => db.rpcCalls.filter((call) => call.name === "fail_ai_generation_job");
const reportedMessages = () => mockReportServerError.mock.calls.map(([error]) => (error instanceof Error ? error.message : String(error)));
const usageRows = () => db.tables.ai_usage_records;
const auditOf = (action: string) => db.tables.audit_logs.find((row) => row.action === action);

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockReset();
  db = createAiJobDbFake();
  mockDb.current = db;
  (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider("sk-test-not-a-real-key", "gpt-test"));
});

// ---------------------------------------------------------------------------
// Non-retryable content failures: one attempt, no full paid re-run
// ---------------------------------------------------------------------------

describe("content failures are not retried", () => {
  it.each([
    ["invalid structured output (schema)", { lesson_list: { lessons: [{ id: "lesson-1" }] } }, 'AI provider step "lessons" failed (content).', 3],
    ["output that is not JSON", { lesson_list: undefined }, 'AI provider step "lessons" failed (content).', 3],
    // Stage 2C: a list below its approved range is rejected on receipt, at its own step (3 calls, not 8).
    ["insufficient generated content", { lesson_list: { lessons: validLessonListOutput.lessons.slice(0, 1) } }, 'AI provider step "lessons" failed (content).', 3],
    ["a grounding check that rejects the content", { content_grounding_result: { ...validGroundingOutput, grounded: false } }, "Content grounding validation failed.", 8],
    ["a grounding confidence below the threshold", { content_grounding_result: { ...validGroundingOutput, confidence: 0.4 } }, "Content grounding validation failed.", 8],
    ["source excerpt verification", { quiz_question_list: quizParaphrasedExcerptOutput }, "Source excerpt verification failed", 8],
  ])("fails permanently after one attempt for %s", async (_label, overrides, message, callsInAttempt) => {
    const raw: Record<string, (payload: unknown) => unknown> = "lesson_list" in overrides && overrides.lesson_list === undefined
      ? { lesson_list: () => responsesApiResult(null, '{"lessons": [') }
      : {};
    serve(overrides as Overrides, raw);
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(mockCreate).toHaveBeenCalledTimes(callsInAttempt);
    expect(db.tables.generated_content).toHaveLength(0);
    expect(reportedMessages()[0]).toContain(message);
  });

  it("stops at the first failed step instead of paying for the remaining calls", async () => {
    serve({ lesson_list: { lessons: [] } });
    seed();

    await processQueuedAiGenerationJobs({ now: db.now });

    expect(requestedFormats()).toEqual(["policy_analysis", "policy_summary", "lesson_list"]);
  });

  it.each([
    ["a 400 bad request", APIError.generate(400, { error: { code: "invalid_json_schema" } }, "400 invalid schema", headers)],
    ["a 401 authentication error", APIError.generate(401, { error: { code: "invalid_api_key" } }, "401", headers)],
    ["a 429 with exhausted quota", APIError.generate(429, { error: { code: "insufficient_quota" } }, "429 quota", headers)],
  ])("does not retry %s", async (_label, error) => {
    serve({ policy_summary: fail(error) });
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(reportedMessages()).toEqual(['AI provider step "summary" failed (provider_rejected).']);
  });

  it("treats a request aborted at the job deadline as a time-budget failure", async () => {
    serve({ scenario_list: fail(new APIUserAbortError()) });
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1, last_message: expect.stringContaining("time budget") });
    expect(failCalls()[0].args.p_retryable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Transient failures: retried within the job attempt limit only
// ---------------------------------------------------------------------------

describe("transient provider failures", () => {
  it.each([
    ["a 429 rate limit", () => APIError.generate(429, { error: { code: "rate_limit_exceeded" } }, "429", headers)],
    ["a 503 service error", () => APIError.generate(503, { error: {} }, "503", headers)],
    ["a request timeout", () => new APIConnectionTimeoutError()],
  ])("re-queues %s and stops after the attempt limit", async (_label, makeError) => {
    serve({ quiz_question_list: fail(makeError()) });
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: AI_JOB_MAX_ATTEMPTS });
    expect(failCalls().map((call) => call.args.p_retryable)).toEqual([true, true, true]);
    // Each attempt stops at the failing step: 4 requests per attempt, never more than the limit allows.
    expect(mockCreate).toHaveBeenCalledTimes(AI_JOB_MAX_ATTEMPTS * 4);
    expect(db.tables.generated_content).toHaveLength(0);

    // Nothing is claimed again once the limit is reached.
    mockCreate.mockClear();
    db.advanceClock(24 * 60 * 60_000);
    expect(await processQueuedAiGenerationJobs({ now: db.now })).toMatchObject({ claimed: 0 });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("retries a failed grounding request (a provider outage, not a content verdict)", async () => {
    serve({ content_grounding_result: fail(APIError.generate(502, { error: {} }, "502", headers)) });
    seed();

    await processQueuedAiGenerationJobs({ now: db.now });

    expect(jobRow()).toMatchObject({ status: "QUEUED", attempt_count: 1 });
    expect(failCalls()[0].args.p_retryable).toBe(true);
  });

  it("completes on a later attempt without creating duplicate content rows", async () => {
    serve({ flashcard_list: (attempt: number) => (attempt === 1 ? fail(APIError.generate(500, { error: {} }, "500", headers)) : VALID_OUTPUT_BY_FORMAT.flashcard_list) });
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "READY_FOR_REVIEW", attempt_count: 2 });
    expect(db.tables.generated_content).toHaveLength(9);
    expect(new Set(db.tables.generated_content.map((row) => row.content_type)).size).toBe(9);
    expect(db.tables.generated_content.every((row) => row.job_id === "job-1")).toBe(true);
  });

  it("stops without writing when the lease was taken over during a failing attempt", async () => {
    const newOwner = "99999999-9999-4999-8999-999999999999";
    serve({
      quiz_question_list: () => {
        Object.assign(jobRow(), { worker_token: newOwner });
        return fail(APIError.generate(503, { error: {} }, "503", headers));
      },
    });
    seed();
    const token = await claim();

    expect(await processAiGenerationJob({ jobId: "job-1", workerToken: token, now: db.now })).toBe("lease_lost");
    expect(jobRow()).toMatchObject({ worker_token: newOwner, status: "GENERATING", attempt_count: 1 });
    expect(db.tables.generated_content).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Time budget
// ---------------------------------------------------------------------------

describe("job time budget", () => {
  it("hands the job deadline to the provider so every request is bounded by it", async () => {
    serve();
    seed();
    const token = await claim();
    const deadline = db.now() + 240_000;

    await processAiGenerationJob({ jobId: "job-1", workerToken: token, deadline, now: db.now });

    for (const [, options] of mockCreate.mock.calls) {
      expect(options).toMatchObject({ timeout: 60_000, maxRetries: expect.any(Number), signal: expect.any(AbortSignal) });
    }
  });

  it("does not start another paid request when too little budget remains", async () => {
    seed();
    const token = await claim();
    const deadline = db.now() + 240_000;
    serve({
      policy_analysis: () => {
        db.advanceClock(240_000 - AI_JOB_MIN_PROVIDER_CALL_BUDGET_MS + 1);
        return VALID_OUTPUT_BY_FORMAT.policy_analysis;
      },
    });

    const outcome = await processAiGenerationJob({ jobId: "job-1", workerToken: token, deadline, now: db.now });

    expect(outcome).toBe("failed");
    expect(requestedFormats()).toEqual(["policy_analysis"]);
    expect(jobRow()).toMatchObject({ status: "FAILED", last_message: expect.stringContaining("time budget") });
    expect(failCalls()[0].args.p_retryable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Usage recording
// ---------------------------------------------------------------------------

describe("provider usage", () => {
  it("records the provider-reported usage and model of every request in a completed job", async () => {
    serve();
    seed();

    await processQueuedAiGenerationJobs({ now: db.now });

    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    expect(usageRows()).toHaveLength(1);
    expect(usageRows()[0]).toMatchObject({
      company_id: "company-a",
      user_id: "admin-1",
      policy_id: "policy-1",
      operation: "generate_content:provider_reported",
      model: "gpt-4.1-mini-2025-04-14",
      input_tokens: PIPELINE.length * FIXTURE_USAGE.input,
      output_tokens: PIPELINE.length * FIXTURE_USAGE.output,
    });
    expect(auditOf("AI Generation Completed")).toMatchObject({
      entity_id: "job-1",
      metadata: {
        usage: {
          source: "provider_reported",
          inputTokens: PIPELINE.length * FIXTURE_USAGE.input,
          outputTokens: PIPELINE.length * FIXTURE_USAGE.output,
          totalTokens: PIPELINE.length * FIXTURE_USAGE.total,
          model: "gpt-4.1-mini-2025-04-14",
          providerCalls: PIPELINE.length,
          reportedCalls: PIPELINE.length,
        },
      },
    });
  });

  it("labels usage as partial, and counts only what was reported, when a response omits usage", async () => {
    serve({}, { content_grounding_result: (payload) => ({ ...responsesApiResult(payload), usage: undefined }) });
    seed();

    await processQueuedAiGenerationJobs({ now: db.now });

    expect(usageRows()[0]).toMatchObject({
      operation: "generate_content:partially_reported",
      input_tokens: (PIPELINE.length - 1) * FIXTURE_USAGE.input,
      output_tokens: (PIPELINE.length - 1) * FIXTURE_USAGE.output,
    });
    expect((auditOf("AI Generation Completed")?.metadata as { usage: unknown }).usage).toMatchObject({
      source: "partially_reported", totalTokens: null, providerCalls: PIPELINE.length, reportedCalls: PIPELINE.length - 1,
    });
  });

  it("labels the legacy estimate as estimated when no response reported usage", async () => {
    const withoutUsage = (payload: unknown) => ({ ...responsesApiResult(payload), usage: undefined });
    serve({}, Object.fromEntries(PIPELINE.map((name) => [name, withoutUsage])));
    seed();

    await processQueuedAiGenerationJobs({ now: db.now });

    const row = usageRows()[0];
    expect(row.operation).toBe("generate_content:estimated");
    expect(row.input_tokens).toBe(Math.ceil(POLICY_SOURCE_TEXT.length / 4));
    expect(row.input_tokens).not.toBe(PIPELINE.length * FIXTURE_USAGE.input);
    expect((auditOf("AI Generation Completed")?.metadata as { usage: unknown }).usage).toMatchObject({
      source: "estimated", totalTokens: null, providerCalls: PIPELINE.length, reportedCalls: 0,
    });
  });

  it("records the reported usage of a failed attempt, including the billed call whose output was rejected", async () => {
    serve({ lesson_list: { lessons: [] } });
    seed();

    await runUntilSettled();

    expect(usageRows()).toHaveLength(1);
    expect(usageRows()[0]).toMatchObject({
      operation: "generate_content_failed:provider_reported",
      input_tokens: 3 * FIXTURE_USAGE.input,
      output_tokens: 3 * FIXTURE_USAGE.output,
    });
    expect((auditOf("AI Generation Failed")?.metadata as { usage: unknown }).usage).toMatchObject({ source: "provider_reported", providerCalls: 3 });
  });

  // Stage 2D.2: the failed quiz request was sent, so each attempt is partially reported (and unpriced),
  // never a complete-looking provider_reported row; its known tokens are kept.
  it("records each retried attempt separately, as partially reported when a sent request got no response", async () => {
    serve({ quiz_question_list: fail(APIError.generate(503, { error: {} }, "503", headers)) });
    seed();

    await runUntilSettled();

    expect(usageRows()).toHaveLength(AI_JOB_MAX_ATTEMPTS);
    for (const row of usageRows()) {
      expect(row).toMatchObject({ operation: "generate_content_failed:partially_reported", input_tokens: 3 * FIXTURE_USAGE.input, cost_basis: "unpriced", cost_qualifier: "incomplete_usage" });
    }
  });

  it("writes no usage row for a failed attempt whose provider reported nothing", async () => {
    const withoutUsage = (payload: unknown) => ({ ...responsesApiResult(payload), usage: undefined });
    serve({ lesson_list: { lessons: [] } }, Object.fromEntries(PIPELINE.map((name) => [name, withoutUsage])));
    seed();

    await runUntilSettled();

    expect(jobRow().status).toBe("FAILED");
    expect(usageRows()).toHaveLength(0);
  });

  it("labels mock-provider usage as estimated and attributes it to the mock", async () => {
    (getAIProvider as jest.Mock).mockImplementation(() => new MockAIProvider());
    seed();

    await processQueuedAiGenerationJobs({ now: db.now });

    expect(usageRows()).toHaveLength(1);
    expect(usageRows()[0]).toMatchObject({ operation: "generate_content:estimated", model: "mock" });
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
