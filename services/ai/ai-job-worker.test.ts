import { beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { createAiJobDbFake, type AiJobDbFake, type FakeRow } from "@/test/mocks/ai-job-db-fake";
import { MockAIProvider } from "@/services/ai/mock-ai-provider";

const mockDb: { current: AiJobDbFake | null } = { current: null };
const mockReportServerError = jest.fn();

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

import { AIProviderConfigurationError, assertAIProviderConfiguration, getAIProvider } from "@/services/ai/ai-provider-factory";
import {
  AI_JOB_MAX_ATTEMPTS,
  AiJobApprovedPackageError,
  AiJobEnqueueRejectedError,
  createAiGenerationJob,
  processAiGenerationJob,
  processQueuedAiGenerationJobs,
} from "./ai-job.service";

const EXPECTED_CONTENT_TYPES = [
  "analysis", "flashcards", "grounding", "key_rules", "learning_objectives",
  "lessons", "quiz_questions", "scenarios", "summary",
];

let SOURCE_TEXT = "";
let db: AiJobDbFake;
let provider: MockAIProvider;

// The worker verifies every excerpt against the stored document, so build a
// document that contains the mock provider's excerpts.
beforeAll(async () => {
  const mock = new MockAIProvider();
  const meta = { id: "doc-1", name: "Policy", type: "pdf" as const, size: 1, uploadedAt: "", pages: 1, source: "test", status: "AI_GENERATED" as const };
  const analysis = (await mock.analyzePolicy(meta, "x")).data;
  const parts = [
    ...(await mock.generateLessons(meta, analysis, "")).data.map((item) => item.description),
    ...(await mock.generateQuiz(meta, analysis, "")).data.map((item) => item.explanation),
    ...(await mock.generateScenarios(meta, analysis, "")).data.map((item) => item.explanation),
    ...(await mock.generateFlashcards(meta, analysis, "")).data.map((item) => item.back),
    ...(await mock.generateKeyRules(meta, analysis, "")).data.map((item) => item.rule),
  ];
  SOURCE_TEXT = `Fire Safety Policy. ${parts.join(" ")}`;
});

/** The policy and its ready extraction-v2 document only (Stage 2E.3: job creation reads the document). */
function seedDocument() {
  db.tables.policies.push({ id: "policy-1", company_id: "company-a", title: "Fire Safety Policy" });
  db.tables.policy_documents.push({ id: "doc-1", policy_id: "policy-1", company_id: "company-a", ...readyV2Source(SOURCE_TEXT) });
}

function seed(overrides: { job?: FakeRow; policy?: FakeRow; document?: FakeRow; campaign?: FakeRow } = {}) {
  // Replaces any policy and document seedDocument() added, so overrides always apply.
  db.tables.policies = db.tables.policies.filter((row) => row.id !== "policy-1");
  db.tables.policy_documents = db.tables.policy_documents.filter((row) => row.id !== "doc-1");
  db.tables.policies.push({ id: "policy-1", company_id: "company-a", title: "Fire Safety Policy", ...overrides.policy });
  db.tables.policy_documents.push({
    id: "doc-1",
    policy_id: "policy-1",
    company_id: "company-a",
    ...readyV2Source(SOURCE_TEXT),
    ...overrides.document,
  });
  if (overrides.campaign) {
    db.tables.campaigns.push({ id: "campaign-1", company_id: "company-a", policy_id: null, ...overrides.campaign });
  }
  db.tables.ai_generation_jobs.push({
    id: "job-1",
    company_id: "company-a",
    policy_id: "policy-1",
    policy_document_id: "doc-1",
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
    // Stage 2E.3: created for the document's current source.
    ...sourcePinFor(SOURCE_TEXT),
    ...overrides.job,
  });
}

const jobRow = () => db.tables.ai_generation_jobs.find((row) => row.id === "job-1")!;

/** Claims the seeded job directly so tests can drive processAiGenerationJob with a known token. */
async function claim(token = "11111111-1111-4111-8111-111111111111") {
  const result = await db.client.rpc("claim_ai_generation_jobs", { p_worker_token: token, p_batch_size: 1, p_lease_seconds: 600, p_global_daily_attempt_limit: 1000, p_company_daily_attempt_limit: 1000 });
  expect((result.data as { jobs: unknown[] }).jobs.length).toBe(1);
  return token;
}

function failingProvider() {
  const failing = new MockAIProvider();
  failing.generateSummary = jest.fn(async () => ({ success: false, data: {} as never, errors: ["provider unavailable"] }));
  return failing;
}

beforeEach(() => {
  jest.clearAllMocks();
  db = createAiJobDbFake();
  mockDb.current = db;
  provider = new MockAIProvider();
  (getAIProvider as jest.Mock).mockImplementation(() => provider);
});

describe("processQueuedAiGenerationJobs — claiming and persistence", () => {
  it("claims a queued job and persists all nine content types linked to the job", async () => {
    seed();

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 1, completed: 1, failed: 0, retry_scheduled: 0 });
    expect(jobRow()).toMatchObject({ status: "READY_FOR_REVIEW", attempt_count: 1, lease_expires_at: null });

    const rows = db.tables.generated_content;
    expect(rows.map((row) => row.content_type).sort()).toEqual(EXPECTED_CONTENT_TYPES);
    for (const row of rows) {
      expect(row).toMatchObject({
        job_id: "job-1",
        company_id: "company-a",
        policy_id: "policy-1",
        source_document_id: "doc-1",
        created_by: "admin-1",
        status: "UNDER_REVIEW",
      });
    }

    expect(db.tables.ai_usage_records).toHaveLength(1);
    expect(db.tables.audit_logs.map((row) => row.action)).toEqual(["AI Generation Completed"]);
  });

  it("stops when the queue is empty and respects the per-run job limit", async () => {
    expect(await processQueuedAiGenerationJobs({ now: db.now })).toMatchObject({ claimed: 0 });

    seed();
    db.tables.ai_generation_jobs.push({ ...jobRow(), id: "job-2", status: "QUEUED", worker_token: null, attempt_count: 0 });
    const summary = await processQueuedAiGenerationJobs({ maxJobs: 1, now: db.now });

    expect(summary.claimed).toBe(1);
    expect(db.tables.ai_generation_jobs.filter((row) => row.status === "QUEUED")).toHaveLength(1);
  });

  it("does not claim new jobs once the claim window has elapsed", async () => {
    seed();
    let calls = 0;
    const summary = await processQueuedAiGenerationJobs({ claimWindowMs: 1_000, now: () => (calls++ === 0 ? 0 : 5_000) });

    expect(summary.claimed).toBe(0);
    expect(db.rpcCalls).toHaveLength(0);
  });

  it("uses the stored document text, not anything supplied by the API caller", async () => {
    seed();
    const analyze = jest.spyOn(provider, "analyzePolicy");
    const token = await claim();

    await processAiGenerationJob({ jobId: "job-1", workerToken: token });

    expect(analyze).toHaveBeenCalledWith(expect.objectContaining({ id: "doc-1", name: "Fire Safety Policy" }), SOURCE_TEXT);
  });

  it("treats a repeated completion by the same worker as idempotent without duplicating content", async () => {
    seed();
    const token = await claim();
    await processAiGenerationJob({ jobId: "job-1", workerToken: token });

    const repeat = await db.client.rpc("complete_ai_generation_job", {
      p_job_id: "job-1",
      p_worker_token: token,
      p_contents: [],
      p_message: "Ready for review.",
    });

    expect(repeat.data).toBe("already_completed");
    expect(db.tables.generated_content).toHaveLength(9);
  });

  it("fails without retry and writes nothing when content already exists for the job", async () => {
    seed();
    db.tables.generated_content.push({ job_id: "job-1", content_type: "summary", company_id: "company-a" });
    const token = await claim();

    const outcome = await processAiGenerationJob({ jobId: "job-1", workerToken: token });

    expect(outcome).toBe("failed");
    expect(jobRow().status).toBe("FAILED");
    expect(db.tables.generated_content).toHaveLength(1);
    const failCall = db.rpcCalls.find((call) => call.name === "fail_ai_generation_job");
    expect(failCall?.args.p_retryable).toBe(false);
  });
});

