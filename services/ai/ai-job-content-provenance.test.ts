import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createAiJobDbFake, type AiJobDbFake, type FakeRow } from "@/test/mocks/ai-job-db-fake";

/**
 * Phase 8 Stage 2E.4: generated content records the source it was generated from. The provenance
 * (source_text_sha256, source_extraction_version) sits in each row's envelope next to
 * prompt_version, is copied from the job's verified, immutable pin, and never comes from provider
 * output or a caller. The real job service, worker and OpenAIProvider run; only
 * `responses.create` and the database are faked (the fake models complete_ai_generation_job as
 * migration 034 defines it).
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
// The real provenance functions; one test makes the worker's copy of the pin diverge from the job row.
const mockProvenanceOverride: { once: unknown } = { once: undefined };
jest.mock("@/services/ai/generated-content-provenance", () => {
  const actual = jest.requireActual<typeof import("@/services/ai/generated-content-provenance")>("@/services/ai/generated-content-provenance");
  return {
    ...actual,
    provenanceFromJobPin: (job: Parameters<typeof actual.provenanceFromJobPin>[0]) => {
      if (mockProvenanceOverride.once !== undefined) {
        const forged = mockProvenanceOverride.once;
        mockProvenanceOverride.once = undefined;
        return forged;
      }
      return actual.provenanceFromJobPin(job);
    },
  };
});
jest.mock("@/services/ai/ai-provider-factory", () => {
  const actual = jest.requireActual<typeof import("@/services/ai/ai-provider-factory")>("@/services/ai/ai-provider-factory");
  return { AIProviderConfigurationError: actual.AIProviderConfigurationError, assertAIProviderConfiguration: jest.fn(), getAIProvider: jest.fn() };
});

import { getAIProvider } from "@/services/ai/ai-provider-factory";
import { AI_JOB_MAX_ATTEMPTS, buildGeneratedContentEntries, createAiGenerationJob, processQueuedAiGenerationJobs } from "./ai-job.service";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { hashCanonicalText } from "@/services/ai/document-structure.service";
import {
  provenanceFromJobPin,
  readGeneratedContentProvenance,
  validateGeneratedContentProvenance,
  type GeneratedContentProvenance,
} from "@/services/ai/generated-content-provenance";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { POLICY_DOCUMENT_ID, POLICY_SOURCE_TEXT, POLICY_TITLE, VALID_OUTPUT_BY_FORMAT, responsesApiResult } from "@/test/fixtures/openai-provider-responses";

const PIN: GeneratedContentProvenance = { source_text_sha256: hashCanonicalText(POLICY_SOURCE_TEXT), source_extraction_version: 2 };
const FORGED = "f".repeat(64);
const AMENDED_TEXT = `${POLICY_SOURCE_TEXT}\nSection 9. An amendment added after the job was created.`;
const CONTENT_KEYS: Record<string, string> = {
  summary: "summary", analysis: "analysis", learning_objectives: "learningObjectives", lessons: "lessons", quiz_questions: "quizQuestions",
  scenarios: "scenarios", flashcards: "flashcards", key_rules: "keyRules", grounding: "grounding",
};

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
    ...sourcePinFor(POLICY_SOURCE_TEXT),
    ...job,
  });
}
async function runUntilSettled() {
  for (let pass = 0; pass < AI_JOB_MAX_ATTEMPTS + 2; pass += 1) {
    await processQueuedAiGenerationJobs({ now: db.now, maxJobs: 5 });
    db.advanceClock(60 * 60_000);
  }
}
const envelopes = (jobId = "job-1") =>
  db.tables.generated_content.filter((row) => row.job_id === jobId).map((row) => row.content as Record<string, unknown>);
const completeCalls = () => db.rpcCalls.filter((call) => call.name === "complete_ai_generation_job");

/** A completed run's payload, rebuilt from the committed rows (the validated provider output). */
async function generatedPayload() {
  seedDocument();
  seedJob();
  await runUntilSettled();
  const payload: Record<string, unknown> = {};
  for (const row of db.tables.generated_content) payload[CONTENT_KEYS[row.content_type as string]] = (row.content as { data: unknown }).data;
  return payload;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockProvenanceOverride.once = undefined;
  mockCreate.mockReset();
  mockCreate.mockImplementation(async (args) => responsesApiResult(VALID_OUTPUT_BY_FORMAT[args.text.format.name]));
  db = createAiJobDbFake();
  mockDb.current = db;
  (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider("sk-test-not-a-real-key", "gpt-test"));
});

