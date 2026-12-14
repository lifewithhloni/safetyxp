import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";

/**
 * PROMPT_VERSION 1.9 (option E), job level: an invalid grounding citation still fails the job at
 * validation exactly as before (grounding_reference_invalid, non-retryable, nothing persisted, quota
 * reserved once), and the worker additionally records privacy-safe citation diagnostics in the failure
 * audit only. The real OpenAIProvider and worker run against fixtures; only the HTTP client and the
 * database are faked. No network access, no OpenAI.
 */

type CreateArgs = { instructions?: string; text: { format: { name: string } } };
const mockCreate = jest.fn<(args: CreateArgs, options?: unknown) => Promise<unknown>>();
const mockDb: { current: AiJobDbFake | null } = { current: null };
const mockReportServerError = jest.fn();
const mockCitationBuilder: { throwWith: string | null } = { throwWith: null };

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

jest.mock("@/services/ai/ai-provider-factory", () => ({
  assertAIProviderConfiguration: jest.fn(),
  getAIProvider: jest.fn(),
}));

// Lets one test make the diagnostics builder throw; otherwise the real builder runs.
jest.mock("@/services/ai/grounding-citation-diagnostics", () => {
  const actual = jest.requireActual<typeof import("@/services/ai/grounding-citation-diagnostics")>("@/services/ai/grounding-citation-diagnostics");
  return {
    ...actual,
    buildGroundingCitationDiagnostics: (...args: Parameters<typeof actual.buildGroundingCitationDiagnostics>) => {
      if (mockCitationBuilder.throwWith) throw new Error(mockCitationBuilder.throwWith);
      return actual.buildGroundingCitationDiagnostics(...args);
    },
  };
});

import { getAIProvider } from "@/services/ai/ai-provider-factory";
import { AI_JOB_MAX_ATTEMPTS, processQueuedAiGenerationJobs } from "./ai-job.service";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { LIST_PROMPT_EXAMPLE_EXCERPT } from "@/services/ai/prompts/source-reference.guidance";
import {
  EXCERPTS,
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  VALID_OUTPUT_BY_FORMAT,
  responsesApiResult,
  validGroundingOutput,
} from "@/test/fixtures/openai-provider-responses";

const API_KEY = "sk-test-not-a-real-key";

// The fixture policy plus a synthetic section with curly quotes, an em dash and a running page header
// that splits a sentence. Every fixture excerpt is still in it, so only the planted citations fail.
const HEADER = (page: number) => `SYNTHETIC TEST ONLY — NOT FOR OPERATIONAL USE Page ${page}`;
const SOURCE = [
  HEADER(1),
  POLICY_SOURCE_TEXT,
  "",
  "6. Assembly Points",
  "On hearing the alarm, everyone must walk to “ASSEMBLY POINT A” and wait there for the warden.",
  "Anyone who notices missing, damaged or inaccessible extinguishers",
  "",
  HEADER(2),
  "must report it to the facilities coordinator promptly.",
].join("\n");

const CITATIONS = {
  straightQuotes: "On hearing the alarm, everyone must walk to \"ASSEMBLY POINT A\" and wait there for the warden.",
  pageSplit: "Anyone who notices missing, damaged or inaccessible extinguishers must report it to the facilities coordinator promptly.",
  formerExample: LIST_PROMPT_EXAMPLE_EXCERPT,
  ellipsis: "When the fire alarm sounds, stop work immediately … nearest safe exit and wait for the roll call.",
};

let db: AiJobDbFake;
const consoleSpies: jest.SpiedFunction<typeof console.log>[] = [];

function serve(overrides: Record<string, unknown> = {}) {
  mockCreate.mockImplementation(async (args) => {
    const name = args.text.format.name;
    return responsesApiResult(name in overrides ? overrides[name] : VALID_OUTPUT_BY_FORMAT[name]);
  });
}

function seed() {
  db.tables.policies.push({ id: "policy-1", company_id: "company-a", title: POLICY_TITLE });
  db.tables.policy_documents.push({ id: POLICY_DOCUMENT_ID, policy_id: "policy-1", company_id: "company-a", ...readyV2Source(SOURCE) });
  db.tables.ai_generation_jobs.push({
    ...sourcePinFor(SOURCE),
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
  });
}

