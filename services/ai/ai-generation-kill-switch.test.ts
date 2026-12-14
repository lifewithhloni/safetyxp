import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createAiJobDbFake, type AiJobDbFake, type FakeRow } from "@/test/mocks/ai-job-db-fake";

/**
 * Phase 8 Stage S1: the kill switch in the job service and worker. The real job service and
 * OpenAIProvider run; only `responses.create` and the database are faked (the fake models the
 * claim/advance/complete/fail RPCs of migrations 014-034). No network.
 */

type CreateArgs = { text: { format: { name: string } } };
const mockCreate = jest.fn<(args: CreateArgs, options?: unknown) => Promise<unknown>>();
const mockDb: { current: AiJobDbFake | null } = { current: null };
const mockReportServerError = jest.fn();

jest.mock("openai", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({ responses: { create: (args: CreateArgs, options?: unknown) => mockCreate(args, options) } })),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => mockDb.current!.client.from(table),
    rpc: (name: string, args: Record<string, unknown>) => mockDb.current!.client.rpc(name, args),
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: (...args: unknown[]) => mockReportServerError(...args) }));
jest.mock("@/services/ai/ai-provider-factory", () => {
  const actual = jest.requireActual<typeof import("@/services/ai/ai-provider-factory")>("@/services/ai/ai-provider-factory");
  return { AIProviderConfigurationError: actual.AIProviderConfigurationError, assertAIProviderConfiguration: jest.fn(), getAIProvider: jest.fn() };
});

import { assertAIProviderConfiguration, getAIProvider } from "@/services/ai/ai-provider-factory";
import {
  AI_GENERATION_PAUSED_MESSAGE,
  AI_WORKER_SKIPPED_DISABLED,
  createAiGenerationJob,
  processAiGenerationJob,
  processQueuedAiGenerationJobs,
} from "./ai-job.service";
import { AiGenerationDisabledError } from "./ai-generation-switch";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { MockAIProvider } from "@/services/ai/mock-ai-provider";
import { APIConnectionTimeoutError } from "openai/error";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { POLICY_DOCUMENT_ID, POLICY_SOURCE_TEXT, POLICY_TITLE, VALID_OUTPUT_BY_FORMAT, responsesApiResult } from "@/test/fixtures/openai-provider-responses";

let db: AiJobDbFake;
const enable = () => { process.env.AI_GENERATION_ENABLED = "true"; };
const disable = () => { delete process.env.AI_GENERATION_ENABLED; };

function seedDocument() {
  db.tables.policies.push({ id: "policy-1", company_id: "company-a", title: POLICY_TITLE });
  db.tables.policy_documents.push({ id: POLICY_DOCUMENT_ID, policy_id: "policy-1", company_id: "company-a", ...readyV2Source(POLICY_SOURCE_TEXT) });
}
function seedJob(job: FakeRow = {}) {
  db.tables.ai_generation_jobs.push({
    id: "job-1", company_id: "company-a", policy_id: "policy-1", policy_document_id: POLICY_DOCUMENT_ID, campaign_id: null, created_by: "admin-1",
    status: "QUEUED", attempt_count: 0, lease_expiry_count: 0, claimed_at: null, lease_expires_at: null, next_attempt_at: null,
    generation_requested_at: db.iso(db.now() - 60_000), worker_token: null, created_at: db.iso(db.now() - 60_000),
    ...sourcePinFor(POLICY_SOURCE_TEXT),
    ...job,
  });
}
const job = (id = "job-1") => db.tables.ai_generation_jobs.find((row) => row.id === id)!;
const claimRpcs = () => db.rpcCalls.filter((call) => call.name === "claim_ai_generation_jobs");
const failRpcs = () => db.rpcCalls.filter((call) => call.name === "fail_ai_generation_job");
const okReply = (args: CreateArgs) => responsesApiResult(VALID_OUTPUT_BY_FORMAT[args.text.format.name]);
/** Sum of every daily quota counter: the kill switch must never decrease it. */
const quotaTotal = () => [...db.quotaCounters.values()].reduce((sum, n) => sum + n, 0);
/** Runs `fn` right after the first advance_ai_generation_job RPC, i.e. after the claim was taken over but before the first request. */
function afterFirstAdvance(fn: () => void) {
  const original = db.client.rpc;
  let done = false;
  db.client.rpc = (async (name: string, args: Record<string, unknown>) => {
    const result = await original(name, args);
    if (!done && name === "advance_ai_generation_job") { done = true; fn(); }
    return result;
  }) as typeof db.client.rpc;
}
/** A connection-level failure whose cause is the kill switch: what the SDK reports when the guarded fetch refused its retry. */
const retryRefusedBySwitch = () => Object.assign(new Error("Connection error."), { cause: new AiGenerationDisabledError() });
/** Claims job-1 directly (as the worker does) and returns the worker token. */
async function claim(token = "11111111-1111-4111-8111-111111111111") {
  const result = await db.client.rpc("claim_ai_generation_jobs", { p_worker_token: token, p_batch_size: 1, p_lease_seconds: 600, p_global_daily_attempt_limit: 1000, p_company_daily_attempt_limit: 1000 });
  expect((result.data as { jobs: unknown[] }).jobs.length).toBe(1);
  return token;
}

