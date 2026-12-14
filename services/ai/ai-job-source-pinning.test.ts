import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createAiJobDbFake, type AiJobDbFake, type FakeRow } from "@/test/mocks/ai-job-db-fake";

/**
 * Phase 8 Stage 2E.3: immutable source pins. Every new job is pinned (in its INSERT) to its
 * document's current extraction version and text hash, taken from the document row; a job is reused
 * only when its pin matches; the worker verifies the pin before any provider is created; and the
 * completion RPC (modelled by the fake, as migration 034 defines it) verifies it again. The real
 * job service, worker and OpenAIProvider run; only `responses.create` and the database are faked.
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

import { getAIProvider } from "@/services/ai/ai-provider-factory";
import {
  AI_JOB_MAX_ATTEMPTS,
  AiJobEnqueueRejectedError,
  AiJobSourcePinError,
  createAiGenerationJob,
  processQueuedAiGenerationJobs,
  SOURCE_PIN_MESSAGE,
} from "./ai-job.service";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { hashCanonicalText } from "@/services/ai/document-structure.service";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { POLICY_DOCUMENT_ID, POLICY_SOURCE_TEXT, POLICY_TITLE, VALID_OUTPUT_BY_FORMAT, responsesApiResult } from "@/test/fixtures/openai-provider-responses";

const AMENDED_TEXT = `${POLICY_SOURCE_TEXT}\nSection 9. An amendment added after the job was created.`;
const REQUEST = { companyId: "company-a", policyId: "policy-1", policyDocumentId: POLICY_DOCUMENT_ID, createdBy: "admin-1" };

let db: AiJobDbFake;

function seedDocument(document: FakeRow = readyV2Source(POLICY_SOURCE_TEXT)) {
  db.tables.policies.push({ id: "policy-1", company_id: "company-a", title: POLICY_TITLE });
  db.tables.policy_documents.push({ id: POLICY_DOCUMENT_ID, policy_id: "policy-1", company_id: "company-a", ...document });
}
function seedJob(job: FakeRow = {}) {
  db.tables.ai_generation_jobs.push({
    id: "job-1", company_id: "company-a", policy_id: "policy-1", policy_document_id: POLICY_DOCUMENT_ID, campaign_id: null, created_by: "admin-1",
    status: "QUEUED", attempt_count: 0, claimed_at: null, lease_expires_at: null, next_attempt_at: null,
    generation_requested_at: db.iso(db.now() - 60_000), worker_token: null, created_at: db.iso(db.now() - 60_000),
    ...job,
  });
}
const document = () => db.tables.policy_documents.find((row) => row.id === POLICY_DOCUMENT_ID)!;
const job = (id = "job-1") => db.tables.ai_generation_jobs.find((row) => row.id === id)!;
const failCalls = () => db.rpcCalls.filter((call) => call.name === "fail_ai_generation_job");
const completeCalls = () => db.rpcCalls.filter((call) => call.name === "complete_ai_generation_job");
const failedAudits = () => db.tables.audit_logs.filter((row) => row.action === "AI Generation Failed") as Array<{ metadata: Record<string, unknown> }>;
async function runUntilSettled() {
  for (let pass = 0; pass < AI_JOB_MAX_ATTEMPTS + 2; pass += 1) {
    await processQueuedAiGenerationJobs({ now: db.now, maxJobs: 5 });
    db.advanceClock(60 * 60_000);
  }
}
/** Nothing a caller or a log sees may carry a hash or policy text. */
function expectNoHashOrText(value: unknown) {
  expect(JSON.stringify(value)).not.toMatch(/[0-9a-f]{64}|shift supervisor/i);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockReset();
  mockCreate.mockImplementation(async (args) => responsesApiResult(VALID_OUTPUT_BY_FORMAT[args.text.format.name]));
  db = createAiJobDbFake();
  mockDb.current = db;
  (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider("sk-test-not-a-real-key", "gpt-test"));
});

