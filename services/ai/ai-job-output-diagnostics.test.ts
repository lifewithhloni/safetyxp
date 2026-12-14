import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";

/**
 * Invalid-JSON investigation (2026-12-11), worker level: an unusable grounding response (the 8th
 * and final call) still fails the job once, non-retryably, persisting nothing, exactly as before;
 * the failure audit now also carries the response's sanitised structural diagnostics
 * (metadata.providerOutputDiagnostics) and never any output or policy text.
 * The real OpenAIProvider and worker run; only `responses.create` and the database are faked.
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
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: (...args: unknown[]) => mockReportServerError(...args) }));
jest.mock("@/services/ai/ai-provider-factory", () => {
  const actual = jest.requireActual<typeof import("@/services/ai/ai-provider-factory")>("@/services/ai/ai-provider-factory");
  return { AIProviderConfigurationError: actual.AIProviderConfigurationError, assertAIProviderConfiguration: jest.fn(), getAIProvider: jest.fn() };
});

import { getAIProvider } from "@/services/ai/ai-provider-factory";
import { AI_JOB_MAX_ATTEMPTS, processQueuedAiGenerationJobs } from "./ai-job.service";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { sanitizeProviderOutputDiagnostics } from "@/services/ai/provider-output-diagnostics";
import {
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  VALID_OUTPUT_BY_FORMAT,
  responsesApiResult,
  validGroundingOutput,
} from "@/test/fixtures/openai-provider-responses";

const SENTINEL = "SENTINEL-CONTENT-7731";
const groundingJson = JSON.stringify(validGroundingOutput);
const withSentinel = JSON.stringify({ ...validGroundingOutput, issues: [{ message: SENTINEL, severity: "warning", category: "ambiguity" }] });

/**
 * A Responses API result with explicit output items. `responses.create` is mocked here, so the SDK's
 * addOutputText does not run: output_text is built the same way it does (parts joined with "").
 */
function resultWithMessages(messages: Array<{ texts: string[]; phase?: string; status?: string }>, extra: Record<string, unknown> = {}) {
  const output = messages.map((m, i) => ({
    id: `msg_${i}`, type: "message", role: "assistant", status: m.status ?? "completed", ...(m.phase ? { phase: m.phase } : {}),
    content: m.texts.map((text) => ({ type: "output_text", text, annotations: [] })),
  }));
  return {
    ...responsesApiResult(null, messages.flatMap((m) => m.texts).join("")),
    output,
    ...extra,
  };
}

let db: AiJobDbFake;

function serve(overrides: Record<string, unknown> = {}) {
  mockCreate.mockImplementation(async (args) => {
    const name = args.text.format.name;
    if (name in overrides) return overrides[name];
    return responsesApiResult(VALID_OUTPUT_BY_FORMAT[name]);
  });
}