beforeEach(() => {
  jest.clearAllMocks();
  enable();
  mockCreate.mockReset();
  mockCreate.mockImplementation(async (args) => okReply(args));
  db = createAiJobDbFake();
  mockDb.current = db;
  (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider("sk-test-not-a-real-key", "gpt-test"));
});
afterEach(() => enable());

describe("worker while AI generation is disabled", () => {
  it("claims nothing, creates no provider, and reports a skipped run (not an error)", async () => {
    seedDocument();
    seedJob();
    disable();

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 0, skipped: AI_WORKER_SKIPPED_DISABLED, error: 0, failed: 0 });
    expect(claimRpcs()).toHaveLength(0);
    expect(getAIProvider).not.toHaveBeenCalled();
    // Not even the provider configuration preflight runs (a disabled deployment needs no AI config).
    expect(assertAIProviderConfiguration).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockReportServerError).not.toHaveBeenCalled();
    expect(job()).toMatchObject({ status: "QUEUED", attempt_count: 0, worker_token: null });
  });

  it("stops claiming as soon as the switch goes off during a run", async () => {
    seedDocument();
    seedJob();
    seedJob({ id: "job-2", policy_document_id: "doc-other" });
    // The first job completes; the switch goes off before the second claim.
    mockCreate.mockImplementation(async (args) => {
      if (args.text.format.name === "content_grounding_result") disable();
      return okReply(args);
    });

    const summary = await processQueuedAiGenerationJobs({ now: db.now, maxJobs: 2, claimWindowMs: 10_000_000 });

    expect(summary).toMatchObject({ claimed: 1, completed: 1, skipped: AI_WORKER_SKIPPED_DISABLED });
    expect(claimRpcs()).toHaveLength(1);
    expect(job("job-2")).toMatchObject({ status: "QUEUED", attempt_count: 0 });
  });
});