describe("job creation pins the document's current source", () => {
  it.each([
    ["the admin generate route (requested)", true],
    ["document upload and extraction retry (held)", false],
  ])("%s: the new job's INSERT carries the document's hash and extraction version", async (_label, requestGeneration) => {
    seedDocument();

    const { jobId, status } = await createAiGenerationJob({ ...REQUEST, requestGeneration });

    expect(status).toBe("QUEUED");
    expect(db.tables.ai_generation_jobs).toEqual([expect.objectContaining({
      id: jobId,
      source_text_sha256: hashCanonicalText(POLICY_SOURCE_TEXT),
      source_extraction_version: 2,
      generation_requested_at: requestGeneration ? expect.any(String) : null,
    })]);
  });

  it("ignores any pin a caller tries to pass: the pin comes from the document row only", async () => {
    seedDocument();
    const forged = { ...REQUEST, requestGeneration: true, source_text_sha256: "a".repeat(64), source_extraction_version: 3, sourceTextSha256: "b".repeat(64) };

    await createAiGenerationJob(forged as unknown as Parameters<typeof createAiGenerationJob>[0]);

    expect(job(db.tables.ai_generation_jobs[0].id as string)).toMatchObject(sourcePinFor(POLICY_SOURCE_TEXT));
  });

  it("no call site can pass a pin: upload, retry and the generate route send only the job request fields", () => {
    const root = path.resolve(__dirname, "../..");
    for (const file of ["app/api/ai/generate/route.ts", "app/api/policies/[policyId]/documents/upload/route.ts", "services/ai/policy-document-retry.service.ts"]) {
      const source = readFileSync(path.join(root, file), "utf8");
      expect(source).toContain("createAiGenerationJob(");
      expect(source).not.toMatch(/source_text_sha256|source_extraction_version|sourcePin/);
    }
  });

  it.each([
    ["a legacy document", { extracted_text: POLICY_SOURCE_TEXT, processing_status: "ready", extraction_version: null, text_sha256: null }],
    ["a failed document", { ...readyV2Source(POLICY_SOURCE_TEXT), processing_status: "failed" }],
    ["a document whose text no longer matches its hash", { ...readyV2Source(POLICY_SOURCE_TEXT), extracted_text: AMENDED_TEXT }],
  ])("refuses %s (source_not_ready) and creates no job", async (_label, row) => {
    seedDocument(row);

    await expect(createAiGenerationJob({ ...REQUEST, requestGeneration: false })).rejects.toMatchObject({ name: "AiJobSourcePinError", code: "source_not_ready" });
    expect(db.tables.ai_generation_jobs).toEqual([]);
  });

  it("keeps ownership checks: a missing document or another company's document is rejected like a foreign resource", async () => {
    await expect(createAiGenerationJob({ ...REQUEST, requestGeneration: true })).rejects.toBeInstanceOf(AiJobEnqueueRejectedError);
    seedDocument();
    await expect(createAiGenerationJob({ ...REQUEST, companyId: "company-b", requestGeneration: true })).rejects.toBeInstanceOf(AiJobEnqueueRejectedError);
    await expect(createAiGenerationJob({ ...REQUEST, policyId: "policy-2", requestGeneration: true })).rejects.toBeInstanceOf(AiJobEnqueueRejectedError);
    expect(db.tables.ai_generation_jobs).toEqual([]);
  });
});

