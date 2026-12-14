import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";

/**
 * PROMPT_VERSION 1.10 (options A + C), job level: a key rule that cites a too-short summary sentence still
 * fails the job at validation exactly as before (source_excerpt_invalid, non-retryable, nothing persisted,
 * quota reserved once), and the worker additionally records privacy-safe item citation diagnostics in the
 * failure audit only. The real OpenAIProvider and worker run against fixtures; only the HTTP client and the
 * database are faked. No network access, no OpenAI.
 */

type CreateArgs = { instructions?: string; text: { format: { name: string } } };
const mockCreate = jest.fn<(args: CreateArgs, options?: unknown) => Promise<unknown>>();
const mockDb: { current: AiJobDbFake | null } = { current: null };
const mockReportServerError = jest.fn();
const mockItemBuilder: { throwWith: string | null } = { throwWith: null };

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
jest.mock("@/services/ai/item-citation-diagnostics", () => {
  const actual = jest.requireActual<typeof import("@/services/ai/item-citation-diagnostics")>("@/services/ai/item-citation-diagnostics");
  return {
    ...actual,
    buildItemCitationDiagnostics: (...args: Parameters<typeof actual.buildItemCitationDiagnostics>) => {
      if (mockItemBuilder.throwWith) throw new Error(mockItemBuilder.throwWith);
      return actual.buildItemCitationDiagnostics(...args);
    },
  };
});

import { getAIProvider } from "@/services/ai/ai-provider-factory";
import { AI_JOB_MAX_ATTEMPTS, processQueuedAiGenerationJobs } from "./ai-job.service";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { KEY_RULE_CITATION_RULES, KEY_RULE_EXACT_COPY_RULES } from "@/services/ai/prompts/key-rule.prompt";
import { GROUNDING_CITATION_RULES } from "@/services/ai/prompts/grounding.prompt";
import {
  EXCERPTS,
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  VALID_OUTPUT_BY_FORMAT,
  responsesApiResult,
  validKeyRuleListOutput,
} from "@/test/fixtures/openai-provider-responses";

const API_KEY = "sk-test-not-a-real-key";

// The fixture policy plus a synthetic key rules summary of short sentences (5, 6 and 6 words). Every
// fixture excerpt is still in it, so only the planted citation fails.
const SOURCE = [
  POLICY_SOURCE_TEXT,
  "",
  "6. Key rules summary",
  "Fire doors must stay closed. Use the stairs during an evacuation. Report every hazard before leaving.",
].join("\n");
const SHORT_SUMMARY_SENTENCE = "Use the stairs during an evacuation.";
const PLANTED_RULE = "Leave by the stairs in an evacuation.";

let db: AiJobDbFake;
const consoleSpies: jest.SpiedFunction<typeof console.log>[] = [];

type KeyRule = (typeof validKeyRuleListOutput.keyRules)[number];
function keyRulesWithPlantedCitation(excerpt: string) {
  return {
    ...validKeyRuleListOutput,
    keyRules: validKeyRuleListOutput.keyRules.map((rule: KeyRule, index: number) => index === 2
      ? { ...rule, rule: PLANTED_RULE, sourceReference: { ...rule.sourceReference, section: "6. Key rules summary", sourceExcerpt: excerpt } }
      : rule),
  };
}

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
const requestFor = (format: string) => mockCreate.mock.calls.map(([args]) => args).find((args) => args.text.format.name === format);

/** No citation, no 16-character piece of one, no piece of the synthetic summary, no rule text, title or key. */
function expectNothingSensitiveRecorded(extra: readonly string[] = []) {
  const recorded = everythingRecorded();
  const synthetic = SOURCE.slice(SOURCE.indexOf("6. Key rules summary"));
  for (const text of [SHORT_SUMMARY_SENTENCE, PLANTED_RULE, synthetic, EXCERPTS.scope, EXCERPTS.fireDoors]) {
    for (let i = 0; i + 16 <= text.length; i += 4) expect(recorded).not.toContain(text.slice(i, i + 16));
  }
  for (const secret of [POLICY_TITLE, API_KEY, ...extra]) expect(recorded).not.toContain(secret);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockReset();
  mockItemBuilder.throwWith = null;
  db = createAiJobDbFake();
  mockDb.current = db;
  (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider(API_KEY, "gpt-test"));
  for (const method of ["log", "info", "warn", "error", "debug"] as const) consoleSpies.push(jest.spyOn(console, method).mockImplementation(() => undefined));
});

afterEach(() => {
  while (consoleSpies.length > 0) consoleSpies.pop()!.mockRestore();
});