describe("a pause before any provider request returns the attempt (S2.2B: zero requests)", () => {
  it("disabled after the claim, before the first request: released, no provider, no request", async () => {
    seedDocument();
    seedJob();
    const token = await claim();
    expect(job()).toMatchObject({ status: "ANALYZING", attempt_count: 1, worker_token: token });
    const pinBefore = sourcePinFor(POLICY_SOURCE_TEXT);
    disable();

    const outcome = await processAiGenerationJob({ jobId: "job-1", workerToken: token, now: db.now });

    expect(outcome).toBe("paused");
    expect(getAIProvider).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
    expect(failRpcs()).toHaveLength(0);
    expect(job()).toMatchObject({
      status: "QUEUED", attempt_count: 0, lease_expiry_count: 0, worker_token: null, lease_expires_at: null, next_attempt_at: null,
      last_message: AI_GENERATION_PAUSED_MESSAGE, generation_requested_at: expect.any(String), ...pinBefore,
    });
  });

  it("disabled after the job was taken over, before the first request: attempt returned exactly once, quota and usage unchanged", async () => {
    seedDocument();
    seedJob();
    afterFirstAdvance(disable);

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 1, paused: 1, failed: 0, retry_scheduled: 0 });
    expect(mockCreate).not.toHaveBeenCalled();
    expect(failRpcs()).toHaveLength(0);
    expect(job()).toMatchObject({
      status: "QUEUED", attempt_count: 0, worker_token: null, lease_expires_at: null, next_attempt_at: null,
      generation_requested_at: expect.any(String), ...sourcePinFor(POLICY_SOURCE_TEXT),
    });
    expect(quotaTotal()).toBe(2); // one global + one company reservation, kept
    expect(db.tables.ai_usage_records).toEqual([]);
  });

  it("local-only steps (mock provider: no request leaves the process) do not count as requests", async () => {
    seedDocument();
    seedJob();
    const mock = new MockAIProvider();
    const quiz = mock.generateQuiz.bind(mock);
    // Analysis, summary, objectives and lessons run locally; the switch goes off during the quiz step.
    mock.generateQuiz = async (...args: Parameters<MockAIProvider["generateQuiz"]>) => { const r = await quiz(...args); disable(); return r; };
    (getAIProvider as jest.Mock).mockImplementation(() => mock);

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 1, paused: 1 });
    expect(failRpcs()).toHaveLength(0);
    expect(job()).toMatchObject({ status: "QUEUED", attempt_count: 0, worker_token: null });
  });

  it("repeated pauses before any request never use attempts; the job completes once AI stays enabled", async () => {
    seedDocument();
    seedJob();
    for (let cycle = 0; cycle < 6; cycle += 1) {
      enable();
      afterFirstAdvance(disable);
      const summary = await processQueuedAiGenerationJobs({ now: db.now });
      expect(summary).toMatchObject({ claimed: 1, paused: 1 });
      expect(job()).toMatchObject({ status: "QUEUED", attempt_count: 0, lease_expiry_count: 0 });
    }
    expect(failRpcs()).toHaveLength(0);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(quotaTotal()).toBe(12); // six claims, six global + six company reservations, none refunded

    enable();
    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 1, completed: 1 });
    expect(job()).toMatchObject({ status: "READY_FOR_REVIEW", attempt_count: 1, ...sourcePinFor(POLICY_SOURCE_TEXT) });
    expect(db.tables.generated_content).toHaveLength(9);
  });
});