function seed() {
  db.tables.policies.push({ id: "policy-1", company_id: "company-a", title: POLICY_TITLE });
  db.tables.policy_documents.push({ id: POLICY_DOCUMENT_ID, policy_id: "policy-1", company_id: "company-a", ...readyV2Source(POLICY_SOURCE_TEXT) });
  db.tables.ai_generation_jobs.push({
    ...sourcePinFor(POLICY_SOURCE_TEXT),
    id: "job-1", company_id: "company-a", policy_id: "policy-1", policy_document_id: POLICY_DOCUMENT_ID, campaign_id: null, created_by: "admin-1",
    status: "QUEUED", attempt_count: 0, claimed_at: null, lease_expires_at: null, next_attempt_at: null,
    generation_requested_at: db.iso(db.now() - 60_000), worker_token: null, created_at: db.iso(db.now() - 60_000),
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
const failedAudit = () => db.tables.audit_logs.find((row) => row.action === "AI Generation Failed") as { metadata: Record<string, unknown> } | undefined;

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockReset();
  db = createAiJobDbFake();
  mockDb.current = db;
  (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider("sk-test-not-a-real-key", "gpt-6-luna"));
});

describe("worker: unusable grounding responses record structural diagnostics", () => {
  it("a well-formed run still completes, with no diagnostics anywhere", async () => {
    serve({ content_grounding_result: resultWithMessages([{ texts: [groundingJson] }]) });
    seed();
    await runUntilSettled();
    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    expect(db.tables.generated_content).toHaveLength(9);
    expect(failedAudit()).toBeUndefined();
  });

  // PROMPT_VERSION 1.8 correction: this case used phase-labelled commentary + final_answer messages,
  // which are now resolved to the final answer (see the 1.8 block below). The joined-parts failure it
  // pins still applies to UNLABELLED messages, so it is kept with the phase labels removed.
  it("joined unlabelled messages: FAILED once at grounding, not retried, nothing saved, diagnostics recorded", async () => {
    serve({
      content_grounding_result: resultWithMessages([{ texts: [withSentinel] }, { texts: [groundingJson] }]),
    });
    seed();

    await runUntilSettled();

    // Behaviour unchanged: one attempt, non-retryable, eight calls, nothing persisted.
    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(mockCreate).toHaveBeenCalledTimes(8);
    expect(db.tables.generated_content).toEqual([]);

    const metadata = failedAudit()!.metadata;
    expect(metadata).toMatchObject({ failureStage: "grounding", failureCode: "invalid_json" });
    expect(metadata.providerOutputDiagnostics).toEqual({
      version: 1,
      responseStatus: "completed",
      outputStructure: "array",
      outputItemCount: 2,
      messageItemCount: 2,
      incompleteMessageCount: 0,
      commentaryMessageCount: 0,
      textPartCount: 2,
      refusalPartCount: 0,
      textPartsJoined: true,
      individuallyParsableTextPartCount: 2,
      outputTextMatchesTextParts: true,
      outputTextLength: withSentinel.length + groundingJson.length,
      leadingCharacter: "object_open",
      trailingCharacter: "object_close",
      jsonParse: { category: "trailing_content", position: withSentinel.length, positionAtPartBoundary: true, positionAtEndOfText: false },
    });
    expect(sanitizeProviderOutputDiagnostics(metadata.providerOutputDiagnostics)).toEqual(metadata.providerOutputDiagnostics);
    // The existing fields are unchanged; no grounding decision exists because nothing was evaluated.
    expect(metadata.groundingDecision).toBeUndefined();
    expect(metadata.validationDiagnostics).toBeUndefined();
    expect(mockReportServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ error_code: "invalid_json" }));
    // No model output or policy text anywhere in the audit or the error reports.
    const recorded = JSON.stringify([db.tables.audit_logs, mockReportServerError.mock.calls.map(([, context]) => context)]);
    expect(recorded).not.toContain(SENTINEL);
    expect(recorded).not.toContain(POLICY_SOURCE_TEXT.slice(0, 30));
  });

  it("truncated JSON in a completed response: recorded as ending mid-value, at the end of the text", async () => {
    serve({ content_grounding_result: resultWithMessages([{ texts: [withSentinel.slice(0, withSentinel.indexOf(SENTINEL) + 5)] }]) });
    seed();
    await runUntilSettled();
    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(failedAudit()!.metadata).toMatchObject({
      failureStage: "grounding",
      failureCode: "invalid_json",
      providerOutputDiagnostics: { textPartsJoined: false, jsonParse: { category: "unterminated_string", positionAtEndOfText: true } },
    });
    expect(JSON.stringify(db.tables.audit_logs)).not.toContain(SENTINEL);
  });

  it("a legacy-shaped response (output_text only, no output items) still records what it can", async () => {
    serve({ content_grounding_result: responsesApiResult(null, `${groundingJson}${groundingJson}`) });
    seed();
    await runUntilSettled();
    expect(failedAudit()!.metadata).toMatchObject({
      failureCode: "invalid_json",
      providerOutputDiagnostics: {
        outputStructure: "missing", outputItemCount: 0, textPartCount: 0, outputTextMatchesTextParts: false,
        jsonParse: { category: "trailing_content", position: groundingJson.length, positionAtPartBoundary: false },
      },
    });
  });

  it("valid JSON that fails the grounding schema: schema_validation_failed with diagnostics and no parse error", async () => {
    serve({ content_grounding_result: resultWithMessages([{ texts: [JSON.stringify({ grounded: true, note: SENTINEL })] }]) });
    seed();
    await runUntilSettled();
    const metadata = failedAudit()!.metadata;
    expect(metadata).toMatchObject({ failureStage: "grounding", failureCode: "schema_validation_failed" });
    expect(metadata.providerOutputDiagnostics).toMatchObject({ textPartCount: 1, individuallyParsableTextPartCount: 1 });
    expect((metadata.providerOutputDiagnostics as Record<string, unknown>).jsonParse).toBeUndefined();
    expect(JSON.stringify(db.tables.audit_logs)).not.toContain(SENTINEL);
  });
});

/**
 * PROMPT_VERSION 1.8 correction, worker level: phase-labelled responses resolve to the single
 * final_answer message; commentary is never parsed, saved, audited or reported. The live flashcard
 * failure (commentary plus a cut-off final message) still fails once, non-retryably.
 */
