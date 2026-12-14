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
  EXCERPTS,
  PACKAGE_GROUNDING_LOCATION,
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  VALID_OUTPUT_BY_FORMAT,
  quizParaphrasedExcerptOutput,
  responsesApiResult,
  validFlashcardListOutput,
  validGroundingOutput,
  validKeyRuleListOutput,
  validLessonListOutput,
  validQuizListOutput,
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
  const result = await db.client.rpc("claim_ai_generation_jobs", { p_worker_token: token, p_batch_size: 1, p_lease_seconds: 600, p_global_daily_attempt_limit: 1000, p_company_daily_attempt_limit: 1000 });
  expect((result.data as { jobs: unknown[] }).jobs.length).toBe(1);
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

  it("Stage R7: an exhausted billing balance (live 429 shape) fails the job at once: no retry, no requeue, no further attempt or request", async () => {
    const billing = APIError.generate(429, { error: { message: "redacted", type: "insufficient_quota", param: null, code: "credit_balance_exhausted" } }, "429", headers);
    serve({ policy_summary: fail(billing) });
    seed();

    await runUntilSettled(); // five worker passes, advancing past every backoff

    // Terminal on the first attempt: FAILED, not re-queued, no next attempt scheduled.
    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1, next_attempt_at: null, lease_expires_at: null });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    // No further provider request after the rejected one, in this or any later pass.
    expect(requestedFormats()).toEqual(["policy_analysis", "policy_summary"]);
    expect(reportedMessages()).toEqual(['AI provider step "summary" failed (provider_rejected).']);
    expect(auditOf("AI Generation Failed")).toBeDefined();
    // Exactly one claim reserved quota (one global + one company reservation); none afterwards.
    expect([...db.quotaCounters.values()].reduce((sum, n) => sum + n, 0)).toBe(2);
    expect(db.tables.generated_content).toHaveLength(0);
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

// ---------------------------------------------------------------------------
// Stage R9.5: the structured grounding gate (real OpenAIProvider, real worker)
// ---------------------------------------------------------------------------