describe("a too-short key-rule citation (PROMPT_VERSION 1.10)", () => {
  it("still fails at validation, non-retryable, with nothing saved and quota reserved once, and records only safe diagnostics", async () => {
    serve({ key_rule_list: keyRulesWithPlantedCitation(SHORT_SUMMARY_SENTENCE) });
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
    const metadata = metadataOf("AI Generation Failed")!;
    expect(metadata).toMatchObject({
      failureStage: "validation",
      failureCode: "source_excerpt_invalid",
      validationDiagnostics: {
        version: 1, check: "source_excerpt_invalid", failedCount: 1, truncated: false,
        items: [{ section: "keyRules", index: 2, reason: "excerpt_too_short" }],
      },
    });
    expect(sentryCalls()[0].message).toBe("Source excerpt verification failed: Key rule 3 source excerpt is shorter than 8 words.");
    expect(sentryCalls()[0].context).toMatchObject({ error_code: "source_excerpt_invalid" });

    // The new diagnostic: codes, booleans and bounded integers only.
    expect(metadata.itemCitationDiagnostics).toEqual({
      version: 1, failedCount: 1, truncated: false,
      entries: [{
        section: "keyRules", index: 2, reason: "excerpt_too_short", wordCount: 6,
        verbatimInSource: true, containingSentenceWordCount: 6, adjacentSentenceReachesMinimum: true,
      }],
    });
    expect(metadata).not.toHaveProperty("groundingCitationDiagnostics");

    // Never a Sentry tag, never in the job row; and no citation, rule or source text anywhere.
    expect(JSON.stringify(sentryCalls().map((call) => call.context))).not.toMatch(/itemCitation|verbatimInSource|containingSentence|adjacentSentence/i);
    expect(JSON.stringify(jobRow())).not.toMatch(/itemCitation|verbatimInSource|containingSentence|adjacentSentence/);
    expectNothingSensitiveRecorded();
  });

  it("a paraphrased citation is described as not verbatim, with no sentence fields", async () => {
    serve({ key_rule_list: keyRulesWithPlantedCitation("Always use the stairs and never the lifts when you evacuate the building.") });
    seed();

    await runUntilSettled();

    const metadata = metadataOf("AI Generation Failed")!;
    expect(metadata).toMatchObject({ failureCode: "source_excerpt_invalid" });
    expect((metadata.itemCitationDiagnostics as { entries: unknown[] }).entries).toEqual([{
      section: "keyRules", index: 2, reason: "excerpt_not_found", wordCount: 13,
      verbatimInSource: false, containingSentenceWordCount: null, adjacentSentenceReachesMinimum: null,
    }]);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect([...db.quotaCounters.values()]).toEqual([1, 1]);
  });

  it("a diagnostics failure changes nothing: same rejection, same code, no item citation diagnostic", async () => {
    const BUILDER_MARKER = "ITEM-BUILDER-FAILURE-MARKER-5c1e";
    mockItemBuilder.throwWith = BUILDER_MARKER;
    serve({ key_rule_list: keyRulesWithPlantedCitation(SHORT_SUMMARY_SENTENCE) });
    seed();

    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1, last_message: "Generation failed. Please retry." });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(mockCreate).toHaveBeenCalledTimes(8);
    expect(db.tables.generated_content).toHaveLength(0);
    expect([...db.quotaCounters.values()]).toEqual([1, 1]);
    const metadata = metadataOf("AI Generation Failed")!;
    expect(metadata).toMatchObject({ failureStage: "validation", failureCode: "source_excerpt_invalid", validationDiagnostics: { failedCount: 1 } });
    expect(metadata).not.toHaveProperty("itemCitationDiagnostics");
    expect(sentryCalls()[0].message).toBe("Source excerpt verification failed: Key rule 3 source excerpt is shorter than 8 words.");
    expectNothingSensitiveRecorded([BUILDER_MARKER]);
  });

  it("exact citations are accepted and the job completes with no item citation diagnostic", async () => {
    serve();
    seed();

    await runUntilSettled();

    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    expect(completeCalls()).toHaveLength(1);
    expect(metadataOf("AI Generation Completed")).not.toHaveProperty("itemCitationDiagnostics");
    expect(metadataOf("AI Generation Failed")).toBeUndefined();
  });

  it("other validation failures carry no item citation diagnostic", async () => {
    // A key rule with a genuine excerpt that is not about the rule (key_rule_relevance_failed).
    serve({ key_rule_list: keyRulesWithPlantedCitation(EXCERPTS.hotWorkPermit) });
    seed();

    await runUntilSettled();

    expect(metadataOf("AI Generation Failed")).toMatchObject({ failureStage: "validation", failureCode: "key_rule_relevance_failed" });
    expect(metadataOf("AI Generation Failed")).not.toHaveProperty("itemCitationDiagnostics");
  });

  it("sends the 1.10 and 1.11 key-rule citation rules to the key-rule request only; grounding keeps its 1.9 rules", async () => {
    serve();
    seed();

    await runUntilSettled();

    const block = KEY_RULE_CITATION_RULES.join("\n");
    const keyRules = String(requestFor("key_rule_list")!.instructions);
    expect(keyRules.startsWith("PROMPT_VERSION=1.11\n")).toBe(true);
    expect(keyRules).toContain(block);
    expect(keyRules).not.toContain(SOURCE.slice(SOURCE.indexOf("6. Key rules summary")));
    // PROMPT_VERSION 1.11: the exact-copy rules follow the 1.10 block in the key-rule request only.
    expect(keyRules).toContain(`${block}\n${KEY_RULE_EXACT_COPY_RULES.join("\n")}`);
    for (const [args] of mockCreate.mock.calls) {
      if (args.text.format.name === "key_rule_list") continue;
      expect(String(args.instructions)).not.toContain(KEY_RULE_CITATION_RULES[0]);
      for (const line of KEY_RULE_EXACT_COPY_RULES) expect(String(args.instructions)).not.toContain(line);
    }
    expect(String(requestFor("content_grounding_result")!.instructions)).toContain(GROUNDING_CITATION_RULES);
  });
});