describe("a pause after a provider request keeps the attempt (S2.2B: one or more requests)", () => {
  it("one request sent, then the switch goes off: attempt kept, re-queued through the owner-checked failure path", async () => {
    seedDocument();
    seedJob();
    mockCreate.mockImplementation(async (args) => {
      disable(); // the switch goes off while the first request is in flight
      return okReply(args);
    });

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 1, paused: 1, failed: 0, retry_scheduled: 0 });
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(failRpcs()).toEqual([expect.objectContaining({ args: expect.objectContaining({ p_retryable: true, p_retry_delay_seconds: 0, p_message: AI_GENERATION_PAUSED_MESSAGE }) })]);
    expect(job()).toMatchObject({
      status: "QUEUED", attempt_count: 1, worker_token: null, lease_expires_at: null, last_message: AI_GENERATION_PAUSED_MESSAGE,
      generation_requested_at: expect.any(String), ...sourcePinFor(POLICY_SOURCE_TEXT),
    });
    expect(Date.parse(String(job().next_attempt_at))).toBeLessThanOrEqual(db.now()); // claimable once re-enabled
    expect(db.tables.generated_content).toEqual([]);
    // The paid request is still recorded, and no quota is refunded.
    expect(db.tables.ai_usage_records).toHaveLength(1);
    expect(quotaTotal()).toBe(2);
  });

  it("several requests sent before the pause: the attempt is kept the same way", async () => {
    seedDocument();
    seedJob();
    mockCreate.mockImplementation(async (args) => {
      if (args.text.format.name === "lesson_list") disable(); // analysis and summary already done
      return okReply(args);
    });

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 1, paused: 1 });
    expect(mockCreate).toHaveBeenCalledTimes(3);
    expect(failRpcs()).toHaveLength(1);
    expect(job()).toMatchObject({ status: "QUEUED", attempt_count: 1, worker_token: null });
    expect(db.tables.ai_usage_records).toHaveLength(1);
    expect(quotaTotal()).toBe(2);
  });

  it("a request that fails while the switch is off is a pause (not a provider failure) and keeps the attempt", async () => {
    seedDocument();
    seedJob();
    mockCreate.mockImplementation(async () => {
      disable();
      throw new Error("transient upstream failure");
    });

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ paused: 1, retry_scheduled: 0, failed: 0 });
    expect(failRpcs()).toHaveLength(1);
    expect(job()).toMatchObject({ status: "QUEUED", attempt_count: 1, last_message: AI_GENERATION_PAUSED_MESSAGE });
  });

  it("a timeout after the request was sent keeps the attempt, also without reported usage", async () => {
    seedDocument();
    seedJob();
    mockCreate.mockImplementation(async () => {
      disable();
      throw new APIConnectionTimeoutError();
    });

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ paused: 1 });
    expect(job()).toMatchObject({ status: "QUEUED", attempt_count: 1 });
    // The sent request is recorded as sent without reported usage; it is still not refundable.
    expect(db.tables.ai_usage_records).toEqual([]); // a failed attempt without reported usage writes no usage row
    expect(quotaTotal()).toBe(2);
  });

  it("an SDK retry refused by the switch after a real send still counts as sent (no usage evidence needed)", async () => {
    seedDocument();
    seedJob();
    // One send reached the provider (this call); the SDK's retry was then refused by the guarded
    // fetch, so the error the provider sees is the switch, and the step returns no usage at all.
    mockCreate.mockImplementation(async () => {
      disable();
      throw retryRefusedBySwitch();
    });

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ paused: 1 });
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(failRpcs()).toHaveLength(1);
    expect(job()).toMatchObject({ status: "QUEUED", attempt_count: 1 });
  });

  it("a provider that throws (instead of returning a failure) after the switch went off is counted as possibly sent", async () => {
    seedDocument();
    seedJob();
    const provider = new MockAIProvider();
    provider.analyzePolicy = async () => { disable(); throw new AiGenerationDisabledError(); };
    (getAIProvider as jest.Mock).mockImplementation(() => provider);

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 1, paused: 1 });
    expect(failRpcs()).toHaveLength(1);
    expect(job()).toMatchObject({ status: "QUEUED", attempt_count: 1 });
  });

  it("repeated pauses after paid requests use the job's attempts: the third fails it (no quota refunded)", async () => {
    seedDocument();
    seedJob();
    for (const expected of [{ status: "QUEUED", attempt_count: 1 }, { status: "QUEUED", attempt_count: 2 }]) {
      enable();
      mockCreate.mockImplementationOnce(async (args) => { disable(); return okReply(args); });
      const summary = await processQueuedAiGenerationJobs({ now: db.now });
      expect(summary).toMatchObject({ claimed: 1, paused: 1 });
      expect(job()).toMatchObject(expected);
    }
    enable();
    mockCreate.mockImplementationOnce(async (args) => { disable(); return okReply(args); });

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 1, paused: 0, failed: 1 });
    expect(job()).toMatchObject({ status: "FAILED", attempt_count: 3 });
    expect(job().last_message).not.toBe(AI_GENERATION_PAUSED_MESSAGE);
    expect(db.tables.audit_logs).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "AI Generation Failed", metadata: expect.objectContaining({ reason: "paused_after_provider_requests_attempts_exhausted" }) }),
    ]));
    expect(db.tables.ai_usage_records).toHaveLength(3);
    expect(quotaTotal()).toBe(6);
  });

  it("genuine provider failures (switch on) keep their existing failure handling and use an attempt", async () => {
    seedDocument();
    seedJob();
    mockCreate.mockImplementation(async () => { throw new Error("upstream failure"); });

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    // The existing classification decides retry vs. failure; the kill switch's pause path is not used.
    expect(summary.paused).toBe(0);
    expect(summary.retry_scheduled + summary.failed).toBe(1);
    expect(failRpcs()).toHaveLength(1);
    expect(job()).toMatchObject({ attempt_count: 1 });
    expect(job().last_message).not.toBe(AI_GENERATION_PAUSED_MESSAGE);
  });
});