describe("worker: phase-labelled responses (PROMPT_VERSION 1.8 correction)", () => {
  const flashcardJson = JSON.stringify(VALID_OUTPUT_BY_FORMAT.flashcard_list);
  const flashcardDraft = JSON.stringify({
    flashcards: (VALID_OUTPUT_BY_FORMAT.flashcard_list as { flashcards: Array<Record<string, unknown>> }).flashcards.map((card) => ({ ...card, back: SENTINEL })),
  });
  const everythingRecorded = () => JSON.stringify([db.tables, mockReportServerError.mock.calls]);

  it("commentary JSON + final answer at grounding: completes from the final answer; the commentary is stored nowhere", async () => {
    serve({ content_grounding_result: resultWithMessages([{ texts: [withSentinel], phase: "commentary" }, { texts: [groundingJson], phase: "final_answer" }]) });
    seed();
    await runUntilSettled();
    expect(jobRow()).toMatchObject({ status: "READY_FOR_REVIEW", attempt_count: 1 });
    expect(db.tables.generated_content).toHaveLength(9);
    expect(failedAudit()).toBeUndefined();
    expect(everythingRecorded()).not.toContain(SENTINEL);
  });

  it("commentary JSON + final answer at flashcards (either order): completes, saving only the final answer's cards", async () => {
    for (const order of ["commentary-first", "final-first"] as const) {
      jest.clearAllMocks();
      db = createAiJobDbFake();
      mockDb.current = db;
      const messages = [{ texts: [flashcardDraft], phase: "commentary" }, { texts: [flashcardJson], phase: "final_answer" }];
      serve({ flashcard_list: resultWithMessages(order === "commentary-first" ? messages : [...messages].reverse()) });
      seed();
      await runUntilSettled();
      expect(jobRow()).toMatchObject({ status: "READY_FOR_REVIEW", attempt_count: 1 });
      expect(mockCreate).toHaveBeenCalledTimes(8);
      expect(everythingRecorded()).not.toContain(SENTINEL);
    }
  });

  it("the live flashcard failure: incomplete (max_output_tokens) with commentary — FAILED once at generation, not retried, nothing saved", async () => {
    serve({
      flashcard_list: resultWithMessages(
        [{ texts: [flashcardDraft.slice(0, 900)], phase: "commentary" }, { texts: [flashcardJson.slice(0, 700)], phase: "final_answer", status: "incomplete" }],
        { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
      ),
    });
    seed();
    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    // Flashcards are the 6th call; key rules and grounding are never sent.
    expect(mockCreate).toHaveBeenCalledTimes(6);
    expect(mockCreate.mock.calls.map(([args]) => args.text.format.name)).not.toContain("key_rule_list");
    expect(db.tables.generated_content).toEqual([]);
    const metadata = failedAudit()!.metadata;
    expect(metadata).toMatchObject({
      failureStage: "generation",
      failureCode: "max_output_tokens",
      usage: { providerCalls: 6, reportedCalls: 6 },
      providerOutputDiagnostics: { responseStatus: "incomplete", commentaryMessageCount: 1, incompleteMessageCount: 1, textPartsJoined: true, leadingCharacter: "object_open" },
    });
    expect(metadata.groundingDecision).toBeUndefined();
    expect(sanitizeProviderOutputDiagnostics(metadata.providerOutputDiagnostics)).toEqual(metadata.providerOutputDiagnostics);
    expect(everythingRecorded()).not.toContain(SENTINEL);
  });

  it.each([
    ["no final answer", [{ texts: [flashcardJson], phase: "commentary" }], "empty_output"],
    ["two final answers", [{ texts: [flashcardJson], phase: "final_answer" }, { texts: [flashcardJson], phase: "final_answer" }], "schema_validation_failed"],
    ["an invalid-JSON final answer", [{ texts: [flashcardDraft], phase: "commentary" }, { texts: [flashcardJson.slice(0, 300)], phase: "final_answer" }], "invalid_json"],
  ] as Array<[string, Array<{ texts: string[]; phase: string }>, string]>)("%s at flashcards: FAILED once, not retried, nothing saved, usage recorded", async (_label, messages, code) => {
    serve({ flashcard_list: resultWithMessages(messages) });
    seed();
    await runUntilSettled();
    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(mockCreate).toHaveBeenCalledTimes(6);
    expect(db.tables.generated_content).toEqual([]);
    expect(failedAudit()!.metadata).toMatchObject({ failureStage: "generation", failureCode: code, usage: { providerCalls: 6, reportedCalls: 6 } });
    expect(mockReportServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ error_code: code }));
    expect(everythingRecorded()).not.toContain(SENTINEL);
  });
});