async function runUntilSettled() {
  for (let pass = 0; pass < AI_JOB_MAX_ATTEMPTS + 2; pass += 1) {
    await processQueuedAiGenerationJobs({ now: db.now });
    db.advanceClock(60 * 60_000);
  }
}

const jobRow = () => db.tables.ai_generation_jobs.find((row) => row.id === "job-1")!;
const failCalls = () => db.rpcCalls.filter((call) => call.name === "fail_ai_generation_job");
const completeCalls = () => db.rpcCalls.filter((call) => call.name === "complete_ai_generation_job");
const auditOf = (action: string) => db.tables.audit_logs.find((row) => row.action === action);
const metadataOf = (action: string) => auditOf(action)?.metadata as Record<string, unknown> | undefined;
const sentryCalls = () => mockReportServerError.mock.calls.map(([error, context]) => ({ message: error instanceof Error ? error.message : String(error), context }));
const consoleOutput = () => JSON.stringify(consoleSpies.flatMap((spy) => spy.mock.calls));
/** Everything a run records: audit events, the job row, Sentry (message and tags), RPC calls, usage rows and console output. */
const everythingRecorded = () => JSON.stringify({
  audit: db.tables.audit_logs, job: jobRow(), sentry: sentryCalls(), rpc: db.rpcCalls, usage: db.tables.ai_usage_records, console: consoleOutput(),
});
const groundingRequest = () => mockCreate.mock.calls.map(([args]) => args).find((args) => args.text.format.name === "content_grounding_result");

/** No citation, no 16-character piece of one, no piece of the synthetic source section, no title or key. */
function expectNothingSensitiveRecorded(extra: readonly string[] = []) {
  const recorded = everythingRecorded();
  const synthetic = SOURCE.slice(SOURCE.indexOf("6. Assembly Points"));
  for (const text of [...Object.values(CITATIONS), synthetic, EXCERPTS.scope]) {
    for (let i = 0; i + 16 <= text.length; i += 8) expect(recorded).not.toContain(text.slice(i, i + 16));
  }
  for (const secret of [POLICY_TITLE, API_KEY, "NOT FOR OPERATIONAL USE", ...extra]) expect(recorded).not.toContain(secret);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockReset();
  mockCitationBuilder.throwWith = null;
  db = createAiJobDbFake();
  mockDb.current = db;
  (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider(API_KEY, "gpt-test"));
  for (const method of ["log", "info", "warn", "error", "debug"] as const) consoleSpies.push(jest.spyOn(console, method).mockImplementation(() => undefined));
});

afterEach(() => {
  while (consoleSpies.length > 0) consoleSpies.pop()!.mockRestore();
});