describe("R9.5 grounding gate", () => {
  const ISSUE_TEXT = "Lesson 2 states a rule that is not in the policy";
  // PROMPT_VERSION 1.6: every grounding issue from the provider carries an allowlisted category; 1.7: and a location.
  const issue = (severity: "warning" | "error", n: number) => ({
    message: `${ISSUE_TEXT} (${severity} ${n})`, severity, category: severity === "error" ? "unsupported_claim" : "illustrative_content",
    location: PACKAGE_GROUNDING_LOCATION,
  });
  /** The expected groundingIssueCategories for issues built with issue(). */
  const categoryCounts = (errors: number, warnings: number) => ({
    version: 1,
    error: errors > 0 ? { unsupported_claim: errors } : {},
    warning: warnings > 0 ? { illustrative_content: warnings } : {},
    uncategorized: { error: 0, warning: 0 },
  });
  const completeCalls = () => db.rpcCalls.filter((call) => call.name === "complete_ai_generation_job");
  const sentryContexts = () => mockReportServerError.mock.calls.map(([, context]) => context as Record<string, unknown>);
  /** Everything a blocked run can have written or reported, as one string (to prove no issue text leaked). */
  const everythingRecorded = () => JSON.stringify({ audit: db.tables.audit_logs, job: jobRow(), sentry: sentryContexts(), rpc: db.rpcCalls });

  it.each([
    ["grounded=false", { grounded: false }, ["NOT_GROUNDED"], "Content grounding validation failed.", { errors: 0, warnings: 0 }],
    // CP6 remediation: verdict and confidence are independent; a confident rejection is still a rejection.
    ["a confident rejection (grounded=false, confidence 0.95)", { grounded: false, confidence: 0.95 }, ["NOT_GROUNDED"], "Content grounding validation failed.", { errors: 0, warnings: 0 }],
    ["confidence below the threshold (0.69)", { confidence: 0.69 }, ["CONFIDENCE_BELOW_THRESHOLD"], "Content grounding validation failed.", { errors: 0, warnings: 0 }],
    ["one error-severity issue", { issues: [issue("error", 1)] }, ["ERROR_ISSUES_PRESENT"], "Content grounding reported error-severity issues.", { errors: 1, warnings: 0 }],
    ["several error-severity issues", { issues: [issue("error", 1), issue("error", 2)] }, ["ERROR_ISSUES_PRESENT"], "Content grounding reported error-severity issues.", { errors: 2, warnings: 0 }],
    ["mixed warning and error issues", { issues: [issue("warning", 1), issue("error", 1)] }, ["ERROR_ISSUES_PRESENT"], "Content grounding reported error-severity issues.", { errors: 1, warnings: 1 }],
  ])("blocks %s: FAILED after one attempt, never completes, persists nothing", async (_label, patch, reasons, message, counts) => {
    serve({ content_grounding_result: { ...validGroundingOutput, ...patch } });
    seed();

    await runUntilSettled();

    // Non-retryable: one attempt, the fail RPC told not to retry, all 8 paid calls of that attempt made.
    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(mockCreate).toHaveBeenCalledTimes(8);
    // completeJob never ran, so nothing reviewable exists.
    expect(completeCalls()).toHaveLength(0);
    expect(db.tables.generated_content).toHaveLength(0);
    expect(reportedMessages()[0]).toContain(message);

    // Diagnostics: reason codes and counts in Sentry and in the failure audit event.
    expect(sentryContexts()[0]).toMatchObject({
      outcome: "grounding_blocked",
      grounding_reasons: reasons.join(","),
      grounding_threshold: 0.70,
      grounding_error_issues: counts.errors,
      grounding_warning_issues: counts.warnings,
      grounding_references: 1,
      grounding_document_id_mismatches: 0,
    });
    expect(auditOf("AI Generation Failed")?.metadata).toMatchObject({
      // CP6 remediation (D1): a grounding block is reported at the grounding stage, not "generation".
      failureStage: "grounding",
      groundingDecision: {
        outcome: "blocked", reasons, threshold: 0.70,
        errorIssueCount: counts.errors, warningIssueCount: counts.warnings, referenceCount: 1, documentIdMismatchCount: 0,
      },
    });
    // PROMPT_VERSION 1.6: issue counts per category and severity, never the messages.
    expect((auditOf("AI Generation Failed")?.metadata as Record<string, unknown> | undefined)?.groundingIssueCategories).toEqual(categoryCounts(counts.errors, counts.warnings));
    // No model-generated issue text anywhere.
    expect(everythingRecorded()).not.toContain(ISSUE_TEXT);
  });

  it("blocks no references with the established message, recording the decision", async () => {
    serve({ content_grounding_result: { ...validGroundingOutput, sourceReferences: [] } });
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(completeCalls()).toHaveLength(0);
    expect(db.tables.generated_content).toHaveLength(0);
    expect(reportedMessages()[0]).toBe("Content grounding returned no source references.");
    expect(auditOf("AI Generation Failed")?.metadata).toMatchObject({ groundingDecision: { outcome: "blocked", reasons: ["NO_REFERENCES"], referenceCount: 0 } });
  });

  it("lets a valid grounded result reach READY_FOR_REVIEW with all nine rows and records the eligible decision", async () => {
    serve();
    seed();

    await runUntilSettled();

    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    expect(completeCalls()).toHaveLength(1);
    expect(db.tables.generated_content).toHaveLength(9);
    expect(auditOf("AI Generation Completed")?.metadata).toMatchObject({
      groundingDecision: { outcome: "eligible", reasons: [], confidence: 0.91, threshold: 0.70, errorIssueCount: 0, warningIssueCount: 0, referenceCount: 1 },
      groundingIssueCategories: categoryCounts(0, 0),
    });
  });

  it("keeps warning-only results eligible and stores their issues with the original severity", async () => {
    serve({ content_grounding_result: { ...validGroundingOutput, issues: [issue("warning", 1), issue("warning", 2)] } });
    seed();

    await runUntilSettled();

    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    const grounding = db.tables.generated_content.find((row) => row.content_type === "grounding") as { content: { data: { issues: Array<{ severity: string }> } } };
    expect(grounding.content.data.issues.map((i) => i.severity)).toEqual(["warning", "warning"]);
    expect(auditOf("AI Generation Completed")?.metadata).toMatchObject({
      groundingDecision: { outcome: "eligible", warningIssueCount: 2, errorIssueCount: 0 },
      groundingIssueCategories: categoryCounts(0, 2),
    });
    expect(JSON.stringify(auditOf("AI Generation Completed")?.metadata)).not.toContain(ISSUE_TEXT);
  });

  it("CP6 remediation: the worker's grounding request contains the generated content but never its pending grounding placeholder", async () => {
    serve();
    seed();

    await runUntilSettled();

    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    const groundingCalls = mockCreate.mock.calls.filter(([args]) => args.text.format.name === "content_grounding_result");
    expect(groundingCalls).toHaveLength(1);
    const input = (groundingCalls[0][0] as unknown as { input: Array<{ content: string }> }).input;
    const block = input.map((message) => message.content).find((content) => content.startsWith("BEGIN GENERATED_CONTENT_JSON "));
    expect(block).toBeDefined();
    const json = JSON.parse(block!.split("\n").slice(1, -1).join("\n")) as Record<string, unknown>;
    // The content under check is all there, with the trusted document id on its references ...
    expect(Object.keys(json).sort()).toEqual(["analysis", "flashcards", "keyRules", "learningObjectives", "lessons", "quizQuestions", "scenarios", "summary"]);
    const lessons = json.lessons as Array<{ sourceReferences: Array<{ sourceDocumentId: string }> }>;
    expect(lessons.length).toBeGreaterThan(0);
    expect(lessons.every((lesson) => lesson.sourceReferences.every((ref) => ref.sourceDocumentId === POLICY_DOCUMENT_ID))).toBe(true);
    // ... and no pre-filled verdict: no grounding key, no grounded flag anywhere in the block.
    expect(json).not.toHaveProperty("grounding");
    expect(block).not.toMatch(/"grounded"\s*:/);
  });

  it("flags a model-supplied document id that differs from the source, without blocking, and persists the trusted id", async () => {
    const [first] = validGroundingOutput.sourceReferences;
    serve({ content_grounding_result: { ...validGroundingOutput, sourceReferences: [{ ...first, sourceDocumentId: "some-other-document" }] } });
    seed();

    await runUntilSettled();

    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    const grounding = db.tables.generated_content.find((row) => row.content_type === "grounding") as { content: { data: { sourceReferences: Array<{ sourceDocumentId: string }> } } };
    expect(grounding.content.data.sourceReferences.map((r) => r.sourceDocumentId)).toEqual([POLICY_DOCUMENT_ID]);
    expect(auditOf("AI Generation Completed")?.metadata).toMatchObject({ groundingDecision: { outcome: "eligible", documentIdMismatchCount: 1 } });
  });
});

