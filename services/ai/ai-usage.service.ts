import { supabaseAdmin } from "@/lib/supabase/admin";
import {
  PRICING_VERSION_PATTERN,
  priceUsage,
  type PricedQualifier,
  type PricingResult,
  type UnpricedReason,
  type UsageForPricing,
} from "@/services/ai/ai-pricing";

/**
 * How ai_usage_records.estimated_cost was obtained (migration 032):
 * - legacy_flat_rate: rows written before Stage 2D, priced at the old flat rate for every model.
 *   Kept as they are; never re-priced.
 * - rate_card: calculated from a verified rate in the rate card named by pricing_version.
 * - unpriced: the usage could not be priced; the cost is NULL, never zero. The tokens are still
 *   recorded.
 * Stage 2D.2 (migration 033) adds cost_qualifier: for rate_card rows "exact" or "upper_bound"; for
 * unpriced rows the reason (estimated_tokens, incomplete_usage, unknown_model, ...); NULL for legacy.
 * The token counts' own source (provider-reported, partially reported or estimated) is also in the
 * operation suffix (see AiUsageSource in ai-job.service.ts).
 */
export type AiCostBasis = "legacy_flat_rate" | "rate_card" | "unpriced";
export type AiCostQualifier = PricedQualifier | UnpricedReason;

const PRICED_QUALIFIERS: readonly string[] = ["exact", "upper_bound"] satisfies PricedQualifier[];
const UNPRICED_REASONS: readonly string[] = [
  "unknown_model", "invalid_usage", "invalid_rate", "missing_cached_rate",
  "estimated_tokens", "incomplete_usage", "unsupported_cache_writes", "missing_cache_write_data",
] satisfies UnpricedReason[];

export type AiUsageRecord = {
  companyId: string;
  userId: string;
  policyId: string;
  operation: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** USD, or null when unpriced. Never a stand-in zero. */
  estimatedCost: number | null;
  costBasis: Exclude<AiCostBasis, "legacy_flat_rate">;
  /** rate_card: exact or upper_bound; unpriced: why it is unpriced. */
  costQualifier: AiCostQualifier;
  /** The rate card consulted (rate_card: required; unpriced: the card that was consulted). */
  pricingVersion: string | null;
};

/** The cost columns for one usage record, from the rate card. */
export function costColumnsFor(usage: UsageForPricing): {
  estimatedCost: number | null;
  costBasis: AiUsageRecord["costBasis"];
  costQualifier: AiCostQualifier;
  pricingVersion: string;
  pricing: PricingResult;
} {
  const pricing = priceUsage(usage);
  return pricing.status === "priced"
    ? { estimatedCost: pricing.costUsd, costBasis: "rate_card", costQualifier: pricing.qualifier, pricingVersion: pricing.pricingVersion, pricing }
    : { estimatedCost: null, costBasis: "unpriced", costQualifier: pricing.reason, pricingVersion: pricing.pricingVersion, pricing };
}

/** The same rules as the check constraints of migrations 032 and 033, so an inconsistent row is never sent. */
function assertConsistentCost(record: AiUsageRecord) {
  const versionOk = record.pricingVersion === null || PRICING_VERSION_PATTERN.test(record.pricingVersion);
  const consistent = record.costBasis === "unpriced"
    ? record.estimatedCost === null && UNPRICED_REASONS.includes(record.costQualifier)
    : record.costBasis === "rate_card"
      && typeof record.estimatedCost === "number" && Number.isFinite(record.estimatedCost) && record.estimatedCost >= 0
      && record.pricingVersion !== null
      && PRICED_QUALIFIERS.includes(record.costQualifier);
  if (!versionOk || !consistent) {
    throw new Error("Refusing to record AI usage with an inconsistent cost basis.");
  }
}

export async function recordAiUsage(record: AiUsageRecord) {
  assertConsistentCost(record);
  const { error } = await supabaseAdmin.from("ai_usage_records").insert({
    company_id: record.companyId,
    user_id: record.userId,
    policy_id: record.policyId,
    operation: record.operation,
    model: record.model,
    input_tokens: record.inputTokens,
    output_tokens: record.outputTokens,
    estimated_cost: record.estimatedCost,
    cost_basis: record.costBasis,
    cost_qualifier: record.costQualifier,
    pricing_version: record.pricingVersion,
  });

  if (error) {
    throw new Error(`Failed to record AI usage: ${error.message}`);
  }
}
