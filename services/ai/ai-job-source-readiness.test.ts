import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";

/**
 * Phase 8 Stage 2E.2: the worker applies the source-readiness gate in loadJobSource, before any
 * provider is created and before the first paid call. The real worker and OpenAIProvider run; only
 * `responses.create` and the database are faked, and getAIProvider is watched. No network.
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
import { AI_JOB_MAX_ATTEMPTS, processQueuedAiGenerationJobs } from "./ai-job.service";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { SOURCE_NOT_READY_MESSAGE } from "@/services/ai/generation-source-readiness.service";
import { hashCanonicalText } from "@/services/ai/document-structure.service";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { POLICY_DOCUMENT_ID, POLICY_SOURCE_TEXT, POLICY_TITLE, VALID_OUTPUT_BY_FORMAT, responsesApiResult } from "@/test/fixtures/openai-provider-responses";

let db: AiJobDbFake;

// Stage 2E.3: by default the job was created (pinned) while its document held POLICY_SOURCE_TEXT;
// `pin: null` models a job created before pinning (the 27 existing local jobs).
function seedJob(jobId: string, documentId: string, document: Record<string, unknown>, requested = true, pin: Record<string, unknown> | null = sourcePinFor(POLICY_SOURCE_TEXT)) {
  if (!db.tables.policies.some((row) => row.id === "policy-1")) db.tables.policies.push({ id: "policy-1", company_id: "company-a", title: POLICY_TITLE });
  db.tables.policy_documents.push({ id: documentId, policy_id: "policy-1", company_id: "company-a", ...document });
  db.tables.ai_generation_jobs.push({
    id: jobId, company_id: "company-a", policy_id: "policy-1", policy_document_id: documentId, campaign_id: null, created_by: "admin-1",
    status: "QUEUED", attempt_count: 0, claimed_at: null, lease_expires_at: null, next_attempt_at: null,
    generation_requested_at: requested ? db.iso(db.now() - 60_000) : null, worker_token: null, created_at: db.iso(db.now() - 60_000),
    ...(pin ?? {}),
  });
}
async function runUntilSettled() {
  for (let pass = 0; pass < AI_JOB_MAX_ATTEMPTS + 2; pass += 1) {
    await processQueuedAiGenerationJobs({ now: db.now, maxJobs: 30 });
    db.advanceClock(60 * 60_000);
  }
}
const job = (id: string) => db.tables.ai_generation_jobs.find((row) => row.id === id)!;
const failCalls = () => db.rpcCalls.filter((call) => call.name === "fail_ai_generation_job");
const failedAudits = () => db.tables.audit_logs.filter((row) => row.action === "AI Generation Failed") as Array<{ entity_id: string; metadata: Record<string, unknown> }>;

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockReset();
  mockCreate.mockImplementation(async (args) => responsesApiResult(VALID_OUTPUT_BY_FORMAT[args.text.format.name]));
  db = createAiJobDbFake();
  mockDb.current = db;
  (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider("sk-test-not-a-real-key", "gpt-test"));
});

describe("worker source-readiness gate", () => {
  it("a ready extraction-v2 source reaches the existing pipeline unchanged", async () => {
    seedJob("job-1", POLICY_DOCUMENT_ID, readyV2Source(POLICY_SOURCE_TEXT));
    await runUntilSettled();
    expect(job("job-1").status).toBe("READY_FOR_REVIEW");
    expect(getAIProvider).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledTimes(8);
  });

  it.each([
    ["a legacy document (no extraction-v2 metadata)", { extracted_text: POLICY_SOURCE_TEXT, processing_status: "ready", extraction_version: null, text_sha256: null }, "source_legacy_extraction"],
    ["a failed document", { ...readyV2Source(POLICY_SOURCE_TEXT), processing_status: "failed" }, "source_not_extracted"],
    ["an extracting document", { ...readyV2Source(POLICY_SOURCE_TEXT), processing_status: "extracting" }, "source_not_extracted"],
    ["a hash mismatch", { ...readyV2Source(POLICY_SOURCE_TEXT), text_sha256: hashCanonicalText(`${POLICY_SOURCE_TEXT} (changed)`) }, "source_hash_mismatch"],
    ["an unsupported extraction version", { ...readyV2Source(POLICY_SOURCE_TEXT), extraction_version: 3 }, "source_unsupported_extraction_version"],
    ["a missing hash", { ...readyV2Source(POLICY_SOURCE_TEXT), text_sha256: null }, "source_hash_missing"],
    ["missing text", { ...readyV2Source(POLICY_SOURCE_TEXT), extracted_text: null }, "source_text_missing"],
  ])("refuses %s before any provider is created: one attempt, not retried, no paid call", async (_label, document, code) => {
    seedJob("job-1", POLICY_DOCUMENT_ID, document);
    await runUntilSettled();

    expect(job("job-1")).toMatchObject({ status: "FAILED", attempt_count: 1, last_message: SOURCE_NOT_READY_MESSAGE });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(getAIProvider).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
    expect(db.tables.generated_content).toEqual([]);
    expect(db.tables.ai_usage_records).toEqual([]);
    expect(failedAudits()[0].metadata).toMatchObject({ failureStage: "setup", reason: "source_not_ready", sourceCheck: code });
    expect(mockReportServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ error_code: code }));
    // No text or hash in any diagnostic.
    expect(JSON.stringify([failedAudits(), mockReportServerError.mock.calls.map(([, context]) => context), job("job-1").last_message]))
      .not.toMatch(/shift supervisor|[0-9a-f]{64}/);
  });

  it("does not fall back to older text: a ready document whose text no longer matches its hash is refused", async () => {
    seedJob("job-1", POLICY_DOCUMENT_ID, { ...readyV2Source(POLICY_SOURCE_TEXT), extracted_text: `${POLICY_SOURCE_TEXT}\nAppended later.` });
    await runUntilSettled();
    expect(job("job-1").status).toBe("FAILED");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("existing local jobs: 22 legacy ready and 5 failed documents are never sent to a provider", async () => {
    for (let i = 0; i < 22; i += 1) {
      seedJob(`legacy-job-${i}`, `legacy-doc-${i}`, { extracted_text: `Legacy extracted policy text number ${i}, long enough to pass the old length check.`, processing_status: "ready", extraction_version: null, text_sha256: null }, false, null);
    }
    for (let i = 0; i < 5; i += 1) seedJob(`failed-job-${i}`, `failed-doc-${i}`, { extracted_text: null, processing_status: "failed", extraction_version: null, text_sha256: null }, false, null);

    // Held (never requested) jobs are not claimed at all: nothing changes for them.
    await runUntilSettled();
    expect(db.tables.ai_generation_jobs.every((row) => row.status === "QUEUED" && row.attempt_count === 0)).toBe(true);

    // If they were requested anyway (the route refuses that), each fails once, safely: since Stage
    // 2E.3 on its missing source pin, before its document is even read.
    for (const row of db.tables.ai_generation_jobs) row.generation_requested_at = db.iso(db.now() - 1000);
    await runUntilSettled();
    expect(db.tables.ai_generation_jobs.every((row) => row.status === "FAILED" && row.attempt_count === 1)).toBe(true);
    expect(failedAudits().map((audit) => audit.metadata.reason)).toEqual(Array(27).fill("source_pin_missing"));
    expect(failCalls().every((call) => call.args.p_retryable === false)).toBe(true);
    // Never pinned: an unpinned job stays unpinned.
    expect(db.tables.ai_generation_jobs.every((row) => row.source_text_sha256 === undefined && row.source_extraction_version === undefined)).toBe(true);
    expect(getAIProvider).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
    // The jobs and documents still exist: nothing was deleted, re-pinned or upgraded.
    expect(db.tables.ai_generation_jobs).toHaveLength(27);
    expect(db.tables.policy_documents.filter((row) => row.extraction_version === null)).toHaveLength(27);
  });
});