describe("provenance creation", () => {
  it("every committed row carries the job's pinned hash and extraction version in its envelope", async () => {
    seedDocument();
    seedJob();

    await runUntilSettled();

    expect(db.tables.ai_generation_jobs[0].status).toBe("READY_FOR_REVIEW");
    const committed = envelopes();
    expect(committed).toHaveLength(9);
    for (const envelope of committed) {
      expect(envelope).toEqual({
        version: 1,
        generated_at: expect.any(String),
        prompt_version: PROMPT_VERSION,
        source_text_sha256: PIN.source_text_sha256,
        source_extraction_version: 2,
        data: expect.anything(),
      });
    }
    // One package, one provenance (and one generated_at).
    expect(new Set(committed.map((envelope) => JSON.stringify([envelope.source_text_sha256, envelope.source_extraction_version, envelope.generated_at])))).toEqual(
      new Set([JSON.stringify([PIN.source_text_sha256, 2, committed[0].generated_at])]),
    );
    // Exactly what was sent to complete_ai_generation_job, i.e. through the transactional path only.
    expect(completeCalls()).toHaveLength(1);
    expect((completeCalls()[0].args.p_contents as Array<{ content: unknown }>).map((entry) => entry.content)).toEqual(committed);
  });

  it("copies the pin, not the document: a job pinned to text the document no longer has commits nothing", async () => {
    seedDocument(readyV2Source(AMENDED_TEXT));
    seedJob();

    await runUntilSettled();

    expect(db.tables.generated_content).toEqual([]);
    expect(completeCalls()).toEqual([]);
  });

  it("provider output cannot set or override provenance, even when it includes provenance-like keys", async () => {
    mockCreate.mockImplementation(async (args) => {
      const output = VALID_OUTPUT_BY_FORMAT[args.text.format.name] as Record<string, unknown>;
      return responsesApiResult({ ...output, source_text_sha256: FORGED, source_extraction_version: 9, version: 99, prompt_version: "forged" });
    });
    seedDocument();
    seedJob();

    await runUntilSettled();

    expect(db.tables.ai_generation_jobs[0].status).toBe("READY_FOR_REVIEW");
    for (const envelope of envelopes()) {
      expect(envelope).toMatchObject({ version: 1, prompt_version: PROMPT_VERSION, ...PIN });
    }
    expect(JSON.stringify(db.tables.generated_content)).not.toContain(FORGED);
  });

  it("the envelope builder places provider data only under `data`: forged top-level keys never reach the envelope", async () => {
    const payload = await generatedPayload();
    const forged = { ...payload, source_text_sha256: FORGED, source_extraction_version: 3, summary: { ...(payload.summary as object), source_text_sha256: FORGED } };

    const clean = buildGeneratedContentEntries(payload, PIN);
    const entries = buildGeneratedContentEntries(forged, PIN);

    expect(entries.map((entry) => entry.content_type)).toEqual(clean.map((entry) => entry.content_type));
    for (const [index, entry] of entries.entries()) {
      expect(entry.content).toMatchObject(PIN);
      expect(entry.content.data).toEqual(clean[index].content.data);
    }
    expect(JSON.stringify(entries)).not.toContain(FORGED);
  });

  it("client input cannot set provenance: a job created with forged fields records the document's own hash", async () => {
    seedDocument();
    await createAiGenerationJob({
      companyId: "company-a", policyId: "policy-1", policyDocumentId: POLICY_DOCUMENT_ID, createdBy: "admin-1", requestGeneration: true,
      source_text_sha256: FORGED, source_extraction_version: 3,
    } as unknown as Parameters<typeof createAiGenerationJob>[0]);
    const jobId = db.tables.ai_generation_jobs[0].id as string;
    // The fake has no column defaults; apply the table's own (attempt_count 0, created_at now()).
    Object.assign(db.tables.ai_generation_jobs[0], { attempt_count: 0, created_at: db.iso(db.now() - 1000) });

    await runUntilSettled();

    expect(envelopes(jobId)).toHaveLength(9);
    expect(envelopes(jobId).every((envelope) => envelope.source_text_sha256 === PIN.source_text_sha256 && envelope.source_extraction_version === 2)).toBe(true);
    expect(JSON.stringify(db.tables.generated_content)).not.toContain(FORGED);
  });

  it("keeps every content format's data exactly as validated (lessons, quiz, scenarios, flashcards, key rules)", async () => {
    const payload = await generatedPayload();
    expect(Object.keys(payload).sort()).toEqual(Object.values(CONTENT_KEYS).sort());
    for (const key of ["lessons", "quizQuestions", "scenarios", "flashcards", "keyRules"]) {
      expect(Array.isArray(payload[key])).toBe(true);
      for (const item of payload[key] as Array<Record<string, unknown>>) {
        expect(item).not.toHaveProperty("source_text_sha256");
        expect(item).not.toHaveProperty("source_extraction_version");
      }
    }
  });
});