// ---------------------------------------------------------------------------
// CP6 diagnostics: which post-grounding validation check failed (codes, sections, indices only)
// ---------------------------------------------------------------------------

describe("CP6 post-grounding validation diagnostics", () => {
  // Synthetic markers planted in generated text: none of them may appear anywhere that is recorded.
  const GENERATED_MARKER = "GENERATED-TEXT-MARKER-7f3a";
  const EMAIL_MARKER = "marker.person@example.test";
  const EXCERPT_MARKER = "EXCERPT-TEXT-MARKER-91c2 fire hazards are passed to whoever is nearest";
  const API_KEY = "sk-test-not-a-real-key";
  const completeCalls = () => db.rpcCalls.filter((call) => call.name === "complete_ai_generation_job");
  const sentryContexts = () => mockReportServerError.mock.calls.map(([, context]) => context as Record<string, unknown>);
  /** Everything a failed run records: audit events, the job row, Sentry tags, RPC calls and usage rows. */
  const everythingRecorded = () => JSON.stringify({ audit: db.tables.audit_logs, job: jobRow(), sentry: sentryContexts(), rpc: db.rpcCalls, usage: usageRows() });
  const failureMetadata = () => auditOf("AI Generation Failed")?.metadata as Record<string, unknown> | undefined;
  const quotaClaims = () => [...db.quotaCounters.values()];

  /** The shared expectations of every post-grounding validation failure. */
  function expectValidationFailure(code: string) {
    // Non-retryable, one attempt, all 8 paid calls made, nothing persisted (unchanged behaviour).
    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1, last_message: "Generation failed. Please retry." });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(mockCreate).toHaveBeenCalledTimes(8);
    expect(completeCalls()).toHaveLength(0);
    expect(db.tables.generated_content).toHaveLength(0);
    // One claim, one daily reservation (global and company).
    expect(quotaClaims()).toEqual([1, 1]);
    const metadata = failureMetadata()!;
    expect(metadata).toMatchObject({
      failureStage: "validation",
      failureCode: code,
      // The gate passed: its eligible decision is now kept (codes and counts only).
      groundingDecision: { outcome: "eligible", reasons: [], threshold: 0.7, errorIssueCount: 0 },
      validationDiagnostics: { version: 1, check: code },
    });
    expect(Object.keys(metadata.groundingDecision as object).sort()).toEqual(
      ["confidence", "documentIdMismatchCount", "errorIssueCount", "outcome", "reasons", "referenceCount", "threshold", "warningIssueCount"]);
    // Sentry receives the same stable code as an allowed tag.
    expect(sentryContexts()[0]).toMatchObject({ error_code: code, outcome: "grounding_eligible" });
    // No generated text, excerpt, policy text or title, e-mail or key in anything recorded.
    const recorded = everythingRecorded();
    for (const secret of [GENERATED_MARKER, EMAIL_MARKER, "EXCERPT-TEXT-MARKER-91c2", POLICY_TITLE, API_KEY, EXCERPTS.scope, EXCERPTS.hazardReporting]) {
      expect(recorded).not.toContain(secret);
    }
    expect(JSON.stringify(metadata.validationDiagnostics).length).toBeLessThan(2_000);
    return metadata.validationDiagnostics as { check: string; failedCount: number; items: unknown[]; truncated: boolean };
  }

  it("V1 package_schema_invalid: records the Zod issue code and the sanitised path only", async () => {
    serve();
    seed();
    // A provider that hands the worker a grounding reference the package schema refuses (an empty excerpt).
    const provider = new OpenAIProvider(API_KEY, "gpt-test");
    const original = provider.validateContentGrounding.bind(provider);
    provider.validateContentGrounding = async (...args) => {
      const result = await original(...args);
      return { ...result, data: { ...result.data, sourceReferences: [...result.data.sourceReferences, { ...result.data.sourceReferences[0], sourceExcerpt: "" }] } };
    };
    (getAIProvider as jest.Mock).mockImplementation(() => provider);

    await runUntilSettled();

    const diagnostics = expectValidationFailure("package_schema_invalid");
    expect(diagnostics).toEqual({
      version: 1, check: "package_schema_invalid", failedCount: 1, truncated: false,
      items: [{ path: ["grounding", "sourceReferences", 1, "sourceExcerpt"], reason: "too_small" }],
    });
    // The worker's message (sent to Sentry, which replaces it) is unchanged.
    expect(reportedMessages()[0]).toMatch(/^Generated content failed schema validation: /);
  });

  it("V2 content_validation_failed: records the check and the count, never the duplicated (generated) title", async () => {
    const title = `Duplicate ${GENERATED_MARKER} ${EMAIL_MARKER}`;
    serve({ lesson_list: { lessons: validLessonListOutput.lessons.map((lesson, index) => (index < 2 ? { ...lesson, title } : lesson)) } });
    seed();

    await runUntilSettled();

    const diagnostics = expectValidationFailure("content_validation_failed");
    expect(diagnostics).toEqual({ version: 1, check: "content_validation_failed", failedCount: 1, items: [], truncated: false });
    expect(reportedMessages()[0]).toBe(`Duplicate lesson title detected at lesson 2: ${title}`);
  });

  it("V3 package_rules_invalid: records the check and the count", async () => {
    const [first, ...rest] = validQuizListOutput.quizQuestions;
    serve({ quiz_question_list: { quizQuestions: [{ ...first, options: [first.options[0], first.correctAnswer, first.options[0], first.options[3]] }, ...rest] } });
    seed();

    await runUntilSettled();

    const diagnostics = expectValidationFailure("package_rules_invalid");
    expect(diagnostics).toEqual({ version: 1, check: "package_rules_invalid", failedCount: 1, items: [], truncated: false });
    expect(reportedMessages()[0]).toBe("Generated package failed validation: Quiz question 1 repeats an answer option.");
  });

  it("V4 source_excerpt_invalid: records every failing item by section, index and reason (multiple items)", async () => {
    // Quiz question 1: a paraphrase that is not in the source. Key rule 2: a verbatim but 7-word passage.
    serve({
      quiz_question_list: { quizQuestions: validQuizListOutput.quizQuestions.map((q, i) => (i === 0 ? { ...q, sourceReference: { ...q.sourceReference, sourceExcerpt: EXCERPT_MARKER } } : q)) },
      key_rule_list: { keyRules: validKeyRuleListOutput.keyRules.map((r, i) => (i === 1 ? { ...r, sourceReference: { ...r.sourceReference, sourceExcerpt: "Fire doors must never be wedged open." } } : r)) },
    });
    seed();

    await runUntilSettled();

    const diagnostics = expectValidationFailure("source_excerpt_invalid");
    expect(diagnostics).toEqual({
      version: 1, check: "source_excerpt_invalid", failedCount: 2, truncated: false,
      items: [
        { section: "quizQuestions", index: 0, reason: "excerpt_not_found" },
        { section: "keyRules", index: 1, reason: "excerpt_too_short" },
      ],
    });
    expect(reportedMessages()[0]).toBe("Source excerpt verification failed: Quiz question 1 source excerpt not found in source document.");
  });

  it("V4 truncates after 10 items, keeping the full count", async () => {
    serve({
      quiz_question_list: quizParaphrasedExcerptOutput,
      flashcard_list: { flashcards: validFlashcardListOutput.flashcards.map((card) => ({ ...card, sourceReference: { ...card.sourceReference, sourceExcerpt: EXCERPT_MARKER } })) },
    });
    seed();

    await runUntilSettled();

    const diagnostics = expectValidationFailure("source_excerpt_invalid");
    expect(diagnostics.failedCount).toBe(1 + validFlashcardListOutput.flashcards.length);
    expect(diagnostics.items).toHaveLength(10);
    expect(diagnostics.truncated).toBe(true);
    expect(diagnostics.items[0]).toEqual({ section: "quizQuestions", index: 0, reason: "excerpt_not_found" });
    expect(diagnostics.items[1]).toEqual({ section: "flashcards", index: 0, reason: "excerpt_not_found" });
  });

  it("V5 key_rule_relevance_failed: records the key rule whose genuine excerpt does not support it", async () => {
    serve({ key_rule_list: { keyRules: validKeyRuleListOutput.keyRules.map((r, i) => (i === 0 ? { ...r, sourceReference: { ...r.sourceReference, sourceExcerpt: EXCERPTS.hotWorkPermit } } : r)) } });
    seed();

    await runUntilSettled();

    const diagnostics = expectValidationFailure("key_rule_relevance_failed");
    expect(diagnostics).toEqual({
      version: 1, check: "key_rule_relevance_failed", failedCount: 1, truncated: false,
      items: [{ section: "keyRules", index: 0, reason: "excerpt_does_not_support_rule" }],
    });
    expect(reportedMessages()[0]).toBe("Source excerpt relevance check failed: Key rule 1 source excerpt does not support the rule.");
  });

  it("V6 grounding_reference_invalid: records each failing grounding reference", async () => {
    const [scope] = validGroundingOutput.sourceReferences;
    serve({ content_grounding_result: { ...validGroundingOutput, sourceReferences: [scope, { ...scope, sourceExcerpt: EXCERPT_MARKER }, { ...scope, sourceExcerpt: "Fire doors must never be wedged open." }] } });
    seed();

    await runUntilSettled();

    const diagnostics = expectValidationFailure("grounding_reference_invalid");
    expect(diagnostics).toEqual({
      version: 1, check: "grounding_reference_invalid", failedCount: 2, truncated: false,
      items: [
        { section: "grounding", index: 1, reason: "excerpt_not_found" },
        { section: "grounding", index: 2, reason: "excerpt_too_short" },
      ],
    });
    expect(reportedMessages()[0]).toBe("Grounding reference verification failed: Grounding reference 2 source excerpt not found in source document.");
  });

  it("a blocked grounding gate is still reported at the grounding stage, with no validation diagnostics", async () => {
    serve({ content_grounding_result: { ...validGroundingOutput, grounded: false } });
    seed();

    await runUntilSettled();

    expect(failureMetadata()).toMatchObject({ failureStage: "grounding", groundingDecision: { outcome: "blocked", reasons: ["NOT_GROUNDED"] } });
    expect(failureMetadata()).not.toHaveProperty("validationDiagnostics");
    expect(failureMetadata()).not.toHaveProperty("failureCode");
  });

  it("a successful run is unchanged: READY_FOR_REVIEW, nine rows, no failure audit and no diagnostics", async () => {
    serve();
    seed();

    await runUntilSettled();

    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    expect(completeCalls()).toHaveLength(1);
    expect(db.tables.generated_content).toHaveLength(9);
    expect(failureMetadata()).toBeUndefined();
    expect(auditOf("AI Generation Completed")?.metadata).not.toHaveProperty("validationDiagnostics");
    expect(quotaClaims()).toEqual([1, 1]);
  });
});