describe("processAiGenerationJob — ownership verification", () => {
  it.each([
    ["policy belongs to another company", { policy: { company_id: "company-b" } }],
    ["document belongs to another company", { document: { company_id: "company-b" } }],
    ["document belongs to another policy", { document: { policy_id: "policy-2" } }],
    ["campaign belongs to another company", { job: { campaign_id: "campaign-1" }, campaign: { company_id: "company-b" } }],
    ["campaign is tied to another policy", { job: { campaign_id: "campaign-1" }, campaign: { policy_id: "policy-2" } }],
    ["policy no longer exists", { policy: { id: "policy-gone" } }],
  ])("fails permanently without calling the AI provider when the %s", async (_label, overrides) => {
    seed(overrides);
    const analyze = jest.spyOn(provider, "analyzePolicy");
    const token = await claim();

    const outcome = await processAiGenerationJob({ jobId: "job-1", workerToken: token });

    expect(outcome).toBe("failed");
    expect(analyze).not.toHaveBeenCalled();
    expect(jobRow().status).toBe("FAILED");
    expect(db.tables.generated_content).toHaveLength(0);
    expect(db.rpcCalls.find((call) => call.name === "fail_ai_generation_job")?.args.p_retryable).toBe(false);
    expect(db.tables.audit_logs.map((row) => row.action)).toEqual(["AI Generation Failed"]);
  });

  it("fails permanently when the stored document text is not ready", async () => {
    seed({ document: { extracted_text: "too short" } });
    const token = await claim();

    expect(await processAiGenerationJob({ jobId: "job-1", workerToken: token })).toBe("failed");
    expect(jobRow().status).toBe("FAILED");
  });

  it("accepts a campaign that belongs to the job's company", async () => {
    seed({ job: { campaign_id: "campaign-1" }, campaign: { company_id: "company-a" } });
    const token = await claim();

    expect(await processAiGenerationJob({ jobId: "job-1", workerToken: token })).toBe("completed");
    expect(db.tables.generated_content.every((row) => row.campaign_id === "campaign-1")).toBe(true);
  });
});

