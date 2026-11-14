import { describe, expect, it } from "@jest/globals";
import {
  AI_PRICING_RATE_CARD,
  PRICING_VERSION_PATTERN,
  priceUsage,
  resolveModelRate,
  type RateCard,
  type UsageForPricing,
} from "@/services/ai/ai-pricing";

// Phase 8 Stages 2D and 2D.2: model-aware pricing. The rates below are synthetic test values (round
// numbers on fictitious model names), not real OpenAI prices; the production card has no verified rates.

const VERIFIED = { source: "test fixture (not a real price)", checkedOn: "2026-11-13" };
const CARD: RateCard = {
  version: "test-card.1",
  models: {
    "test-model-a": { inputPerMillionUsd: 2, cachedInputPerMillionUsd: 0.5, outputPerMillionUsd: 8, verified: VERIFIED },
    "test-model-b": { inputPerMillionUsd: 0.3, outputPerMillionUsd: 1.2, verified: VERIFIED },
    "test-model-bad": { inputPerMillionUsd: -1, outputPerMillionUsd: 1, verified: VERIFIED },
    "test-model-unverified": { inputPerMillionUsd: 1, outputPerMillionUsd: 1, verified: { source: "", checkedOn: "" } },
    "test-model-cached-above-input": { inputPerMillionUsd: 1, cachedInputPerMillionUsd: 1.5, outputPerMillionUsd: 2, verified: VERIFIED },
    "test-model-cached-equal-input": { inputPerMillionUsd: 1, cachedInputPerMillionUsd: 1, outputPerMillionUsd: 2, verified: VERIFIED },
  },
  aliases: { "test-model-a-2026-01-01": "test-model-a", "alias-to-nothing": "missing-model" },
};

/** A complete provider report with known cache reads (0) and cache writes (0), unless overridden. */
const complete = (usage: Partial<UsageForPricing> & Pick<UsageForPricing, "model">): UsageForPricing => ({
  tokenSource: "provider_reported", inputTokens: 10, outputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, ...usage,
});

describe("production rate card", () => {
  it("prices nothing until rates are verified: every model is unpriced, never zero", () => {
    expect(AI_PRICING_RATE_CARD.models).toEqual({});
    expect(AI_PRICING_RATE_CARD.aliases).toEqual({});
    for (const model of ["gpt-4.1-mini", "gpt-4.1-mini-2025-04-14", "gpt-test", "mock"]) {
      expect(priceUsage(complete({ model, inputTokens: 1000, outputTokens: 500 }))).toEqual({
        status: "unpriced", reason: "unknown_model", pricingVersion: AI_PRICING_RATE_CARD.version,
      });
    }
  });

  it("has a version the database accepts, and every entry it may ever hold records its provenance", () => {
    expect(PRICING_VERSION_PATTERN.test(AI_PRICING_RATE_CARD.version)).toBe(true);
    for (const rate of Object.values(AI_PRICING_RATE_CARD.models)) {
      expect(rate.verified.source.length).toBeGreaterThan(0);
      expect(rate.verified.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      if (rate.cachedInputPerMillionUsd !== undefined) expect(rate.cachedInputPerMillionUsd).toBeLessThanOrEqual(rate.inputPerMillionUsd);
    }
  });
});

describe("model lookup", () => {
  it("finds an explicit model and an explicit alias only", () => {
    expect(resolveModelRate("test-model-a", CARD)?.model).toBe("test-model-a");
    expect(resolveModelRate("test-model-a-2026-01-01", CARD)?.model).toBe("test-model-a");
  });

  it.each([
    ["an unknown model", "test-model-c"],
    ["a prefix of a known model", "test-model"],
    ["a dated name that is not an explicit alias", "test-model-a-2026-02-02"],
    ["a different case", "TEST-MODEL-A"],
    ["an alias to a model the card does not price", "alias-to-nothing"],
    ["an inherited object key", "toString"],
    ["an empty name", ""],
    ["no model", null],
  ])("treats %s as unknown", (_label, model) => {
    expect(resolveModelRate(model, CARD)).toBeUndefined();
    expect(priceUsage(complete({ model }), CARD)).toEqual({ status: "unpriced", reason: "unknown_model", pricingVersion: "test-card.1" });
  });

  it("does not assume models share rates", () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    expect(priceUsage(complete({ ...usage, model: "test-model-a" }), CARD)).toMatchObject({ costUsd: 10 });
    expect(priceUsage(complete({ ...usage, model: "test-model-b" }), CARD)).toMatchObject({ costUsd: 1.5 });
  });

  it("refuses an invalid or unverified rate instead of using it", () => {
    expect(priceUsage(complete({ model: "test-model-bad" }), CARD)).toMatchObject({ status: "unpriced", reason: "invalid_rate" });
    expect(priceUsage(complete({ model: "test-model-unverified" }), CARD)).toMatchObject({ status: "unpriced", reason: "invalid_rate" });
  });

  it("rejects a cached-input rate above the normal input rate (Stage 2D.2), and accepts an equal one", () => {
    expect(priceUsage(complete({ model: "test-model-cached-above-input" }), CARD)).toMatchObject({ status: "unpriced", reason: "invalid_rate" });
    expect(priceUsage(complete({ model: "test-model-cached-equal-input" }), CARD)).toMatchObject({ status: "priced" });
  });
});