// ---------------------------------------------------------------------------
// PROMPT_VERSION 1.6: trusted document id, grounding issue categories and eligible decisions
// (real OpenAIProvider with a fake client, real worker, fake database)
// ---------------------------------------------------------------------------

describe("PROMPT_VERSION 1.6 grounding", () => {
  // Markers planted in issue messages, excerpts and generated content: none may appear in anything recorded.
  const ISSUE_MARKER = "ISSUE-MESSAGE-MARKER-c41d";
  const EMAIL_MARKER = "issue.person@example.test";
  const EXCERPT_MARKER = "EXCERPT-TEXT-MARKER-5be0 fire hazards are passed to whoever is nearest";
  const OTHER_DOCUMENT_ID = "model-supplied-document-7e21";
  const API_KEY = "sk-test-not-a-real-key";
  const [scope] = validGroundingOutput.sourceReferences;
  const completeCalls = () => db.rpcCalls.filter((call) => call.name === "complete_ai_generation_job");
  const sentryContexts = () => mockReportServerError.mock.calls.map(([, context]) => context as Record<string, unknown>);
  const everythingRecorded = () => JSON.stringify({ audit: db.tables.audit_logs, job: jobRow(), sentry: sentryContexts(), rpc: db.rpcCalls, usage: usageRows() });
  const metadataOf = (action: string) => auditOf(action)?.metadata as Record<string, unknown> | undefined;
  const groundingRequest = () => mockCreate.mock.calls.map(([args]) => args as unknown as { instructions: string; text: { format: { name: string } } })
    .find((args) => args.text.format.name === "content_grounding_result");
  const issue = (severity: "warning" | "error", category: string, n: number) => ({
    message: `${ISSUE_MARKER} ${EMAIL_MARKER} ${EXCERPTS.scope} (${n})`, severity, category, location: PACKAGE_GROUNDING_LOCATION,
  });
  const expectNothingSensitiveRecorded = () => {
    const recorded = everythingRecorded();
    for (const secret of [ISSUE_MARKER, EMAIL_MARKER, "EXCERPT-TEXT-MARKER-5be0", EXCERPTS.scope, POLICY_TITLE, API_KEY]) {
      expect(recorded).not.toContain(secret);
    }
  };

  it("sends the trusted document id, and stores only the trusted id whatever id the model returns", async () => {
    serve({ content_grounding_result: { ...validGroundingOutput, sourceReferences: [{ ...scope, sourceDocumentId: OTHER_DOCUMENT_ID }] } });
    seed();

    await runUntilSettled();

    // The request states the trusted id (the job's pinned policy_document_id) and the rule.
    expect(groundingRequest()!.instructions).toContain(`The trusted document ID is "${POLICY_DOCUMENT_ID}".`);
    expect(groundingRequest()!.instructions).toContain("`sourceDocumentId` in every source reference must equal the trusted document ID supplied by the application.");
    // The model cannot override the identity: the stored references carry the trusted id only.
    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    const grounding = db.tables.generated_content.find((row) => row.content_type === "grounding") as { content: { data: { sourceReferences: Array<{ sourceDocumentId: string }> } } };
    expect(grounding.content.data.sourceReferences.map((ref) => ref.sourceDocumentId)).toEqual([POLICY_DOCUMENT_ID]);
    expect(JSON.stringify(db.tables.generated_content)).not.toContain(OTHER_DOCUMENT_ID);
    // The mismatch is counted for diagnostics only; it never decides anything.
    expect(metadataOf("AI Generation Completed")).toMatchObject({ groundingDecision: { outcome: "eligible", documentIdMismatchCount: 1 } });
  });

  it("blocks a false verdict with zero errors and only warnings as NOT_GROUNDED, even at confidence 0.98, and records its categories", async () => {
    serve({ content_grounding_result: {
      ...validGroundingOutput, grounded: false, confidence: 0.98,
      issues: [issue("warning", "illustrative_content", 1), issue("warning", "illustrative_content", 2), issue("warning", "unverifiable_metadata", 3), issue("warning", "ambiguity", 4)],
    } });
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(completeCalls()).toHaveLength(0);
    expect(db.tables.generated_content).toHaveLength(0);
    expect(metadataOf("AI Generation Failed")).toMatchObject({
      failureStage: "grounding",
      groundingDecision: { outcome: "blocked", reasons: ["NOT_GROUNDED"], confidence: 0.98, errorIssueCount: 0, warningIssueCount: 4 },
      groundingIssueCategories: {
        version: 1, error: {}, warning: { ambiguity: 1, illustrative_content: 2, unverifiable_metadata: 1 }, uncategorized: { error: 0, warning: 0 },
      },
    });
    expectNothingSensitiveRecorded();
  });

  it("records the eligible decision and the issue categories on a post-grounding validation failure, never the issue text", async () => {
    serve({ content_grounding_result: {
      ...validGroundingOutput,
      issues: [issue("warning", "illustrative_content", 1), issue("warning", "unverifiable_metadata", 2)],
      // V6: the grounding call's own second citation is not in the policy text.
      sourceReferences: [scope, { ...scope, sourceExcerpt: EXCERPT_MARKER }],
    } });
    seed();

    await runUntilSettled();

    const metadata = metadataOf("AI Generation Failed")!;
    expect(metadata).toMatchObject({
      failureStage: "validation",
      failureCode: "grounding_reference_invalid",
      groundingDecision: { outcome: "eligible", reasons: [], errorIssueCount: 0, warningIssueCount: 2 },
      groundingIssueCategories: { version: 1, error: {}, warning: { illustrative_content: 1, unverifiable_metadata: 1 }, uncategorized: { error: 0, warning: 0 } },
      validationDiagnostics: { version: 1, check: "grounding_reference_invalid" },
    });
    // Bounded: the grounding diagnostics stay small next to the existing 2 KB validation bound.
    expect(JSON.stringify(metadata.groundingIssueCategories).length).toBeLessThan(512);
    expect(JSON.stringify({ groundingDecision: metadata.groundingDecision, groundingIssueCategories: metadata.groundingIssueCategories }).length).toBeLessThan(1_000);
    expectNothingSensitiveRecorded();
  });

  it("records the eligible decision and the categories on completion, with warnings allowed", async () => {
    serve({ content_grounding_result: { ...validGroundingOutput, confidence: 0.98, issues: [issue("warning", "illustrative_content", 1)] } });
    seed();

    await runUntilSettled();

    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    expect(metadataOf("AI Generation Completed")).toMatchObject({
      groundingDecision: { outcome: "eligible", confidence: 0.98, warningIssueCount: 1, errorIssueCount: 0 },
      groundingIssueCategories: { version: 1, error: {}, warning: { illustrative_content: 1 }, uncategorized: { error: 0, warning: 0 } },
    });
    expect(JSON.stringify(metadataOf("AI Generation Completed"))).not.toContain(ISSUE_MARKER);
    expect(JSON.stringify(metadataOf("AI Generation Completed"))).not.toContain(EMAIL_MARKER);
  });

  it("refuses an unknown category at the provider boundary: nothing completes and the value is never recorded", async () => {
    serve({ content_grounding_result: { ...validGroundingOutput, issues: [issue("warning", "made_up_category_x9", 1)] } });
    seed();

    await runUntilSettled();

    expect(jobRow().status).toBe("FAILED");
    expect(completeCalls()).toHaveLength(0);
    expect(db.tables.generated_content).toHaveLength(0);
    expect(metadataOf("AI Generation Failed")).not.toHaveProperty("groundingIssueCategories");
    expect(everythingRecorded()).not.toContain("made_up_category_x9");
    expectNothingSensitiveRecorded();
  });
});