describe("processAiGenerationJob — stale workers and leases", () => {
  it("does nothing for a worker token that does not own the job", async () => {
    seed();
    await claim("11111111-1111-4111-8111-111111111111");
    const before = { ...jobRow() };
    const analyze = jest.spyOn(provider, "analyzePolicy");

    const outcome = await processAiGenerationJob({ jobId: "job-1", workerToken: "22222222-2222-4222-8222-222222222222" });

    expect(outcome).toBe("lease_lost");
    expect(analyze).not.toHaveBeenCalled();
    expect(jobRow()).toEqual(before);
    expect(db.rpcCalls.some((call) => call.name === "fail_ai_generation_job")).toBe(false);
  });

  it("stops a stale worker whose lease was reclaimed mid-run without overwriting the new owner", async () => {
    seed();
    const staleToken = await claim("11111111-1111-4111-8111-111111111111");
    const newToken = "33333333-3333-4333-8333-333333333333";

    // While the stale worker is generating, its lease expires and another worker reclaims the job.
    jest.spyOn(provider, "generateSummary").mockImplementation(async (...args) => {
      db.advanceClock(601_000);
      await db.client.rpc("claim_ai_generation_jobs", { p_worker_token: newToken, p_batch_size: 1, p_lease_seconds: 600, p_global_daily_attempt_limit: 1000, p_company_daily_attempt_limit: 1000 });
      return MockAIProvider.prototype.generateSummary.apply(provider, args);
    });

    const outcome = await processAiGenerationJob({ jobId: "job-1", workerToken: staleToken });

    expect(outcome).toBe("lease_lost");
    expect(jobRow()).toMatchObject({ worker_token: newToken, status: "ANALYZING", attempt_count: 2 });
    expect(db.tables.generated_content).toHaveLength(0);
    expect(db.tables.audit_logs).toHaveLength(0);
  });

  it("rejects completion by a stale worker even after generation finished", async () => {
    seed();
    const staleToken = await claim("11111111-1111-4111-8111-111111111111");
    jest.spyOn(provider, "validateContentGrounding").mockImplementation(async (...args) => {
      db.advanceClock(601_000);
      await db.client.rpc("claim_ai_generation_jobs", { p_worker_token: "44444444-4444-4444-8444-444444444444", p_batch_size: 1, p_lease_seconds: 600, p_global_daily_attempt_limit: 1000, p_company_daily_attempt_limit: 1000 });
      return MockAIProvider.prototype.validateContentGrounding.apply(provider, args);
    });

    expect(await processAiGenerationJob({ jobId: "job-1", workerToken: staleToken })).toBe("lease_lost");
    expect(db.tables.generated_content).toHaveLength(0);
    expect(jobRow().status).toBe("ANALYZING");
  });

  it("recovers a job whose lease expired after a worker crash", async () => {
    seed({
      job: {
        status: "GENERATING",
        attempt_count: 1,
        worker_token: "55555555-5555-4555-8555-555555555555",
        lease_expires_at: db.iso(db.now() - 1_000),
      },
    });

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 1, completed: 1 });
    expect(jobRow()).toMatchObject({ status: "READY_FOR_REVIEW", attempt_count: 2 });
  });

  it("does not claim a job whose lease is still active", async () => {
    seed({
      job: {
        status: "GENERATING",
        attempt_count: 1,
        worker_token: "55555555-5555-4555-8555-555555555555",
        lease_expires_at: db.iso(db.now() + 60_000),
      },
    });

    expect(await processQueuedAiGenerationJobs({ now: db.now })).toMatchObject({ claimed: 0 });
    expect(jobRow().worker_token).toBe("55555555-5555-4555-8555-555555555555");
  });
});

