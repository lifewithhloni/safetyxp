import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";

/**
 * Phase 8 Stages 2D and 2D.2: usage classification and cost persistence. The real worker,
 * OpenAIProvider, usage service and pricing run; only `responses.create` and the database are faked,
 * and (for the priced cases only) the rate card is a synthetic test card. No network, OpenAI or
 * database access.
 */

type CreateArgs = { text: { format: { name: string } } };
const mockCreate = jest.fn<(args: CreateArgs, options?: unknown) => Promise<unknown>>();
const mockDb: { current: AiJobDbFake | null } = { current: null };
const mockReportServerError = jest.fn();
const mockPricing: { card: unknown } = { card: null };
/** Stage S2.2D: the fetch the provider gives the SDK (its kill-switch-guarded, send-counting fetch). */
const mockSdkFetch: { current: ((url: string, init?: object) => Promise<unknown>) | null } = { current: null };

jest.mock("openai", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation((...args: unknown[]) => {
    mockSdkFetch.current = (args[0] as { fetch?: (url: string, init?: object) => Promise<unknown> } | undefined)?.fetch ?? null;
    return { responses: { create: (args: CreateArgs, options?: unknown) => mockCreate(args, options) } };
  }),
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
// The real pricing, with the production card unless a test installs a synthetic one.
jest.mock("@/services/ai/ai-pricing", () => {
  const actual = jest.requireActual<typeof import("@/services/ai/ai-pricing")>("@/services/ai/ai-pricing");
  return { ...actual, priceUsage: (usage: Parameters<typeof actual.priceUsage>[0]) => actual.priceUsage(usage, (mockPricing.card ?? actual.AI_PRICING_RATE_CARD) as typeof actual.AI_PRICING_RATE_CARD) };
});

import { getAIProvider } from "@/services/ai/ai-provider-factory";
import { AI_JOB_MAX_ATTEMPTS, processQueuedAiGenerationJobs } from "./ai-job.service";
import { OpenAIProvider, usageFromResponse } from "@/services/ai/providers/openai.provider";
import { MockAIProvider } from "@/services/ai/mock-ai-provider";
import { AI_PRICING_RATE_CARD, type RateCard } from "@/services/ai/ai-pricing";
import { AiProviderBudgetError, markRequestSentWithoutUsage, usageFromError } from "@/services/ai/ai-provider-errors";
import { costColumnsFor, recordAiUsage, type AiUsageRecord } from "@/services/ai/ai-usage.service";
import type { PolicyAnalysis, PolicyDocumentMetadata } from "@/types/ai-content";
import { POLICY_DOCUMENT_ID, POLICY_SOURCE_TEXT, POLICY_TITLE, VALID_OUTPUT_BY_FORMAT, responsesApiResult } from "@/test/fixtures/openai-provider-responses";

const SNAPSHOT = "gpt-4.1-mini-2025-04-14"; // the model name responsesApiResult reports
const VERIFIED = { source: "test fixture (not a real price)", checkedOn: "2026-11-13" };
const TEST_CARD: RateCard = {
  version: "test-card.1",
  models: {
    "test-base-model": { inputPerMillionUsd: 2, cachedInputPerMillionUsd: 0.5, outputPerMillionUsd: 8, verified: VERIFIED },
    // Lets the estimate test prove that even a priced model name leaves estimates unpriced.
    mock: { inputPerMillionUsd: 1, outputPerMillionUsd: 1, verified: VERIFIED },
  },
  aliases: { [SNAPSHOT]: "test-base-model" },
};

let db: AiJobDbFake;
type UsageRow = { operation: string; model: string; input_tokens: number; output_tokens: number; estimated_cost: number | null; cost_basis: string; cost_qualifier: string | null; pricing_version: string | null };
const usageRows = () => db.tables.ai_usage_records as unknown as UsageRow[];
const auditUsage = (action: string) => (db.tables.audit_logs.find((row) => row.action === action) as { metadata: { usage?: Record<string, unknown> } } | undefined)?.metadata.usage;

function seed() {
  db.tables.policies.push({ id: "policy-1", company_id: "company-a", title: POLICY_TITLE });
  db.tables.policy_documents.push({ id: POLICY_DOCUMENT_ID, policy_id: "policy-1", company_id: "company-a", ...readyV2Source(POLICY_SOURCE_TEXT) });
  db.tables.ai_generation_jobs.push({
    // Stage 2E.3: created for this document's current source.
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

type Reply = Record<string, unknown> | null | Error;
/** Each response: the fixture payload with the given usage object (null: none), or a thrown error. */
function serve(usage: Reply | ((name: string) => Reply), overrides: Record<string, unknown> = {}) {
  mockCreate.mockImplementation(async (args) => {
    const name = args.text.format.name;
    const u = typeof usage === "function" ? usage(name) : usage;
    if (u instanceof Error) throw u;
    const base = name in overrides ? overrides[name] : responsesApiResult(VALID_OUTPUT_BY_FORMAT[name]);
    const rest = { ...(base as Record<string, unknown>) };
    delete rest.usage;
    return u === null ? rest : { ...rest, usage: u };
  });
}
/** A usage object; details are included only when given (undefined: absent from the response). */
const usageOf = (input: number, output: number, details: { cached?: number; writes?: number } = {}) => {
  const inputDetails = {
    ...(details.cached === undefined ? {} : { cached_tokens: details.cached }),
    ...(details.writes === undefined ? {} : { cache_write_tokens: details.writes }),
  };
  return {
    input_tokens: input, output_tokens: output, total_tokens: input + output,
    ...(Object.keys(inputDetails).length ? { input_tokens_details: inputDetails } : {}),
    output_tokens_details: { reasoning_tokens: 0 },
  };
};

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockReset();
  mockPricing.card = null;
  db = createAiJobDbFake();
  mockDb.current = db;
  (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider("sk-test-not-a-real-key", "gpt-test"));
});

// ---------------------------------------------------------------------------------------------
// Provider usage extraction
// ---------------------------------------------------------------------------------------------

describe("usageFromResponse", () => {
  it("keeps cached reads, cache writes and reasoning tokens apart", () => {
    expect(usageFromResponse({ model: "m", usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 25 }, output_tokens_details: { reasoning_tokens: 10 } } }))
      .toEqual({ reported: true, inputTokens: 100, outputTokens: 50, totalTokens: 150, cachedInputTokens: 40, cacheWriteTokens: 25, reasoningTokens: 10, model: "m" });
  });

  it.each([
    ["absent details", {}],
    ["null details", { input_tokens_details: null, output_tokens_details: null }],
    ["negative values", { input_tokens_details: { cached_tokens: -1, cache_write_tokens: -1 }, output_tokens_details: { reasoning_tokens: -1 } }],
    ["values above their parent count", { input_tokens_details: { cached_tokens: 101, cache_write_tokens: 101 }, output_tokens_details: { reasoning_tokens: 51 } }],
    ["fractional values", { input_tokens_details: { cached_tokens: 1.5, cache_write_tokens: 0.5 }, output_tokens_details: { reasoning_tokens: 0.5 } }],
  ])("reports null (not zero) for %s", (_label, details) => {
    expect(usageFromResponse({ model: "m", usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150, ...details } }))
      .toMatchObject({ reported: true, cachedInputTokens: null, cacheWriteTokens: null, reasoningTokens: null });
  });

  it("reports missing usage as missing, never as zero", () => {
    expect(usageFromResponse({ model: "m" })).toEqual({ reported: false, model: "m" });
    expect(usageFromResponse({ model: "m", usage: { output_tokens: 5 } })).toEqual({ reported: false, model: "m" });
  });
});