describe("lease and ownership protections of the release", () => {
  it("a worker that no longer owns the job releases nothing (stale token)", async () => {
    seedDocument();
    seedJob();
    const token = await claim();
    Object.assign(job(), { worker_token: "22222222-2222-4222-8222-222222222222" }); // lease reclaimed by another worker
    const before = { ...job() };
    disable();

    const outcome = await processAiGenerationJob({ jobId: "job-1", workerToken: token, now: db.now });

    expect(outcome).toBe("lease_lost");
    expect(job()).toEqual(before);
  });

  it("the compare-and-set refuses when the job changed after it was loaded (token or attempt)", async () => {
    seedDocument();
    seedJob();
    const token = await claim();
    mockCreate.mockImplementation(async (args) => {
      // Mid-request: the switch goes off AND another worker takes over the job.
      disable();
      Object.assign(job(), { worker_token: "33333333-3333-4333-8333-333333333333", attempt_count: 2 });
      return okReply(args);
    });
    const before = () => ({ ...job() });

    const outcome = await processAiGenerationJob({ jobId: "job-1", workerToken: token, now: db.now });
    const after = before();

    expect(outcome).toBe("lease_lost");
    expect(after).toMatchObject({ worker_token: "33333333-3333-4333-8333-333333333333", attempt_count: 2, status: "ANALYZING" });
  });

  it.each<[string, Record<string, unknown>]>([
    ["only the token changed (lease taken over, same attempt count)", { worker_token: "44444444-4444-4444-8444-444444444444" }],
    ["only the attempt count changed (same token)", { attempt_count: 2 }],
    ["only the status changed (the job left processing, e.g. cancelled, same token and attempt)", { status: "CANCELLED" }],
  ])("the release compare-and-set (zero requests) refuses when %s", async (_label, change) => {
    seedDocument();
    seedJob();
    const token = await claim();
    // The switch goes off right after the job was taken over, before any request; the job changes at
    // the same moment, so the attempt-returning release compare-and-set itself is what must refuse.
    afterFirstAdvance(() => { disable(); Object.assign(job(), change); });
    const quotaBefore = quotaTotal();

    const outcome = await processAiGenerationJob({ jobId: "job-1", workerToken: token, now: db.now });

    expect(outcome).toBe("lease_lost");
    expect(mockCreate).not.toHaveBeenCalled();
    expect(failRpcs()).toHaveLength(0);
    // Not released: still in progress, token and attempt count exactly as the other party left them.
    if (change.status) expect(job().status).toBe(change.status);
    else expect(["ANALYZING", "GENERATING", "VALIDATING"]).toContain(job().status);
    expect(job()).toMatchObject({ worker_token: change.worker_token ?? token, attempt_count: change.attempt_count ?? 1 });
    expect(quotaTotal()).toBe(quotaBefore);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a newer claim took the job over (new token, next attempt)", { worker_token: "55555555-5555-4555-8555-555555555555", attempt_count: 2 }],
    ["the job left processing (e.g. cancelled)", { status: "CANCELLED" }],
  ])("the attempt-keeping re-queue (after a request) changes nothing when %s", async (_label, change) => {
    seedDocument();
    seedJob();
    const token = await claim();
    mockCreate.mockImplementation(async () => {
      disable();
      Object.assign(job(), change);
      throw new Error("request interrupted");
    });
    const quotaBefore = quotaTotal();

    const outcome = await processAiGenerationJob({ jobId: "job-1", workerToken: token, now: db.now });

    expect(outcome).toBe("lease_lost");
    expect(failRpcs()).toHaveLength(1); // tried through the owner-checked SQL path, which matched nothing
    if (change.status) expect(job().status).toBe(change.status);
    else expect(job()).toMatchObject({ status: "ANALYZING", worker_token: change.worker_token, attempt_count: 2 });
    expect(job().last_message).not.toBe(AI_GENERATION_PAUSED_MESSAGE);
    expect(quotaTotal()).toBe(quotaBefore);
  });

  it("a stale worker cannot re-queue (or fail) a job after a request either", async () => {
    seedDocument();
    seedJob();
    const token = await claim();
    Object.assign(job(), { worker_token: "66666666-6666-4666-8666-666666666666" }); // lease reclaimed by another worker
    const before = { ...job() };
    mockCreate.mockImplementation(async (args) => { disable(); return okReply(args); });

    const outcome = await processAiGenerationJob({ jobId: "job-1", workerToken: token, now: db.now });

    expect(outcome).toBe("lease_lost");
    expect(mockCreate).not.toHaveBeenCalled(); // ownership is checked (advance) before the first request
    expect(job()).toEqual(before);
  });

  it("a re-queue that the database refuses to write leaves the job leased (no attempt or quota change)", async () => {
    seedDocument();
    seedJob();
    const token = await claim();
    mockCreate.mockImplementation(async (args) => { disable(); return okReply(args); });
    db.failures.rpc.fail_ai_generation_job = { message: "connection refused" };

    const outcome = await processAiGenerationJob({ jobId: "job-1", workerToken: token, now: db.now });

    expect(outcome).toBe("error");
    // Still leased by this worker (it had moved on to GENERATING); lease-expiry recovery applies.
    expect(job()).toMatchObject({ status: "GENERATING", attempt_count: 1, worker_token: token });
    expect(quotaTotal()).toBe(2);
    expect(mockReportServerError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ operation: "requeue_paused_job" }));
  });

  it("a released job cannot be released twice (its token is cleared)", async () => {
    seedDocument();
    seedJob();
    const token = await claim();
    disable();
    expect(await processAiGenerationJob({ jobId: "job-1", workerToken: token, now: db.now })).toBe("paused");
    expect(await processAiGenerationJob({ jobId: "job-1", workerToken: token, now: db.now })).toBe("lease_lost");
    expect(job()).toMatchObject({ status: "QUEUED", attempt_count: 0 });
  });

  it("completed and failed jobs are never touched by a disabled run", async () => {
    seedDocument();
    seedJob({ status: "READY_FOR_REVIEW", attempt_count: 1 });
    seedJob({ id: "job-failed", policy_document_id: "doc-x", status: "FAILED", attempt_count: 3 });
    const before = JSON.stringify(db.tables.ai_generation_jobs);
    disable();

    await processQueuedAiGenerationJobs({ now: db.now });

    expect(JSON.stringify(db.tables.ai_generation_jobs)).toBe(before);
  });
});