describe("processAiGenerationJob — bounded retries", () => {
  it("re-queues retryable failures with a backoff, then fails permanently on the last attempt", async () => {
    seed();
    provider = failingProvider();

    expect(await processQueuedAiGenerationJobs({ now: db.now })).toMatchObject({ claimed: 1, retry_scheduled: 1 });
    expect(jobRow()).toMatchObject({ status: "QUEUED", attempt_count: 1, worker_token: null });

    // Backoff: not claimable until next_attempt_at.
    expect(await processQueuedAiGenerationJobs({ now: db.now })).toMatchObject({ claimed: 0 });

    for (let attempt = 2; attempt <= AI_JOB_MAX_ATTEMPTS; attempt += 1) {
      db.advanceClock(10 * 60_000);
      await processQueuedAiGenerationJobs({ maxJobs: 1, now: db.now });
      expect(jobRow().attempt_count).toBe(attempt);
    }

    expect(jobRow().status).toBe("FAILED");
    expect(db.tables.generated_content).toHaveLength(0);
    expect(db.tables.audit_logs.map((row) => row.action)).toEqual(["AI Generation Failed"]);

    db.advanceClock(60 * 60_000);
    expect(await processQueuedAiGenerationJobs({ now: db.now })).toMatchObject({ claimed: 0 });
  });

  it("marks an expired job that already used every attempt as FAILED instead of reclaiming it", async () => {
    seed({
      job: {
        status: "VALIDATING",
        attempt_count: AI_JOB_MAX_ATTEMPTS,
        worker_token: "55555555-5555-4555-8555-555555555555",
        lease_expires_at: db.iso(db.now() - 1_000),
      },
    });

    expect(await processQueuedAiGenerationJobs({ now: db.now })).toMatchObject({ claimed: 0 });
    expect(jobRow().status).toBe("FAILED");
  });
});