describe("failed requests (Stage 2D.2)", () => {
  it("a request that was sent but failed is accounted as attempted without usage, never as zero usage", () => {
    const error = new Error("synthetic 500");
    markRequestSentWithoutUsage(error, "gpt-test");
    expect(usageFromError(error)).toEqual({ reported: false, model: "gpt-test" });
  });

  it("a request that was never sent (refused for lack of budget) is not counted", async () => {
    expect(usageFromError(new AiProviderBudgetError(5_000))).toBeUndefined();
    const provider = new OpenAIProvider("sk-test-not-a-real-key", "gpt-test");
    provider.setRequestBudget({ deadline: 1_000, now: () => 1_000 });
    const metadata: PolicyDocumentMetadata = { id: "d", name: "t", type: "pdf", size: 1, uploadedAt: "", pages: 1, source: "test", status: "AI_GENERATED" };
    const analysis = { documentId: "d", pagesAnalyzed: 1, topics: [], estimatedReadingTimeMinutes: 5, majorSections: [], potentialAmbiguities: [], potentialSafetySensitiveStatements: [], status: "AI_GENERATED" } as PolicyAnalysis;
    const result = await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(result).toMatchObject({ success: false, failureKind: "deadline" });
    expect(result).not.toHaveProperty("usage");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("a request that throws is marked as sent, with its original error class kept", async () => {
    serve(new Error("synthetic network failure"));
    const provider = new OpenAIProvider("sk-test-not-a-real-key", "gpt-test");
    const metadata: PolicyDocumentMetadata = { id: "d", name: "t", type: "pdf", size: 1, uploadedAt: "", pages: 1, source: "test", status: "AI_GENERATED" };
    const result = await provider.analyzePolicy(metadata, POLICY_SOURCE_TEXT);
    expect(result).toMatchObject({ success: false, failureKind: "unknown", usage: { reported: false, model: "gpt-test" } });
  });
});

// ---------------------------------------------------------------------------------------------
// Persistence rules
// ---------------------------------------------------------------------------------------------

describe("recordAiUsage", () => {
  const base: AiUsageRecord = {
    companyId: "company-a", userId: "admin-1", policyId: "policy-1", operation: "generate_content:provider_reported",
    model: "gpt-test", inputTokens: 10, outputTokens: 5, estimatedCost: null, costBasis: "unpriced", costQualifier: "unknown_model", pricingVersion: "2026-11-13.unverified",
  };

  it("stores an unpriced row with a NULL cost (never zero), its reason and the card version", async () => {
    await recordAiUsage(base);
    expect(usageRows()).toEqual([expect.objectContaining({ estimated_cost: null, cost_basis: "unpriced", cost_qualifier: "unknown_model", pricing_version: "2026-11-13.unverified", input_tokens: 10, output_tokens: 5 })]);
  });

  it.each<["exact" | "upper_bound"]>([["exact"], ["upper_bound"]])("stores a rate-card row qualified %s with its cost and version", async (qualifier) => {
    await recordAiUsage({ ...base, estimatedCost: 0.0042, costBasis: "rate_card", costQualifier: qualifier, pricingVersion: "test-card.1" });
    expect(usageRows()[0]).toMatchObject({ estimated_cost: 0.0042, cost_basis: "rate_card", cost_qualifier: qualifier, pricing_version: "test-card.1" });
  });

  it.each([
    ["an unpriced row with a cost", { estimatedCost: 0 }],
    ["an unpriced row qualified as a price", { costQualifier: "exact" as const }],
    ["a rate-card row without a cost", { costBasis: "rate_card" as const, estimatedCost: null, costQualifier: "exact" as const }],
    ["a rate-card row with an unpriced reason", { costBasis: "rate_card" as const, estimatedCost: 0.1, pricingVersion: "v1" }],
    ["a rate-card row without a version", { costBasis: "rate_card" as const, estimatedCost: 0.1, costQualifier: "exact" as const, pricingVersion: null }],
    ["a negative cost", { costBasis: "rate_card" as const, estimatedCost: -0.1, costQualifier: "exact" as const, pricingVersion: "v1" }],
    ["a non-finite cost", { costBasis: "rate_card" as const, estimatedCost: Number.NaN, costQualifier: "exact" as const, pricingVersion: "v1" }],
    ["a malformed version", { pricingVersion: "v 1; drop" }],
  ])("refuses %s without writing anything", async (_label, change) => {
    await expect(recordAiUsage({ ...base, ...change })).rejects.toThrow("Refusing to record AI usage with an inconsistent cost basis.");
    expect(usageRows()).toEqual([]);
  });

  it("derives the cost columns from the rate card", () => {
    expect(costColumnsFor({ model: "gpt-test", tokenSource: "provider_reported", inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheWriteTokens: 0 }))
      .toMatchObject({ estimatedCost: null, costBasis: "unpriced", costQualifier: "unknown_model", pricingVersion: AI_PRICING_RATE_CARD.version });
  });
});

// ---------------------------------------------------------------------------------------------
// The worker: complete, partial, estimated and missing usage; cache reads and writes
// ---------------------------------------------------------------------------------------------

describe("worker usage records", () => {
  it("complete provider usage for a model without a verified rate: unpriced (unknown_model), cost NULL", async () => {
    serve(usageOf(1200, 800, { cached: 100, writes: 0 }));
    seed();
    await runUntilSettled();

    expect(usageRows()).toEqual([expect.objectContaining({
      operation: "generate_content:provider_reported", model: SNAPSHOT, input_tokens: 8 * 1200, output_tokens: 8 * 800,
      estimated_cost: null, cost_basis: "unpriced", cost_qualifier: "unknown_model", pricing_version: AI_PRICING_RATE_CARD.version,
    })]);
    expect(auditUsage("AI Generation Completed")).toMatchObject({
      source: "provider_reported", providerCalls: 8, reportedCalls: 8, cachedInputTokens: 800, cacheWriteTokens: 0,
      cost: { basis: "unpriced", usd: null, pricingVersion: AI_PRICING_RATE_CARD.version, qualifier: "unknown_model" },
    });
  });

  it("complete provider usage with a verified (synthetic) rate: an exact rate-card cost, cached reads at their rate", async () => {
    mockPricing.card = TEST_CARD;
    serve(usageOf(1200, 800, { cached: 100, writes: 0 }));
    seed();
    await runUntilSettled();

    // 8 x (1,100 x $2/M + 100 x $0.50/M + 800 x $8/M) = 8 x 0.00865
    expect(usageRows()[0]).toMatchObject({ operation: "generate_content:provider_reported", estimated_cost: 0.0692, cost_basis: "rate_card", cost_qualifier: "exact", pricing_version: "test-card.1" });
  });

  it("an upper-bound cost is labelled upper_bound when a call omitted its cached-read count (writes known zero)", async () => {
    mockPricing.card = TEST_CARD;
    serve((name) => (name === "policy_summary" ? usageOf(1200, 800, { writes: 0 }) : usageOf(1200, 800, { cached: 100, writes: 0 })));
    seed();
    await runUntilSettled();

    // 8 x (1,200 x $2/M + 800 x $8/M) = 8 x 0.0088
    expect(usageRows()[0]).toMatchObject({ estimated_cost: 0.0704, cost_basis: "rate_card", cost_qualifier: "upper_bound" });
    expect(auditUsage("AI Generation Completed")).toMatchObject({ cachedInputTokens: null, cost: { qualifier: "upper_bound" } });
  });

  it("non-zero cache writes keep the usage unpriced, and stay separate from cached reads", async () => {
    mockPricing.card = TEST_CARD;
    serve(usageOf(1200, 800, { cached: 100, writes: 50 }));
    seed();
    await runUntilSettled();

    expect(usageRows()[0]).toMatchObject({ estimated_cost: null, cost_basis: "unpriced", cost_qualifier: "unsupported_cache_writes" });
    expect(auditUsage("AI Generation Completed")).toMatchObject({ cachedInputTokens: 800, cacheWriteTokens: 400 });
  });

  it("missing cache-write data is not taken as zero: unpriced", async () => {
    mockPricing.card = TEST_CARD;
    serve((name) => (name === "lesson_list" ? usageOf(1200, 800, { cached: 100 }) : usageOf(1200, 800, { cached: 100, writes: 0 })));
    seed();
    await runUntilSettled();

    expect(usageRows()[0]).toMatchObject({ estimated_cost: null, cost_basis: "unpriced", cost_qualifier: "missing_cache_write_data" });
    expect(auditUsage("AI Generation Completed")).toMatchObject({ cacheWriteTokens: null });
  });

  it("partially reported usage keeps its tokens but is never priced (incomplete_usage), even with a verified rate", async () => {
    mockPricing.card = TEST_CARD;
    serve((name) => (name === "policy_summary" ? null : usageOf(1200, 800, { cached: 100, writes: 0 })));
    seed();
    await runUntilSettled();

    expect(usageRows()[0]).toMatchObject({ operation: "generate_content:partially_reported", input_tokens: 7 * 1200, estimated_cost: null, cost_basis: "unpriced", cost_qualifier: "incomplete_usage" });
    expect(auditUsage("AI Generation Completed")).toMatchObject({ source: "partially_reported", reportedCalls: 7, providerCalls: 8, cachedInputTokens: null, cacheWriteTokens: null });
  });

  it("estimated usage keeps its tokens but is never priced (estimated_tokens), even when the model has a rate", async () => {
    mockPricing.card = TEST_CARD; // prices "mock", to prove the estimate is still not priced
    (getAIProvider as jest.Mock).mockImplementation(() => new MockAIProvider());
    seed();
    await runUntilSettled();

    expect(usageRows()).toEqual([expect.objectContaining({ operation: "generate_content:estimated", model: "mock", estimated_cost: null, cost_basis: "unpriced", cost_qualifier: "estimated_tokens" })]);
    expect(usageRows()[0].input_tokens).toBeGreaterThan(0);
  });

  it("a failed provider call after reported calls makes the attempt partially reported, never complete", async () => {
    mockPricing.card = TEST_CARD;
    serve((name) => (name === "lesson_list" ? new Error("synthetic network failure") : usageOf(1200, 800, { cached: 100, writes: 0 })));
    seed();
    await runUntilSettled();

    expect(db.tables.ai_generation_jobs[0]).toMatchObject({ status: "FAILED" });
    expect(usageRows()).toEqual([expect.objectContaining({
      operation: "generate_content_failed:partially_reported", input_tokens: 2 * 1200, estimated_cost: null, cost_basis: "unpriced", cost_qualifier: "incomplete_usage",
    })]);
    expect((db.tables.audit_logs.find((row) => row.action === "AI Generation Failed") as { metadata: { usage: Record<string, unknown> } }).metadata.usage)
      .toMatchObject({ providerCalls: 3, reportedCalls: 2, source: "partially_reported" });
  });

  describe("Stage S2.2D: a send whose SDK retry the kill switch refused (R6)", () => {
    /**
     * Drives the provider's real guarded fetch (as the SDK would) for one format: a first send that
     * reaches the provider (a fake fetch answering 500), then the switch goes off and the guarded
     * fetch refuses the SDK's retry. The SDK's final error carries the refusal as its cause.
     */
    function serveR6For(r6Format: string, sends: { count: number }) {
      const fakeFetch = (async () => { sends.count += 1; return new Response("{}", { status: 500 }); }) as unknown as typeof fetch;
      (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider("sk-test-not-a-real-key", "gpt-test", { fetch: fakeFetch }));
      mockCreate.mockImplementation(async (args) => {
        const name = args.text.format.name;
        if (name !== r6Format) return { ...responsesApiResult(VALID_OUTPUT_BY_FORMAT[name]), usage: usageOf(1200, 800, { cached: 100, writes: 0 }) };
        await mockSdkFetch.current!("https://api.openai.test/v1/responses", { method: "POST", body: "{}" });
        delete process.env.AI_GENERATION_ENABLED;
        let refused: unknown;
        try { await mockSdkFetch.current!("https://api.openai.test/v1/responses", { method: "POST", body: "{}" }); } catch (error) { refused = error; }
        throw Object.assign(new Error("Connection error."), { cause: refused });
      });
    }
    const quotaTotal = () => [...db.quotaCounters.values()].reduce((sum, n) => sum + n, 0);

    it("after a reported step, the attempt is partially reported (incomplete_usage), never complete or priced", async () => {
      mockPricing.card = TEST_CARD; // a priced model: without S2.2D this attempt would be priced as exact
      const sends = { count: 0 };
      serveR6For("policy_summary", sends);
      seed();
      try {
        await processQueuedAiGenerationJobs({ now: db.now });
      } finally {
        process.env.AI_GENERATION_ENABLED = "true";
      }

      expect(sends.count).toBe(1); // one real send; the retry was refused before fetch
      expect(db.tables.ai_generation_jobs[0]).toMatchObject({ status: "QUEUED", attempt_count: 1 }); // S2.2B: attempt kept
      expect(usageRows()).toEqual([expect.objectContaining({
        operation: "generate_content_failed:partially_reported", input_tokens: 1200, output_tokens: 800,
        estimated_cost: null, cost_basis: "unpriced", cost_qualifier: "incomplete_usage",
      })]);
      expect(quotaTotal()).toBe(2); // one claim's reservations, never decremented
    });

    it("as the attempt's only send, nothing is invented: no usage row, no cost, attempt kept", async () => {
      mockPricing.card = TEST_CARD;
      const sends = { count: 0 };
      serveR6For("policy_analysis", sends);
      seed();
      try {
        await processQueuedAiGenerationJobs({ now: db.now });
      } finally {
        process.env.AI_GENERATION_ENABLED = "true";
      }

      expect(sends.count).toBe(1);
      expect(db.tables.ai_generation_jobs[0]).toMatchObject({ status: "QUEUED", attempt_count: 1 });
      expect(usageRows()).toEqual([]);
      expect(quotaTotal()).toBe(2);
    });
  });

  it("a failure with no usage at all creates no usage row (nothing fabricated)", async () => {
    serve(new Error("synthetic network failure"));
    seed();
    await runUntilSettled();

    expect(db.tables.ai_generation_jobs[0]).toMatchObject({ status: "FAILED" });
    expect(usageRows()).toEqual([]);
  });

  it("a failed attempt whose responses reported no usage creates no usage row", async () => {
    serve(null, { lesson_list: { ...responsesApiResult({ lessons: [] }) } });
    seed();
    await runUntilSettled();

    expect(usageRows()).toEqual([]);
  });

  it("writes no policy text, secrets or employee data into usage records", async () => {
    serve(usageOf(1200, 800, { cached: 100, writes: 0 }));
    seed();
    await runUntilSettled();
    expect(JSON.stringify(usageRows())).not.toMatch(/shift supervisor|sk-test|@/);
  });
});
