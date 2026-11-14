/**
 * Phase 8 Stage 2D: model-aware AI cost calculation.
 *
 * A versioned rate card maps explicitly named models (and explicit aliases, such as a dated model
 * snapshot) to per-million-token rates. There is no prefix matching, no default rate and no shared
 * rate for "similar" models: a model without a verified entry is UNPRICED, and its usage is recorded
 * with no cost (never a cost of zero).
 *
 * Rates must come from an authoritative pricing source and record where and when they were checked
 * (`verified`). None have been verified for this repository yet, so the production card below has
 * no priced models: every model is unpriced until a separately approved pricing-verification task
 * adds verified entries (and bumps `version`).
 *
 * Token counts are what the provider reported, or the worker's labelled estimate; the cost is always
 * a calculation from the card, never a figure the provider returned.
 *
 * Stage 2D.2: only complete provider-reported usage is priced. Estimated and partially reported
 * usage, and usage whose cache writes are non-zero or unreported, stay unpriced with a fixed reason.
 */

export type ModelRate = {
  /** USD per 1,000,000 uncached input tokens. */
  inputPerMillionUsd: number;
  /**
   * USD per 1,000,000 cached input (cache read) tokens; must not exceed inputPerMillionUsd (else the
   * rate is invalid). Omitted when the source states no cached rate.
   */
  cachedInputPerMillionUsd?: number;
  /** USD per 1,000,000 output tokens (reasoning tokens included). */
  outputPerMillionUsd: number;
  /** Where and when this rate was checked. Required: an unverified rate is never used. */
  verified: { source: string; checkedOn: string };
};

export type RateCard = {
  /** Recorded with every priced or unpriced row (ai_usage_records.pricing_version). */
  version: string;
  models: Readonly<Record<string, ModelRate>>;
  /** Explicit alias -> model key, e.g. a dated snapshot name. Exact matches only. */
  aliases: Readonly<Record<string, string>>;
};

/** Same rule as the ai_usage_records.pricing_version check constraint (migration 032). */
export const PRICING_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The production rate card. Deliberately empty: no OpenAI rate has been verified against an
 * authoritative source for this repository, and rates are never guessed.
 */
export const AI_PRICING_RATE_CARD: RateCard = {
  version: "2026-11-13.unverified",
  models: {},
  aliases: {},
};

/**
 * Where the token counts came from (the worker's AiUsageSource). Only "provider_reported" usage, in
 * which every request that was sent returned usage, can be priced (Stage 2D.2).
 */
export type TokenSource = "provider_reported" | "partially_reported" | "estimated";

export type UsageForPricing = {
  /** The model the provider reported (preferred), or the configured model name. */
  model: string | null | undefined;
  tokenSource: TokenSource;
  inputTokens: number;
  outputTokens: number;
  /**
   * Input tokens read from the provider's cache (part of inputTokens). Null or undefined when not
   * reported: all input is then priced at the uncached rate, which (with cache writes known to be
   * zero and a cached rate no higher than the input rate) is an upper bound, labelled as such.
   */
  cachedInputTokens?: number | null;
  /**
   * Input tokens written to the provider's cache. Null or undefined when not reported, which is not
   * proof that none were written: such usage is not priced (cache-write billing is not modelled).
   */
  cacheWriteTokens?: number | null;
};

export type UnpricedReason =
  | "unknown_model"
  | "invalid_usage"
  | "invalid_rate"
  | "missing_cached_rate"
  | "estimated_tokens"
  | "incomplete_usage"
  | "unsupported_cache_writes"
  | "missing_cache_write_data";

/** exact: every input was accounted for at its own rate. upper_bound: cached reads were not reported. */
export type PricedQualifier = "exact" | "upper_bound";

export type PricingResult =
  | { status: "priced"; costUsd: number; model: string; pricingVersion: string; qualifier: PricedQualifier }
  | { status: "unpriced"; reason: UnpricedReason; pricingVersion: string };

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
const isRate = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** The rate for `model` by exact name or explicit alias; undefined when there is none. */
export function resolveModelRate(model: string | null | undefined, card: RateCard = AI_PRICING_RATE_CARD): { model: string; rate: ModelRate } | undefined {
  if (typeof model !== "string" || model.length === 0) return undefined;
  const own = (record: Readonly<Record<string, unknown>>, key: string) => Object.prototype.hasOwnProperty.call(record, key);
  const key = own(card.models, model) ? model : own(card.aliases, model) ? card.aliases[model] : undefined;
  if (key === undefined || !own(card.models, key)) return undefined;
  return { model: key, rate: card.models[key] };
}

/**
 * The cost of one usage record from `card`, or why it cannot be priced. Deterministic: rates are
 * per million tokens, so tokens x rate is micro-USD, rounded once to a whole micro-dollar (six
 * decimal places, the precision stored in ai_usage_records.estimated_cost).
 */
export function priceUsage(usage: UsageForPricing, card: RateCard = AI_PRICING_RATE_CARD): PricingResult {
  const pricingVersion = card.version;
  const unpriced = (reason: UnpricedReason): PricingResult => ({ status: "unpriced", reason, pricingVersion });

  const cached = usage.cachedInputTokens ?? null;
  const cacheWrites = usage.cacheWriteTokens ?? null;
  if (
    !isCount(usage.inputTokens) || !isCount(usage.outputTokens)
    || (cached !== null && (!isCount(cached) || cached > usage.inputTokens))
    || (cacheWrites !== null && (!isCount(cacheWrites) || cacheWrites > usage.inputTokens))
  ) {
    return unpriced("invalid_usage");
  }

  // Stage 2D.2: only a complete provider report is a bill-like quantity. An estimate is a heuristic
  // and a partial report is a lower bound, whatever the model's rate.
  if (usage.tokenSource === "estimated") return unpriced("estimated_tokens");
  if (usage.tokenSource !== "provider_reported") return unpriced("incomplete_usage");

  const resolved = resolveModelRate(usage.model, card);
  if (!resolved) return unpriced("unknown_model");
  const { rate } = resolved;
  if (
    !isRate(rate.inputPerMillionUsd) || !isRate(rate.outputPerMillionUsd)
    || (rate.cachedInputPerMillionUsd !== undefined
      && (!isRate(rate.cachedInputPerMillionUsd) || rate.cachedInputPerMillionUsd > rate.inputPerMillionUsd))
    || !rate.verified || !rate.verified.source || !rate.verified.checkedOn
  ) {
    return unpriced("invalid_rate");
  }

  // Cache writes are billed by rules the card does not model: unknown or non-zero writes are unpriced.
  if (cacheWrites === null) return unpriced("missing_cache_write_data");
  if (cacheWrites > 0) return unpriced("unsupported_cache_writes");

  // Cached reads need their own rate; pricing them at the uncached rate would overstate a known
  // discount, and guessing a discount would understate the cost.
  if (cached !== null && cached > 0 && rate.cachedInputPerMillionUsd === undefined) {
    return unpriced("missing_cached_rate");
  }
  const cachedTokens = cached ?? 0;
  const microUsd =
    (usage.inputTokens - cachedTokens) * rate.inputPerMillionUsd
    + cachedTokens * (rate.cachedInputPerMillionUsd ?? rate.inputPerMillionUsd)
    + usage.outputTokens * rate.outputPerMillionUsd;
  const costUsd = Math.round(microUsd) / 1_000_000;

  // Unreported cached reads were priced at the input rate, which the rate check above guarantees is
  // at least the cached rate: the cost is an upper bound, and is labelled so.
  return { status: "priced", costUsd, model: resolved.model, pricingVersion, qualifier: cached === null ? "upper_bound" : "exact" };
}