describe("an invalid grounding citation (PROMPT_VERSION 1.9)", () => {
  const [scope] = validGroundingOutput.sourceReferences;
  const plantedReferences = [
    scope,
    { ...scope, sourceExcerpt: CITATIONS.straightQuotes },
    { ...scope, sourceExcerpt: CITATIONS.pageSplit },
    { ...scope, sourceExcerpt: CITATIONS.formerExample },
    { ...scope, sourceExcerpt: CITATIONS.ellipsis },
  ];

  it("still fails at validation, non-retryable, with nothing saved and quota reserved once, and records only safe diagnostics", async () => {
    serve({ content_grounding_result: { ...validGroundingOutput, sourceReferences: plantedReferences } });
    seed();

    await runUntilSettled();

    // Unchanged failure behaviour.
    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1, last_message: "Generation failed. Please retry." });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(mockCreate).toHaveBeenCalledTimes(8);
    expect(completeCalls()).toHaveLength(0);
    expect(db.tables.generated_content).toHaveLength(0);
    expect([...db.quotaCounters.values()]).toEqual([1, 1]);
    // The existing codes and diagnostics are retained.
    const metadata = metadataOf("AI Generation Failed")!;
    expect(metadata).toMatchObject({
      failureStage: "validation",
      failureCode: "grounding_reference_invalid",
      groundingDecision: { outcome: "eligible", reasons: [] },
      validationDiagnostics: {
        version: 1, check: "grounding_reference_invalid", failedCount: 4, truncated: false,
        items: [1, 2, 3, 4].map((index) => ({ section: "grounding", index, reason: "excerpt_not_found" })),
      },
    });
    expect(sentryCalls()[0].message).toBe("Grounding reference verification failed: Grounding reference 2 source excerpt not found in source document.");
    expect(sentryCalls()[0].context).toMatchObject({ error_code: "grounding_reference_invalid" });

    // The new diagnostic: one entry per rejected citation, codes, booleans and bounded integers only.
    const off = {
      quoteVariantMatch: false, dashVariantMatch: false, quoteAndDashVariantMatch: false, pageMarkerRemovedMatch: false,
      generatedContentMatch: false, formerPromptExampleMatch: false, neutralPromptExampleMatch: false, containsEllipsis: false,
    };
    const citations = metadata.groundingCitationDiagnostics as { entries: Record<string, unknown>[] };
    expect(citations).toMatchObject({ version: 1, failedCount: 4, truncated: false });
    expect(citations.entries).toEqual([
      expect.objectContaining({ ...off, index: 1, reason: "excerpt_not_found", quoteVariantMatch: true, quoteAndDashVariantMatch: true }),
      expect.objectContaining({ ...off, index: 2, reason: "excerpt_not_found", pageMarkerRemovedMatch: true }),
      expect.objectContaining({ ...off, index: 3, reason: "excerpt_not_found", formerPromptExampleMatch: true }),
      expect.objectContaining({ ...off, index: 4, reason: "excerpt_not_found", containsEllipsis: true }),
    ]);
    for (const entry of citations.entries) {
      expect(Number.isInteger(entry.longestMatchPercent)).toBe(true);
      expect(entry.longestMatchPercent as number).toBeLessThanOrEqual(100);
    }
    expect(JSON.stringify(citations).length).toBeLessThan(4_000);

    // Never a Sentry tag, never in the job row; and no citation or source text anywhere.
    expect(JSON.stringify(sentryCalls().map((call) => call.context))).not.toMatch(/citation|quoteVariant|pageMarker|longestMatch/i);
    expect(JSON.stringify(jobRow())).not.toMatch(/quoteVariant|pageMarker|longestMatch/);
    expectNothingSensitiveRecorded();
  });

  it("a diagnostics failure changes nothing: same rejection, same code, no citation diagnostic", async () => {
    const BUILDER_MARKER = "BUILDER-FAILURE-MARKER-0a9d";
    mockCitationBuilder.throwWith = BUILDER_MARKER;
    serve({ content_grounding_result: { ...validGroundingOutput, sourceReferences: plantedReferences } });
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1, last_message: "Generation failed. Please retry." });
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(db.tables.generated_content).toHaveLength(0);
    expect([...db.quotaCounters.values()]).toEqual([1, 1]);
    const metadata = metadataOf("AI Generation Failed")!;
    expect(metadata).toMatchObject({ failureStage: "validation", failureCode: "grounding_reference_invalid", validationDiagnostics: { failedCount: 4 } });
    expect(metadata).not.toHaveProperty("groundingCitationDiagnostics");
    expect(sentryCalls()[0].message).toBe("Grounding reference verification failed: Grounding reference 2 source excerpt not found in source document.");
    expectNothingSensitiveRecorded([BUILDER_MARKER]);
  });

  it("exact citations are accepted and the job completes with no citation diagnostic", async () => {
    serve({ content_grounding_result: { ...validGroundingOutput, sourceReferences: [scope, { ...scope, sourceExcerpt: EXCERPTS.hazardReporting }] } });
    seed();

    await runUntilSettled();

    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    expect(completeCalls()).toHaveLength(1);
    expect(metadataOf("AI Generation Completed")).not.toHaveProperty("groundingCitationDiagnostics");
    expect(metadataOf("AI Generation Failed")).toBeUndefined();
  });

  it("other post-grounding failures carry no citation diagnostic", async () => {
    // A grounding gate that blocks (not a citation failure).
    serve({ content_grounding_result: { ...validGroundingOutput, grounded: false } });
    seed();

    await runUntilSettled();

    expect(metadataOf("AI Generation Failed")).toMatchObject({ failureStage: "grounding" });
    expect(metadataOf("AI Generation Failed")).not.toHaveProperty("groundingCitationDiagnostics");
  });

  it("sends the 1.9 grounding citation rules, without the former topical example", async () => {
    serve();
    seed();

    await runUntilSettled();

    const instructions = String(groundingRequest()!.instructions);
    expect(instructions.startsWith("PROMPT_VERSION=1.11\n")).toBe(true);
    expect(instructions).toContain("Never cite across a page header or footer.");
    expect(instructions).not.toContain(LIST_PROMPT_EXAMPLE_EXCERPT);
  });
});