describe("generation requests and recovery", () => {
  it("a generation request neither creates nor releases a job while disabled", async () => {
    seedDocument();
    seedJob({ generation_requested_at: null });
    const before = JSON.stringify(db.tables);
    disable();

    await expect(createAiGenerationJob({ companyId: "company-a", policyId: "policy-1", policyDocumentId: POLICY_DOCUMENT_ID, createdBy: "admin-1", requestGeneration: true }))
      .rejects.toBeInstanceOf(AiGenerationDisabledError);

    expect(JSON.stringify(db.tables)).toBe(before);
  });

  it("held jobs from upload and extraction retry are still created while disabled (nothing is generated)", async () => {
    seedDocument();
    disable();

    const { status } = await createAiGenerationJob({ companyId: "company-a", policyId: "policy-1", policyDocumentId: POLICY_DOCUMENT_ID, createdBy: "admin-1", requestGeneration: false });

    expect(status).toBe("QUEUED");
    expect(db.tables.ai_generation_jobs).toEqual([expect.objectContaining({ generation_requested_at: null, ...sourcePinFor(POLICY_SOURCE_TEXT) })]);
  });

  it("re-enabling resumes requested work and leaves held jobs held", async () => {
    seedDocument();
    seedJob(); // requested before the shutdown
    db.tables.policy_documents.push({ id: "doc-held", policy_id: "policy-1", company_id: "company-a", ...readyV2Source(POLICY_SOURCE_TEXT) });
    seedJob({ id: "job-held", policy_document_id: "doc-held", generation_requested_at: null });
    disable();
    await processQueuedAiGenerationJobs({ now: db.now });
    expect(job()).toMatchObject({ status: "QUEUED", attempt_count: 0 });

    enable();
    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 1, completed: 1 });
    expect(job()).toMatchObject({ status: "READY_FOR_REVIEW" });
    expect(job("job-held")).toMatchObject({ status: "QUEUED", generation_requested_at: null, attempt_count: 0 });
    // Nothing was created by re-enabling.
    expect(db.tables.ai_generation_jobs).toHaveLength(2);
  });

  it("switching off and on changes no document data", async () => {
    seedDocument();
    seedJob();
    const documentBefore = JSON.stringify(db.tables.policy_documents);
    disable();
    await processQueuedAiGenerationJobs({ now: db.now });
    enable();
    disable();
    await processQueuedAiGenerationJobs({ now: db.now });
    expect(JSON.stringify(db.tables.policy_documents)).toBe(documentBefore);
  });
});