// ---------------------------------------------------------------------------
// 2026-12-14: provider failure diagnostics in the failure audit (fixed vocabulary only)
// ---------------------------------------------------------------------------

describe("provider failure diagnostics", () => {
  const SECRET_MESSAGE = "Incorrect API key provided: sk-proj-SECRETKEYFRAGMENT. You can find your API key at ...";
  const secretHeaders = new Headers({ "x-request-id": "req_SECRET_REQUEST_ID" });
  const rejection = (status: number, body: Record<string, unknown>) =>
    APIError.generate(status, { error: { message: SECRET_MESSAGE, param: "SECRET_PARAM", ...body } }, SECRET_MESSAGE, secretHeaders);
  const metadataOf = (action: string) => auditOf(action)?.metadata as Record<string, unknown> | undefined;
  const sentryContexts = () => mockReportServerError.mock.calls.map(([, context]) => context as Record<string, unknown>);
  const everythingRecorded = () => JSON.stringify({ audit: db.tables.audit_logs, job: jobRow(), sentry: sentryContexts(), rpc: db.rpcCalls, usage: usageRows() });
  const expectNoProviderText = () => {
    for (const fragment of ["sk-proj", "SECRET", "Incorrect API key", "req_"]) expect(everythingRecorded()).not.toContain(fragment);
  };

  it.each([
    ["an invalid key (401)", rejection(401, { type: "invalid_request_error", code: "invalid_api_key" }),
      { kind: "provider_rejected", errorClass: "http_status", httpStatus: 401, providerErrorType: "invalid_request_error", providerErrorCode: "invalid_api_key" }],
    ["exhausted credit (429, live shape)", rejection(429, { type: "insufficient_quota", code: "credit_balance_exhausted" }),
      { kind: "provider_rejected", errorClass: "http_status", httpStatus: 429, providerErrorType: "insufficient_quota", providerErrorCode: "credit_balance_exhausted" }],
    ["an unknown model (404)", rejection(404, { type: "invalid_request_error", code: "model_not_found" }),
      { kind: "provider_rejected", errorClass: "http_status", httpStatus: 404, providerErrorType: "invalid_request_error", providerErrorCode: "model_not_found" }],
    ["an unlisted rejection code (400)", rejection(400, { type: "invalid_request_error", code: "SECRET_brand_new_code" }),
      { kind: "provider_rejected", errorClass: "http_status", httpStatus: 400, providerErrorType: "invalid_request_error", providerErrorCode: "other" }],
  ])("records which rejection it was for %s on the first request, with nothing else changed", async (_label, error, expected) => {
    serve({ policy_analysis: fail(error) });
    seed();

    await runUntilSettled();

    // Behaviour unchanged: one attempt, not retried, generic job message, first step only, nothing persisted.
    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1, last_message: "Generation failed. Please retry." });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(requestedFormats()).toEqual(["policy_analysis"]);
    expect(reportedMessages()).toEqual(['AI provider step "analysis" failed (provider_rejected).']);
    expect(db.tables.generated_content).toHaveLength(0);
    expect(usageRows()).toHaveLength(0);

    // The audit says which failure it was, from the fixed vocabulary only.
    expect(metadataOf("AI Generation Failed")).toMatchObject({ failureStage: "analysis", providerFailure: expected });
    expect(metadataOf("AI Generation Failed")).not.toHaveProperty("failureCode");
    // Never a Sentry tag, and no provider text anywhere (message, key fragment, request id, param).
    for (const context of sentryContexts()) expect(Object.keys(context).join(",")).not.toMatch(/providerFailure|http|provider_error/i);
    expectNoProviderText();
  });

  it("records the last transient failure when the attempt limit is reached", async () => {
    serve({ quiz_question_list: fail(new APIConnectionTimeoutError()) });
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: AI_JOB_MAX_ATTEMPTS });
    expect(failCalls().map((call) => call.args.p_retryable)).toEqual([true, true, true]);
    expect(metadataOf("AI Generation Failed")).toMatchObject({ failureStage: "generation", providerFailure: { kind: "transient", errorClass: "timeout" } });
    expectNoProviderText();
  });

  it("records no provider failure for a content failure or a validation failure", async () => {
    serve({ lesson_list: { lessons: [{ id: "lesson-1" }] } });
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(metadataOf("AI Generation Failed")).not.toHaveProperty("providerFailure");
  });

  it("records nothing extra on success", async () => {
    serve();
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "READY_FOR_REVIEW" });
    expect(JSON.stringify(db.tables.audit_logs)).not.toContain("providerFailure");
  });
});