describe("reuse of an existing active job", () => {
  it("reuses (and releases) a held job pinned to the same source, without changing its pin", async () => {
    seedDocument();
    seedJob({ generation_requested_at: null, ...sourcePinFor(POLICY_SOURCE_TEXT) });

    await expect(createAiGenerationJob({ ...REQUEST, requestGeneration: true })).resolves.toEqual({ jobId: "job-1", status: "QUEUED" });

    expect(db.tables.ai_generation_jobs).toHaveLength(1);
    expect(job()).toMatchObject({ generation_requested_at: expect.any(String), ...sourcePinFor(POLICY_SOURCE_TEXT) });
  });

  it("returns a matching job that is under review with its real status", async () => {
    seedDocument();
    seedJob({ status: "READY_FOR_REVIEW", ...sourcePinFor(POLICY_SOURCE_TEXT) });

    await expect(createAiGenerationJob({ ...REQUEST, requestGeneration: true })).resolves.toEqual({ jobId: "job-1", status: "READY_FOR_REVIEW" });
  });

  it.each([
    ["an unpinned held job (created before pinning)", {}, "source_pin_missing"],
    ["a job pinned to the document's earlier text", sourcePinFor(AMENDED_TEXT), "source_pin_mismatch"],
  ])("refuses %s: never re-pinned, never released, and no job is created beside it", async (_label, pin, code) => {
    seedDocument();
    seedJob({ generation_requested_at: null, ...pin });
    const before = { ...job() };

    for (const requestGeneration of [true, false]) {
      const error = await createAiGenerationJob({ ...REQUEST, requestGeneration }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AiJobSourcePinError);
      expect(error).toMatchObject({ code });
      expectNoHashOrText((error as Error).message);
    }

    expect(db.tables.ai_generation_jobs).toEqual([before]);
    expect(db.tables.audit_logs).toEqual([]);
  });

  // R10.3-2C.5.1: the lookup and the insert are one atomic admission (migration 041), so a competing job
  // can only exist before it. Real concurrency is proven against PostgreSQL (the 041 harness).
  it("does not bypass the one-active-job rule: a job with another pin that exists first is refused, not duplicated", async () => {
    seedDocument();
    seedJob({ id: "job-winner", ...sourcePinFor(AMENDED_TEXT) });

    await expect(createAiGenerationJob({ ...REQUEST, requestGeneration: true })).rejects.toMatchObject({ code: "source_pin_mismatch" });
    expect(db.tables.ai_generation_jobs.map((row) => row.id)).toEqual(["job-winner"]);
    // One admission call, with the pin taken from the document row (never from the caller).
    expect(db.rpcCalls.filter((call) => call.name === "admit_ai_generation_job")).toEqual([{
      name: "admit_ai_generation_job",
      args: expect.objectContaining({ p_source_text_sha256: hashCanonicalText(POLICY_SOURCE_TEXT), p_source_extraction_version: 2, p_request_generation: true }),
    }]);
  });

  it("models migration 034: an UPDATE that would change a pin is refused by the database", async () => {
    seedDocument();
    seedJob({ ...sourcePinFor(POLICY_SOURCE_TEXT) });
    const result = await db.client.from("ai_generation_jobs").update({ source_text_sha256: hashCanonicalText(AMENDED_TEXT) }).eq("id", "job-1").select().maybeSingle();
    expect(result.error).toMatchObject({ message: "ai_generation_job_source_pin_immutable" });
    expect(job()).toMatchObject(sourcePinFor(POLICY_SOURCE_TEXT));
  });
});