describe("validation of provenance for newly generated content", () => {
  const entry = (content: Record<string, unknown>) => ({ content: { version: 1, data: {}, ...content } });

  it("accepts entries carrying the job's pin", () => {
    expect(validateGeneratedContentProvenance([entry(PIN), entry(PIN)], PIN)).toBeNull();
  });

  it.each([
    ["no entries", [], "provenance_missing"],
    ["missing provenance (historical envelope shape)", [entry({})], "provenance_missing"],
    ["a missing version", [entry({ source_text_sha256: PIN.source_text_sha256 })], "provenance_missing"],
    ["a missing hash", [entry({ source_extraction_version: 2 })], "provenance_missing"],
    ["an uppercase hash", [entry({ ...PIN, source_text_sha256: PIN.source_text_sha256.toUpperCase() })], "provenance_invalid_hash"],
    ["a short hash", [entry({ ...PIN, source_text_sha256: PIN.source_text_sha256.slice(1) })], "provenance_invalid_hash"],
    ["a numeric hash", [entry({ ...PIN, source_text_sha256: 12 })], "provenance_invalid_hash"],
    ["extraction version 1", [entry({ ...PIN, source_extraction_version: 1 })], "provenance_unsupported_version"],
    ["extraction version \"2\" as a string", [entry({ ...PIN, source_extraction_version: "2" })], "provenance_unsupported_version"],
    ["another source's hash", [entry({ ...PIN, source_text_sha256: FORGED })], "provenance_mismatch"],
    ["one entry of the package with another hash", [entry(PIN), entry({ ...PIN, source_text_sha256: FORGED })], "provenance_mismatch"],
  ])("rejects %s", (_label, entries, code) => {
    expect(validateGeneratedContentProvenance(entries as Array<{ content: unknown }>, PIN)).toBe(code);
  });

  it("derives provenance only from a valid job pin", () => {
    expect(provenanceFromJobPin(sourcePinFor(POLICY_SOURCE_TEXT))).toEqual(PIN);
    expect(provenanceFromJobPin({ source_text_sha256: null, source_extraction_version: null })).toBeNull();
    expect(provenanceFromJobPin({ source_text_sha256: PIN.source_text_sha256, source_extraction_version: 1 })).toBeNull();
    expect(provenanceFromJobPin({ source_text_sha256: "not-a-hash", source_extraction_version: 2 })).toBeNull();
  });

  it("completion refuses entries whose provenance differs from the job's pin, before the RPC (nothing written, not retried)", async () => {
    seedDocument();
    seedJob();
    // The worker's provenance (taken in loadJobSource) differs from the pin completion re-derives.
    mockProvenanceOverride.once = { source_text_sha256: FORGED, source_extraction_version: 2 };

    await runUntilSettled();

    expect(completeCalls()).toEqual([]);
    expect(db.tables.generated_content).toEqual([]);
    expect(db.tables.ai_generation_jobs[0]).toMatchObject({ status: "FAILED", attempt_count: 1 });
    const failCall = db.rpcCalls.find((call) => call.name === "fail_ai_generation_job")!;
    expect(failCall.args.p_retryable).toBe(false);
    expect(mockReportServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ error_code: "provenance_mismatch" }));
  });

  it("a completion-time source change leaves no content (and no content with misleading provenance)", async () => {
    seedDocument();
    seedJob();
    let changed = false;
    mockCreate.mockImplementation(async (args) => {
      if (!changed) {
        changed = true;
        Object.assign(db.tables.policy_documents[0], readyV2Source(AMENDED_TEXT));
      }
      return responsesApiResult(VALID_OUTPUT_BY_FORMAT[args.text.format.name]);
    });

    await runUntilSettled();

    expect(completeCalls()).toHaveLength(1);
    expect(db.tables.generated_content).toEqual([]);
    expect(db.tables.ai_generation_jobs[0]).toMatchObject({ status: "FAILED", ...sourcePinFor(POLICY_SOURCE_TEXT) });
  });

  it("existing content validation still runs first: invalid provider output is never committed, with or without provenance", async () => {
    mockCreate.mockImplementation(async (args) => responsesApiResult(args.text.format.name === "lesson_list" ? { lessons: [] } : VALID_OUTPUT_BY_FORMAT[args.text.format.name]));
    seedDocument();
    seedJob();

    await runUntilSettled();

    expect(db.tables.generated_content).toEqual([]);
    expect(completeCalls()).toEqual([]);
    expect(db.tables.ai_generation_jobs[0].status).toBe("FAILED");
  });
});