describe("processAiGenerationJob — database errors", () => {
  it("propagates a claim failure so the cron route reports it", async () => {
    db.failures.rpc.claim_ai_generation_jobs = { message: "connection refused" };

    await expect(processQueuedAiGenerationJobs({ now: db.now })).rejects.toThrow("Failed to claim AI generation jobs");
  });

  it("rejects invalid AI provider configuration before claiming, leaving queued jobs untouched", async () => {
    seed();
    (assertAIProviderConfiguration as jest.Mock).mockImplementationOnce(() => {
      throw new AIProviderConfigurationError("AI_PROVIDER=mock is not allowed in production.");
    });

    await expect(processQueuedAiGenerationJobs({ now: db.now })).rejects.toBeInstanceOf(AIProviderConfigurationError);
    expect(db.rpcCalls).toHaveLength(0);
    expect(getAIProvider).not.toHaveBeenCalled();
    expect(jobRow()).toMatchObject({ status: "QUEUED", attempt_count: 0, worker_token: null });
  });

  it("schedules a retry when loading the policy fails", async () => {
    seed();
    db.failures.select.policies = { message: "timeout" };
    const token = await claim();

    expect(await processAiGenerationJob({ jobId: "job-1", workerToken: token })).toBe("retry_scheduled");
    expect(jobRow().status).toBe("QUEUED");
  });

  it("schedules a retry when a progress update fails", async () => {
    seed();
    db.failures.rpc.advance_ai_generation_job = { message: "Database unavailable" };
    const token = await claim();

    expect(await processAiGenerationJob({ jobId: "job-1", workerToken: token })).toBe("retry_scheduled");
    expect(mockReportServerError).toHaveBeenCalled();
  });

  it("leaves the job leased for lease-expiry recovery when the failure update itself fails", async () => {
    seed();
    provider = failingProvider();
    db.failures.rpc.fail_ai_generation_job = { message: "Database unavailable" };
    const token = await claim();

    expect(await processAiGenerationJob({ jobId: "job-1", workerToken: token })).toBe("error");
    expect(jobRow()).toMatchObject({ status: "GENERATING", worker_token: token });
    expect(mockReportServerError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ operation: "update_failed_job_status", job_id: "job-1" })
    );
  });

  it("schedules a retry and persists nothing when the completion transaction fails", async () => {
    seed();
    db.failures.rpc.complete_ai_generation_job = { message: "could not serialize access" };
    const token = await claim();

    expect(await processAiGenerationJob({ jobId: "job-1", workerToken: token })).toBe("retry_scheduled");
    expect(db.tables.generated_content).toHaveLength(0);
  });

  it("keeps a committed job completed and reports when the audit log or usage write fails", async () => {
    seed();
    db.failures.insert.audit_logs = { message: "audit insert failed" };
    db.failures.insert.ai_usage_records = { message: "usage insert failed" };
    const token = await claim();

    expect(await processAiGenerationJob({ jobId: "job-1", workerToken: token })).toBe("completed");
    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    const operations = mockReportServerError.mock.calls.map((call) => (call[1] as { operation: string }).operation);
    expect(operations).toEqual(expect.arrayContaining(["write_audit_log", "record_ai_usage"]));
  });
});

describe("createAiGenerationJob", () => {
  const input = { companyId: "company-a", policyId: "policy-1", policyDocumentId: "doc-1", createdBy: "admin-1", requestGeneration: true };
  beforeEach(seedDocument);

  // R10.3-2C.5.1: the lookup, release and insert are one admission (migration 041); its failure is one error.
  it("throws instead of creating a duplicate job when the admission fails", async () => {
    db.failures.rpc.admit_ai_generation_job = { message: "timeout" };

    await expect(createAiGenerationJob(input)).rejects.toThrow("Failed to create AI generation job: timeout");
    expect(db.tables.ai_generation_jobs).toHaveLength(0);
  });

  it("returns the existing active job instead of enqueueing another", async () => {
    seed({ job: { status: "GENERATING" } });

    await expect(createAiGenerationJob(input)).resolves.toEqual({ jobId: "job-1", status: "GENERATING" });
    expect(db.tables.ai_generation_jobs).toHaveLength(1);
  });

  it("enqueues a QUEUED job and reports, without failing, when the audit write returns an error", async () => {
    db.failures.insert.audit_logs = { message: "audit insert failed" };

    const { jobId } = await createAiGenerationJob(input);

    expect(db.tables.ai_generation_jobs).toEqual([expect.objectContaining({ id: jobId, status: "QUEUED", company_id: "company-a" })]);
    expect(mockReportServerError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ operation: "write_audit_log", job_id: jobId })
    );
  });
});

