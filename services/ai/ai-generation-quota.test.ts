import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createAiJobDbFake, type AiJobDbFake, type FakeRow } from "@/test/mocks/ai-job-db-fake";

/**
 * Phase 8 Stage S2.1: the worker with the approved daily attempt quotas (10 global, 3 per company).
 * The real job service and OpenAIProvider run; only `responses.create` and the database are faked
 * (the fake models claim_ai_generation_jobs as migration 035 defines it). No network.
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
import { AI_WORKER_SKIPPED_QUOTA_CONFIGURATION, processQueuedAiGenerationJobs } from "./ai-job.service";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { POLICY_SOURCE_TEXT, POLICY_TITLE, VALID_OUTPUT_BY_FORMAT, responsesApiResult } from "@/test/fixtures/openai-provider-responses";

let db: AiJobDbFake;
let seq = 0;
const okReply = (args: CreateArgs) => responsesApiResult(VALID_OUTPUT_BY_FORMAT[args.text.format.name]);
const setLimits = (globalLimit: string | undefined, companyLimit: string | undefined) => {
  if (globalLimit === undefined) delete process.env.AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT;
  else process.env.AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT = globalLimit;
  if (companyLimit === undefined) delete process.env.AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT;
  else process.env.AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT = companyLimit;
};

/** A requested, pinned job (and its ready document) for `company`; older jobs are created first. */
function seedJob(company: string, job: FakeRow = {}) {
  seq += 1;
  const id = `job-${company}-${seq}`;
  const documentId = `doc-${company}-${seq}`;
  if (!db.tables.policies.some((row) => row.id === `policy-${company}`)) db.tables.policies.push({ id: `policy-${company}`, company_id: company, title: POLICY_TITLE });
  db.tables.policy_documents.push({ id: documentId, policy_id: `policy-${company}`, company_id: company, ...readyV2Source(POLICY_SOURCE_TEXT) });
  db.tables.ai_generation_jobs.push({
    id, company_id: company, policy_id: `policy-${company}`, policy_document_id: documentId, campaign_id: null, created_by: `admin-${company}`,
    status: "QUEUED", attempt_count: 0, lease_expiry_count: 0, claimed_at: null, lease_expires_at: null, next_attempt_at: null,
    generation_requested_at: db.iso(db.now() - 60_000), worker_token: null, created_at: db.iso(db.now() - 600_000 + seq * 1000),
    ...sourcePinFor(POLICY_SOURCE_TEXT), ...job,
  });
  return id;
}
const job = (id: string) => db.tables.ai_generation_jobs.find((row) => row.id === id)!;
const claimRpcs = () => db.rpcCalls.filter((call) => call.name === "claim_ai_generation_jobs");
const counter = (key: string) => (db as unknown as { quotaCounters: Map<string, number> }).quotaCounters.get(key) ?? 0;
const today = () => new Date(db.now()).toISOString().slice(0, 10);
const run = () => processQueuedAiGenerationJobs({ now: db.now, maxJobs: 50, claimWindowMs: 1e12, runBudgetMs: 1e12 });

beforeEach(() => {
  jest.clearAllMocks();
  process.env.AI_GENERATION_ENABLED = "true";
  setLimits("10", "3");
  mockCreate.mockReset();
  mockCreate.mockImplementation(async (args) => okReply(args));
  db = createAiJobDbFake();
  mockDb.current = db;
  seq = 0;
  (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider("sk-test-not-a-real-key", "gpt-test"));
});

describe("configuration", () => {
  it.each<[string, string | undefined, string | undefined]>([
    ["both limits missing", undefined, undefined],
    ["the global limit missing", undefined, "3"],
    ["the company limit missing", "10", undefined],
    ["a zero limit", "0", "3"],
    ["a negative limit", "10", "-1"],
    ["a decimal limit", "10.5", "3"],
    ["a non-numeric limit", "10", "three"],
    ["a whitespace-padded limit", " 10", "3"],
    ["an unsafe integer", "9007199254740993", "3"],
  ])("with %s, claims nothing, creates no provider and reports a skipped run", async (_label, globalLimit, companyLimit) => {
    seedJob("company-a");
    setLimits(globalLimit, companyLimit);

    const summary = await run();

    expect(summary).toMatchObject({ claimed: 0, skipped: AI_WORKER_SKIPPED_QUOTA_CONFIGURATION, error: 0 });
    expect(claimRpcs()).toHaveLength(0);
    expect(getAIProvider).not.toHaveBeenCalled();
    expect(assertAIProviderConfiguration).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
    // Reported by setting name only, never the configured values.
    expect(mockReportServerError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockReportServerError.mock.calls)).not.toMatch(/three|10\.5|9007199254740993|"-1"/);
  });

  it("passes the configured limits (never a client value) to the claim", async () => {
    seedJob("company-a");
    await run();
    expect(claimRpcs()[0].args).toMatchObject({ p_global_daily_attempt_limit: 10, p_company_daily_attempt_limit: 3, p_batch_size: 1 });
  });

  it("with AI generation disabled (S1), reserves nothing and claims nothing", async () => {
    seedJob("company-a");
    delete process.env.AI_GENERATION_ENABLED;

    const summary = await run();

    expect(summary).toMatchObject({ claimed: 0, skipped: "ai_generation_disabled" });
    expect(claimRpcs()).toHaveLength(0);
    expect(counter(`global:${today()}`)).toBe(0);
  });
});