describe("worker verifies the pin before any provider is created", () => {
  it("a job whose pin matches its document runs the existing pipeline and completes", async () => {
    seedDocument();
    seedJob(sourcePinFor(POLICY_SOURCE_TEXT));

    await runUntilSettled();

    expect(job().status).toBe("READY_FOR_REVIEW");
    expect(getAIProvider).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledTimes(8);
    expect(db.tables.generated_content).toHaveLength(9);
  });

  it.each([
    ["has no pin (created before pinning)", readyV2Source(POLICY_SOURCE_TEXT), {}, "source_pin_missing"],
    ["is pinned to an unsupported extraction version", readyV2Source(POLICY_SOURCE_TEXT), { ...sourcePinFor(POLICY_SOURCE_TEXT), source_extraction_version: 1 }, "source_pin_missing"],
    ["is pinned to text the document no longer holds", readyV2Source(AMENDED_TEXT), sourcePinFor(POLICY_SOURCE_TEXT), "source_pin_mismatch"],
    ["has a pin, but the document now has a different extraction version", { ...readyV2Source(POLICY_SOURCE_TEXT), extraction_version: 3 }, sourcePinFor(POLICY_SOURCE_TEXT), "source_unsupported_extraction_version"],
    ["is unpinned, on a legacy document", { extracted_text: POLICY_SOURCE_TEXT, processing_status: "ready", extraction_version: null, text_sha256: null }, {}, "source_pin_missing"],
    ["is unpinned, on a failed document", { extracted_text: null, processing_status: "failed", extraction_version: null, text_sha256: null }, {}, "source_pin_missing"],
  ])("fails (once, not retried, no provider, no request) a job that %s", async (_label, row, pin, code) => {
    seedDocument(row);
    seedJob(pin);

    await runUntilSettled();

    expect(job()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(getAIProvider).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
    expect(completeCalls()).toEqual([]);
    expect(db.tables.generated_content).toEqual([]);
    expect(db.tables.ai_usage_records).toEqual([]);
    expect(mockReportServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ error_code: code }));
    if (code.startsWith("source_pin")) {
      expect(job().last_message).toBe(SOURCE_PIN_MESSAGE);
      expect(failedAudits()[0].metadata).toMatchObject({ failureStage: "setup", reason: code });
    }
    // The pin is never changed by a failure, and no diagnostic carries a hash or text.
    expect(job().source_text_sha256 ?? null).toBe((pin as FakeRow).source_text_sha256 ?? null);
    expectNoHashOrText([failedAudits(), mockReportServerError.mock.calls.map(([, context]) => context), job().last_message]);
  });
});

describe("completion verifies the pin again (complete_ai_generation_job)", () => {
  it.each([
    ["the document is re-extracted with new text during generation", () => Object.assign(document(), readyV2Source(AMENDED_TEXT)), "source_pin_mismatch"],
    ["the document stops being ready during generation", () => Object.assign(document(), { processing_status: "extracting" }), "source_not_ready"],
    ["the document loses its extraction metadata during generation", () => Object.assign(document(), { extraction_version: null, text_sha256: null }), "source_pin_mismatch"],
  ])("commits no content when %s; the job fails without a retry", async (_label, change, code) => {
    seedDocument();
    seedJob(sourcePinFor(POLICY_SOURCE_TEXT));
    let changed = false;
    mockCreate.mockImplementation(async (args) => {
      if (!changed) { changed = true; change(); }
      return responsesApiResult(VALID_OUTPUT_BY_FORMAT[args.text.format.name]);
    });

    await runUntilSettled();

    expect(completeCalls()).toHaveLength(1);
    expect(db.tables.generated_content).toEqual([]);
    expect(job()).toMatchObject({ status: "FAILED", attempt_count: 1, ...sourcePinFor(POLICY_SOURCE_TEXT) });
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(mockReportServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ error_code: code }));
    expectNoHashOrText([failedAudits(), job().last_message]);
  });

  it("keeps the worker-token check: a job whose lease moved to another worker is not completed by this one", async () => {
    seedDocument();
    seedJob(sourcePinFor(POLICY_SOURCE_TEXT));
    let stolen = false;
    mockCreate.mockImplementation(async (args) => {
      if (!stolen) { stolen = true; job().worker_token = "another-worker"; }
      return responsesApiResult(VALID_OUTPUT_BY_FORMAT[args.text.format.name]);
    });

    await processQueuedAiGenerationJobs({ now: db.now, maxJobs: 1 });

    expect(db.tables.generated_content).toEqual([]);
    expect(job().worker_token).toBe("another-worker");
    expect(job().status).not.toBe("READY_FOR_REVIEW");
    expect(completeCalls().length).toBeLessThanOrEqual(1);
  });
});