describe("createAiGenerationJob — concurrent enqueue", () => {
  const input = { companyId: "company-a", policyId: "policy-1", policyDocumentId: "doc-1", createdBy: "admin-1", requestGeneration: true };
  beforeEach(seedDocument);

  // R10.3-2C.5.1: the check and the insert are one atomic admission (migration 041), serialised in
  // PostgreSQL on the document row, so a competing request's job can only exist before this one runs.
  // The interleavings themselves are proven against PostgreSQL by the 041 concurrency harness.
  it("returns the job another request created first", async () => {
    db.tables.ai_generation_jobs.push({ ...input, id: "job-winner", company_id: "company-a", policy_id: "policy-1", policy_document_id: "doc-1", status: "QUEUED", generation_requested_at: db.iso(db.now()), ...sourcePinFor(SOURCE_TEXT) });

    await expect(createAiGenerationJob(input)).resolves.toEqual({ jobId: "job-winner", status: "QUEUED" });
    expect(db.tables.ai_generation_jobs.map((row) => row.id)).toEqual(["job-winner"]);
    // Only the winning request audits an enqueue.
    expect(db.tables.audit_logs).toHaveLength(0);
  });

  it("creates exactly one job for simultaneous requests", async () => {
    const results = await Promise.all([createAiGenerationJob(input), createAiGenerationJob(input), createAiGenerationJob(input)]);

    expect(db.tables.ai_generation_jobs).toHaveLength(1);
    expect(new Set(results.map((result) => result.jobId))).toEqual(new Set([db.tables.ai_generation_jobs[0].id]));
    expect(db.tables.audit_logs.map((row) => row.action)).toEqual(["AI Generation Started"]);
  });

  it("returns a job whose content is still under review instead of starting a duplicate generation", async () => {
    seed({ job: { status: "READY_FOR_REVIEW" } });

    await expect(createAiGenerationJob(input)).resolves.toEqual({ jobId: "job-1", status: "READY_FOR_REVIEW" });
    expect(db.tables.ai_generation_jobs).toHaveLength(1);
  });

  // R10.3-2C.5.1 (owner decision): an approved or published package blocks every further generation.
  it.each(["APPROVED", "PUBLISHED"])("refuses a new generation once a package is %s, creating nothing", async (status) => {
    seed({ job: { status } });

    await expect(createAiGenerationJob(input)).rejects.toBeInstanceOf(AiJobApprovedPackageError);
    expect(db.tables.ai_generation_jobs).toHaveLength(1);
    expect(db.tables.audit_logs).toHaveLength(0);
  });

  it("allows a new generation once the previous job's review is REJECTED", async () => {
    seed({ job: { status: "REJECTED" } });

    const result = await createAiGenerationJob(input);

    expect(result).toEqual({ jobId: expect.not.stringMatching(/^job-1$/), status: "QUEUED" });
    expect(db.tables.ai_generation_jobs).toHaveLength(2);
    expect(db.tables.ai_generation_jobs[0]).toMatchObject({ id: "job-1", status: "REJECTED" });
  });

  it("allows a new job once the previous one has FAILED", async () => {
    seed({ job: { status: "FAILED" } });

    const { jobId } = await createAiGenerationJob(input);

    expect(jobId).not.toBe("job-1");
    expect(db.tables.ai_generation_jobs).toHaveLength(2);
  });

  it("surfaces admission errors instead of retrying", async () => {
    db.failures.rpc.admit_ai_generation_job = { message: "permission denied", code: "42501" };

    await expect(createAiGenerationJob(input)).rejects.toThrow("Failed to create AI generation job: permission denied");
    expect(db.rpcCalls.filter((call) => call.name === "admit_ai_generation_job")).toHaveLength(1);
  });

  it("a unique-index conflict inside the admission is an error, never a second job or a retry", async () => {
    db.failures.rpc.admit_ai_generation_job = { message: "duplicate key value", code: "23505" };

    await expect(createAiGenerationJob(input)).rejects.toThrow("Failed to create AI generation job: duplicate key value");
    expect(db.tables.ai_generation_jobs).toHaveLength(0);
    expect(db.rpcCalls.filter((call) => call.name === "admit_ai_generation_job")).toHaveLength(1);
  });
});