describe("quota enforcement", () => {
  it("a normal claim reserves one global and one company attempt", async () => {
    const id = seedJob("company-a");

    const summary = await run();

    expect(summary).toMatchObject({ claimed: 1, completed: 1, globalDailyQuotaReached: false, companyQuotaSkips: 0, queueEmpty: true });
    expect(job(id).status).toBe("READY_FOR_REVIEW");
    expect(counter(`global:${today()}`)).toBe(1);
    expect(counter(`company:company-a:${today()}`)).toBe(1);
  });

  it("a company over its daily quota is skipped; another company's job is still processed", async () => {
    const aJobs = [seedJob("company-a"), seedJob("company-a"), seedJob("company-a"), seedJob("company-a")];
    const bJob = seedJob("company-b");

    const summary = await run();

    expect(summary).toMatchObject({ claimed: 4, completed: 4, globalDailyQuotaReached: false, queueEmpty: true });
    expect(summary.companyQuotaSkips).toBeGreaterThan(0);
    expect(aJobs.map((id) => job(id).status)).toEqual(["READY_FOR_REVIEW", "READY_FOR_REVIEW", "READY_FOR_REVIEW", "QUEUED"]);
    expect(job(bJob).status).toBe("READY_FOR_REVIEW");
    expect(job(aJobs[3])).toMatchObject({ attempt_count: 0, worker_token: null });
    expect(counter(`company:company-a:${today()}`)).toBe(3);
    expect(counter(`company:company-b:${today()}`)).toBe(1);
  });

  it("the global quota (10) stops all further claims; no provider is created for an unclaimed job", async () => {
    for (const company of ["a", "b", "c", "d", "e"]) for (let i = 0; i < 3; i += 1) seedJob(`company-${company}`);

    const summary = await run();

    expect(summary).toMatchObject({ claimed: 10, completed: 10, globalDailyQuotaReached: true, queueEmpty: false });
    expect(getAIProvider).toHaveBeenCalledTimes(10);
    expect(mockCreate).toHaveBeenCalledTimes(10 * 8);
    expect(counter(`global:${today()}`)).toBe(10);
    expect(db.tables.ai_generation_jobs.filter((row) => row.status === "QUEUED" && row.attempt_count === 0)).toHaveLength(5);
  });

  it("an automatic retry and a lease recovery each consume another attempt", async () => {
    const id = seedJob("company-a");
    const first = await db.client.rpc("claim_ai_generation_jobs", { p_worker_token: "t1", p_batch_size: 1, p_lease_seconds: 600, p_global_daily_attempt_limit: 10, p_company_daily_attempt_limit: 3 });
    expect((first.data as { jobs: unknown[] }).jobs).toHaveLength(1);
    await db.client.rpc("fail_ai_generation_job", { p_job_id: id, p_worker_token: "t1", p_message: "retry", p_retryable: true, p_retry_delay_seconds: 0 });
    await db.client.rpc("claim_ai_generation_jobs", { p_worker_token: "t2", p_batch_size: 1, p_lease_seconds: 600, p_global_daily_attempt_limit: 10, p_company_daily_attempt_limit: 3 });
    expect(counter(`company:company-a:${today()}`)).toBe(2);

    db.advanceClock(601_000); // the lease of the second attempt expires
    await db.client.rpc("claim_ai_generation_jobs", { p_worker_token: "t3", p_batch_size: 1, p_lease_seconds: 600, p_global_daily_attempt_limit: 10, p_company_daily_attempt_limit: 3 });
    expect(job(id)).toMatchObject({ attempt_count: 3, lease_expiry_count: 1, worker_token: "t3" });
    expect(counter(`company:company-a:${today()}`)).toBe(3);
  });

  it("a pause after a provider request keeps the job's attempt (S2.2B) and never refunds the daily quota", async () => {
    const id = seedJob("company-a");
    mockCreate.mockImplementation(async (args) => { delete process.env.AI_GENERATION_ENABLED; return okReply(args); });

    const summary = await run();

    expect(summary).toMatchObject({ claimed: 1, paused: 1 });
    expect(job(id)).toMatchObject({ status: "QUEUED", attempt_count: 1 });
    expect(counter(`company:company-a:${today()}`)).toBe(1);
    expect(counter(`global:${today()}`)).toBe(1);
  });

  it("a failure before any provider request does not refund the quota", async () => {
    const id = seedJob("company-a", { source_text_sha256: null, source_extraction_version: null }); // fails its pin check

    const summary = await run();

    expect(summary).toMatchObject({ claimed: 1, failed: 1 });
    expect(mockCreate).not.toHaveBeenCalled();
    expect(job(id).status).toBe("FAILED");
    expect(counter(`company:company-a:${today()}`)).toBe(1);
  });

  it("a new UTC day uses new counters", async () => {
    for (let i = 0; i < 4; i += 1) seedJob("company-a");
    await run();
    expect(counter(`company:company-a:${today()}`)).toBe(3);
    const firstDay = today();

    db.advanceClock(24 * 60 * 60 * 1000);
    const summary = await run();

    expect(today()).not.toBe(firstDay);
    expect(summary).toMatchObject({ claimed: 1, completed: 1 });
    expect(counter(`company:company-a:${today()}`)).toBe(1);
    expect(counter(`company:company-a:${firstDay}`)).toBe(3);
  });

  it("an empty queue is reported as such, not as a quota stop", async () => {
    const summary = await run();
    expect(summary).toMatchObject({ claimed: 0, queueEmpty: true, globalDailyQuotaReached: false, companyQuotaSkips: 0 });
    expect(summary.skipped).toBeUndefined();
  });
});
