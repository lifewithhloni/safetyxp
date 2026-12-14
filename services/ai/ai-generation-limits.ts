/**
 * Phase 8 Stage S2.1: the daily AI attempt quotas, read from server-side configuration.
 *
 *   AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT   attempts all companies together may claim per UTC day
 *   AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT  attempts one company may claim per UTC day
 *
 * The approved initial values are 10 (global) and 3 (per company). Both must be set to a positive
 * integer written exactly in decimal digits (no sign, spaces, decimals or leading zeros) that fits a
 * Postgres integer. Anything else, including a missing value, makes the configuration invalid, and
 * the worker then claims nothing: there is no default and never an "unlimited" fallback.
 *
 * The limits are enforced atomically by claim_ai_generation_jobs (migration 035); this module only
 * validates what the worker passes to it. No client value is ever used, and values are never logged.
 */

export const AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT_VARIABLE = "AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT";
export const AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT_VARIABLE = "AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT";

/** The largest value a Postgres `integer` parameter accepts. */
const POSTGRES_INTEGER_MAX = 2_147_483_647;

export type AiGenerationQuotaConfig =
  | { valid: true; globalDailyAttemptLimit: number; companyDailyAttemptLimit: number }
  | { valid: false; invalidSettings: Array<"global" | "company"> };

/** A strictly written positive integer that fits a Postgres integer, or null. */
export function parseDailyAttemptLimit(raw: string | undefined): number | null {
  if (typeof raw !== "string" || !/^[1-9][0-9]*$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value <= POSTGRES_INTEGER_MAX ? value : null;
}

/** Reads both limits at call time. Invalid or missing settings are named, never their values. */
export function readAiGenerationQuotaConfig(): AiGenerationQuotaConfig {
  const globalDailyAttemptLimit = parseDailyAttemptLimit(process.env[AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT_VARIABLE]);
  const companyDailyAttemptLimit = parseDailyAttemptLimit(process.env[AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT_VARIABLE]);
  const invalidSettings: Array<"global" | "company"> = [];
  if (globalDailyAttemptLimit === null) invalidSettings.push("global");
  if (companyDailyAttemptLimit === null) invalidSettings.push("company");
  return invalidSettings.length === 0 && globalDailyAttemptLimit !== null && companyDailyAttemptLimit !== null
    ? { valid: true, globalDailyAttemptLimit, companyDailyAttemptLimit }
    : { valid: false, invalidSettings };
}