describe("createAiGenerationJob — campaign ownership", () => {
  const input = { companyId: "company-a", policyId: "policy-1", policyDocumentId: "doc-1", createdBy: "admin-1", campaignId: "campaign-1", requestGeneration: true };
  beforeEach(seedDocument);

  it.each([
    ["belongs to another company", { company_id: "company-b", policy_id: null }],
    ["is tied to a different policy", { company_id: "company-a", policy_id: "policy-2" }],
  ])("rejects a campaign that %s without inserting a job", async (_label, campaign) => {
    db.tables.campaigns.push({ id: "campaign-1", ...campaign });

    await expect(createAiGenerationJob(input)).rejects.toBeInstanceOf(AiJobEnqueueRejectedError);
    expect(db.tables.ai_generation_jobs).toHaveLength(0);
    expect(db.tables.audit_logs).toHaveLength(0);
  });

  it("rejects a campaign that does not exist", async () => {
    await expect(createAiGenerationJob(input)).rejects.toBeInstanceOf(AiJobEnqueueRejectedError);
    expect(db.tables.ai_generation_jobs).toHaveLength(0);
  });

  it("rejects a malformed campaign id as not found rather than failing", async () => {
    db.failures.select.campaigns = { message: "invalid input syntax for type uuid", code: "22P02" };

    await expect(createAiGenerationJob(input)).rejects.toBeInstanceOf(AiJobEnqueueRejectedError);
  });

  it("surfaces other campaign lookup errors as failures", async () => {
    db.failures.select.campaigns = { message: "timeout", code: "57014" };

    await expect(createAiGenerationJob(input)).rejects.toThrow("Failed to load campaign: timeout");
    expect(db.tables.ai_generation_jobs).toHaveLength(0);
  });

  it.each([
    ["tied to the requested policy", "policy-1"],
    ["not tied to any policy", null],
  ])("accepts a same-company campaign %s", async (_label, policyId) => {
    db.tables.campaigns.push({ id: "campaign-1", company_id: "company-a", policy_id: policyId });

    const { jobId } = await createAiGenerationJob(input);

    expect(db.tables.ai_generation_jobs).toEqual([expect.objectContaining({ id: jobId, campaign_id: "campaign-1" })]);
  });
});

describe("explicit generation requests (017)", () => {
  const request = { companyId: "company-a", policyId: "policy-1", policyDocumentId: "doc-1", createdBy: "admin-1" };

  it("never claims a QUEUED job that nobody has requested", async () => {
    seed({ job: { generation_requested_at: null } });
    const analyze = jest.spyOn(provider, "analyzePolicy");

    expect(await processQueuedAiGenerationJobs({ now: db.now })).toMatchObject({ claimed: 0 });
    expect(analyze).not.toHaveBeenCalled();
    expect(jobRow()).toMatchObject({ status: "QUEUED", attempt_count: 0 });
  });

  it("holds an upload-created job until generation is requested", async () => {
    seed();
    db.tables.ai_generation_jobs.length = 0;

    const { jobId, status } = await createAiGenerationJob({ ...request, requestGeneration: false });

    expect(status).toBe("QUEUED");
    expect(db.tables.ai_generation_jobs).toEqual([
      expect.objectContaining({ id: jobId, generation_requested_at: null, last_message: "Awaiting a generation request." }),
    ]);
    expect(await processQueuedAiGenerationJobs({ now: db.now })).toMatchObject({ claimed: 0 });
  });

  it("releases the held job on an explicit request instead of creating a duplicate, then processes it", async () => {
    seed({ job: { generation_requested_at: null } });

    await expect(createAiGenerationJob({ ...request, requestGeneration: true })).resolves.toEqual({ jobId: "job-1", status: "QUEUED" });

    expect(db.tables.ai_generation_jobs).toHaveLength(1);
    expect(jobRow().generation_requested_at).toEqual(expect.any(String));
    expect(db.tables.audit_logs.map((row) => row.action)).toEqual(["AI Generation Requested"]);
    expect(await processQueuedAiGenerationJobs({ now: db.now })).toMatchObject({ claimed: 1, completed: 1 });
  });

  it("does not release a held job when the caller did not request generation", async () => {
    seed({ job: { generation_requested_at: null } });

    await createAiGenerationJob({ ...request, requestGeneration: false });

    expect(jobRow().generation_requested_at).toBeNull();
    expect(db.tables.audit_logs).toHaveLength(0);
  });

  it("does not re-request or re-audit a job that was already requested", async () => {
    seed();
    const requestedAt = jobRow().generation_requested_at;

    await createAiGenerationJob({ ...request, requestGeneration: true });

    expect(jobRow().generation_requested_at).toBe(requestedAt);
    expect(db.tables.audit_logs).toHaveLength(0);
  });

  it("surfaces a failure to record the request (the admission rolls back)", async () => {
    seed({ job: { generation_requested_at: null } });
    db.failures.rpc.admit_ai_generation_job = { message: "timeout" };

    await expect(createAiGenerationJob({ ...request, requestGeneration: true })).rejects.toThrow("Failed to create AI generation job: timeout");
    expect(jobRow().generation_requested_at).toBeNull();
    expect(db.tables.audit_logs).toHaveLength(0);
  });
});