describe("historical content", () => {
  const historical = (status: string, id: string) => ({
    id, company_id: "company-a", policy_id: "policy-1", campaign_id: null, job_id: "old-job", content_type: "summary",
    content: { version: 1, generated_at: "2026-01-01T00:00:00.000Z", prompt_version: "1.0", data: { overview: "Old summary." } },
    status, source_document_id: POLICY_DOCUMENT_ID, created_by: "admin-1",
  });

  it("reads content without provenance as not_recorded, never as the document's current hash", () => {
    expect(readGeneratedContentProvenance(historical("PUBLISHED", "c-1").content)).toEqual({ kind: "not_recorded" });
    expect(readGeneratedContentProvenance(null)).toEqual({ kind: "not_recorded" });
    expect(readGeneratedContentProvenance({ version: 1, ...PIN, data: {} })).toEqual({ kind: "recorded", provenance: PIN });
    expect(readGeneratedContentProvenance({ version: 1, source_text_sha256: PIN.source_text_sha256, data: {} })).toEqual({ kind: "invalid" });
    expect(readGeneratedContentProvenance({ version: 1, source_text_sha256: "x", source_extraction_version: 2, data: {} })).toEqual({ kind: "invalid" });
  });

  it("a new generation leaves existing approved and published content exactly as it was", async () => {
    seedDocument();
    const approved = historical("APPROVED", "c-approved");
    const published = historical("PUBLISHED", "c-published");
    db.tables.generated_content.push(structuredClone(approved), structuredClone(published));
    seedJob();

    await runUntilSettled();

    expect(db.tables.generated_content.find((row) => row.id === "c-approved")).toEqual(approved);
    expect(db.tables.generated_content.find((row) => row.id === "c-published")).toEqual(published);
    expect(envelopes("job-1")).toHaveLength(9);
  });
});