describe("only complete provider-reported usage is priced (Stage 2D.2)", () => {
  it("prices complete provider-reported usage with a verified rate", () => {
    expect(priceUsage(complete({ model: "test-model-a", inputTokens: 1500, outputTokens: 900 }), CARD)).toEqual({
      status: "priced", costUsd: 0.0102, model: "test-model-a", pricingVersion: "test-card.1", qualifier: "exact",
    });
  });

  it("never prices estimated tokens, even for a model with a verified rate", () => {
    expect(priceUsage(complete({ model: "test-model-a", tokenSource: "estimated" }), CARD)).toEqual({ status: "unpriced", reason: "estimated_tokens", pricingVersion: "test-card.1" });
  });

  it("never prices partially reported usage (a lower bound, not a bill)", () => {
    expect(priceUsage(complete({ model: "test-model-a", tokenSource: "partially_reported" }), CARD)).toEqual({ status: "unpriced", reason: "incomplete_usage", pricingVersion: "test-card.1" });
  });

  it("checks the token source before the model: an estimate is unpriced as an estimate", () => {
    expect(priceUsage(complete({ model: "mock", tokenSource: "estimated" }), CARD)).toMatchObject({ reason: "estimated_tokens" });
  });
});

describe("cache reads and cache writes (Stage 2D.2)", () => {
  it("prices cached reads at the cached rate", () => {
    // 1,000 uncached x $2/M + 500 cached x $0.50/M + 900 output x $8/M = 0.002 + 0.00025 + 0.0072
    expect(priceUsage(complete({ model: "test-model-a", inputTokens: 1500, outputTokens: 900, cachedInputTokens: 500 }), CARD)).toMatchObject({ status: "priced", costUsd: 0.00945, qualifier: "exact" });
  });

  it("does not treat cache writes as cached reads: any non-zero cache write is unpriced", () => {
    expect(priceUsage(complete({ model: "test-model-a", inputTokens: 1500, cachedInputTokens: 0, cacheWriteTokens: 1 }), CARD)).toMatchObject({ status: "unpriced", reason: "unsupported_cache_writes" });
    expect(priceUsage(complete({ model: "test-model-a", inputTokens: 1500, cachedInputTokens: 500, cacheWriteTokens: 300 }), CARD)).toMatchObject({ status: "unpriced", reason: "unsupported_cache_writes" });
  });

  it.each([["unreported (undefined)", undefined], ["unreported (null)", null]])("treats cache writes that are %s as unknown, not zero", (_label, cacheWriteTokens) => {
    expect(priceUsage(complete({ model: "test-model-a", cacheWriteTokens }), CARD)).toMatchObject({ status: "unpriced", reason: "missing_cache_write_data" });
  });

  it("labels the cost an upper bound when cached reads were not reported (cache writes known to be zero)", () => {
    const expected = { status: "priced", costUsd: 0.0102, qualifier: "upper_bound" };
    expect(priceUsage(complete({ model: "test-model-a", inputTokens: 1500, outputTokens: 900, cachedInputTokens: null }), CARD)).toMatchObject(expected);
    expect(priceUsage(complete({ model: "test-model-a", inputTokens: 1500, outputTokens: 900, cachedInputTokens: undefined }), CARD)).toMatchObject(expected);
  });

  it("is unpriced when cached reads were used but the model has no cached rate", () => {
    expect(priceUsage(complete({ model: "test-model-b", inputTokens: 1500, outputTokens: 900, cachedInputTokens: 500 }), CARD)).toMatchObject({ status: "unpriced", reason: "missing_cached_rate" });
    // ...but zero cached reads need no cached rate.
    expect(priceUsage(complete({ model: "test-model-b", inputTokens: 1500, outputTokens: 900 }), CARD)).toMatchObject({ status: "priced", qualifier: "exact" });
  });
});

describe("cost calculation", () => {
  it("rounds once, to a whole micro-dollar (six decimal places)", () => {
    // 1 input token x $0.30/M = 0.3 micro-dollars -> 0; 3 x 0.3 + 1 x 1.2 = 2.1 -> 2 micro-dollars.
    expect(priceUsage(complete({ model: "test-model-b", inputTokens: 1, outputTokens: 0 }), CARD)).toMatchObject({ costUsd: 0 });
    expect(priceUsage(complete({ model: "test-model-b", inputTokens: 3, outputTokens: 1 }), CARD)).toMatchObject({ costUsd: 0.000002 });
    // Large counts stay exact to the micro-dollar.
    expect(priceUsage(complete({ model: "test-model-b", inputTokens: 123_456_789, outputTokens: 98_765_432 }), CARD)).toMatchObject({ costUsd: 155.555555 });
  });

  it("prices zero usage as zero only for a priced model", () => {
    expect(priceUsage(complete({ model: "test-model-a", inputTokens: 0, outputTokens: 0 }), CARD)).toMatchObject({ status: "priced", costUsd: 0 });
    expect(priceUsage(complete({ model: "unknown", inputTokens: 0, outputTokens: 0 }), CARD)).toMatchObject({ status: "unpriced" });
  });

  it.each([
    ["negative input tokens", { inputTokens: -1 }],
    ["negative output tokens", { outputTokens: -1 }],
    ["fractional tokens", { inputTokens: 1.5 }],
    ["NaN tokens", { inputTokens: Number.NaN }],
    ["infinite tokens", { inputTokens: Number.POSITIVE_INFINITY }],
    ["more cached than input tokens", { inputTokens: 10, cachedInputTokens: 11 }],
    ["negative cached tokens", { cachedInputTokens: -1 }],
    ["more cache writes than input tokens", { inputTokens: 10, cacheWriteTokens: 11 }],
    ["negative cache writes", { cacheWriteTokens: -1 }],
    ["non-numeric tokens", { inputTokens: "10" as unknown as number }],
  ])("is unpriced for %s", (_label, usage) => {
    expect(priceUsage(complete({ model: "test-model-a", ...usage }), CARD)).toEqual({ status: "unpriced", reason: "invalid_usage", pricingVersion: "test-card.1" });
  });
});