describe("legacy work and timeout cost (017)", () => {
  it("closes idle lease-less legacy work as CANCELLED instead of regenerating it", async () => {
    seed({ job: { status: "GENERATING", attempt_count: 0, lease_expires_at: null, updated_at: db.iso(db.now() - 31 * 60_000) } });
    const analyze = jest.spyOn(provider, "analyzePolicy");

    expect(await processQueuedAiGenerationJobs({ now: db.now })).toMatchObject({ claimed: 0 });
    expect(jobRow()).toMatchObject({ status: "CANCELLED", closed_reason: "legacy_interrupted" });
    expect(analyze).not.toHaveBeenCalled();
    expect(db.tables.generated_content).toHaveLength(0);
  });

  it("leaves recently active lease-less legacy work alone", async () => {
    seed({ job: { status: "GENERATING", attempt_count: 0, lease_expires_at: null, updated_at: db.iso(db.now() - 60_000) } });

    expect(await processQueuedAiGenerationJobs({ now: db.now })).toMatchObject({ claimed: 0 });
    expect(jobRow().status).toBe("GENERATING");
  });

  it("recovers an expired lease only once, then fails the job without another paid run", async () => {
    seed({
      job: {
        status: "GENERATING",
        attempt_count: 1,
        lease_expiry_count: 1,
        worker_token: "55555555-5555-4555-8555-555555555555",
        lease_expires_at: db.iso(db.now() - 1_000),
      },
    });
    const analyze = jest.spyOn(provider, "analyzePolicy");

    expect(await processQueuedAiGenerationJobs({ now: db.now })).toMatchObject({ claimed: 0 });
    expect(jobRow()).toMatchObject({ status: "FAILED", closed_reason: "repeated_lease_expiry" });
    expect(analyze).not.toHaveBeenCalled();
  });

  it("counts the first lease recovery", async () => {
    seed({
      job: {
        status: "GENERATING",
        attempt_count: 1,
        worker_token: "55555555-5555-4555-8555-555555555555",
        lease_expires_at: db.iso(db.now() - 1_000),
      },
    });

    await processQueuedAiGenerationJobs({ now: db.now });

    expect(jobRow()).toMatchObject({ status: "READY_FOR_REVIEW", lease_expiry_count: 1 });
  });

  it("fails a job that overruns its time budget, without retry and without further paid calls", async () => {
    seed();
    const token = await claim();
    jest.spyOn(provider, "generateSummary").mockImplementation(async (...args) => {
      db.advanceClock(250_000);
      return MockAIProvider.prototype.generateSummary.apply(provider, args);
    });
    const objectives = jest.spyOn(provider, "generateLearningObjectives");

    const outcome = await processAiGenerationJob({ jobId: "job-1", workerToken: token, deadline: db.now() + 240_000, now: db.now });

    expect(outcome).toBe("failed");
    expect(objectives).not.toHaveBeenCalled();
    expect(jobRow()).toMatchObject({ status: "FAILED", last_message: expect.stringContaining("time budget") });
    const failCall = db.rpcCalls.find((call) => call.name === "fail_ai_generation_job");
    expect(failCall?.args.p_retryable).toBe(false);
  });

  it("does not start a second job once a full job budget no longer fits in the run", async () => {
    seed();
    db.tables.ai_generation_jobs.push({ ...jobRow(), id: "job-2", created_at: db.iso(db.now() - 30_000) });
    jest.spyOn(provider, "analyzePolicy").mockImplementation(async (...args) => {
      db.advanceClock(31_000);
      return MockAIProvider.prototype.analyzePolicy.apply(provider, args);
    });

    const summary = await processQueuedAiGenerationJobs({ now: db.now });

    expect(summary).toMatchObject({ claimed: 1, completed: 1 });
    expect(db.tables.ai_generation_jobs.find((row) => row.id === "job-2")?.status).toBe("QUEUED");
  });
});
