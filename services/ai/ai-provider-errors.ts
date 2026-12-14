import { APIConnectionError, APIError, APIUserAbortError, ContentFilterFinishReasonError, LengthFinishReasonError } from "openai/error";
import { ZodError } from "zod";
import type { AiProviderFailureKind, AiProviderOutputFailureCode, AiProviderUsage } from "@/types/ai-content";
import type { ProviderOutputDiagnostics } from "@/services/ai/provider-output-diagnostics";

/**
 * Stage R7: billing exhaustion (no API credit or quota left on the account). Retrying cannot
 * succeed, so it is never transient. OpenAI reports it on HTTP 429 with `type: "insufficient_quota"`
 * (observed live in Phase 8: `type: "insufficient_quota"`, `code: "credit_balance_exhausted"`);
 * older responses carry `"insufficient_quota"` in `code`. The SDK copies the response body's error
 * `type` and `code` onto APIError. Every other 429 (ordinary rate limiting) stays transient.
 */
const BILLING_EXHAUSTED_TYPES: ReadonlySet<string> = new Set(["insufficient_quota"]);
const BILLING_EXHAUSTED_CODES: ReadonlySet<string> = new Set(["insufficient_quota", "credit_balance_exhausted"]);

/** True when an error's `type` or `code` (from an APIError or a raw response body) marks billing exhaustion. */
export function isBillingExhaustedIndicator(type: unknown, code: unknown): boolean {
  return (typeof type === "string" && BILLING_EXHAUSTED_TYPES.has(type))
    || (typeof code === "string" && BILLING_EXHAUSTED_CODES.has(code));
}

export function isBillingExhaustedError(error: APIError): boolean {
  return isBillingExhaustedIndicator(error.type, error.code);
}

/**
 * Provider failure classification.
 *
 * - transient:         network/connection failures, timeouts, rate limiting (except
 *                      exhausted quota) and 408/409/5xx responses. Worth another job attempt.
 * - content:           the provider answered, but the output is unusable: empty,
 *                      incomplete, not JSON, or rejected by the Zod contract. Deterministic
 *                      enough that a full paid re-run is not justified.
 * - provider_rejected: the provider refused the request (400/401/403/404/422, exhausted
 *                      quota, ...). Retrying the same request cannot succeed.
 * - deadline:          the request was not started, or was aborted, because the job's
 *                      time budget ran out.
 * - unknown:           anything else. Not clearly transient, so it is not retried.
 */
export function classifyProviderError(error: unknown): AiProviderFailureKind {
  if (error instanceof AiProviderBudgetError) return "deadline";
  if (error instanceof AiProviderOutputError) return "content";
  if (error instanceof SyntaxError || error instanceof ZodError) return "content";
  if (error instanceof LengthFinishReasonError || error instanceof ContentFilterFinishReasonError) return "content";

  // Order matters: both abort and connection errors are APIError subclasses without a status.
  if (error instanceof APIUserAbortError) return "deadline";
  if (error instanceof APIConnectionError) return "transient";

  if (error instanceof APIError) {
    const status = error.status;
    // Stage R7: billing exhaustion first, before the generic 429 (rate limit) rule.
    if (isBillingExhaustedError(error)) return "provider_rejected";
    if (status === 429) return "transient";
    if (status === 408 || status === 409) return "transient";
    if (typeof status === "number" && status >= 500) return "transient";
    return "provider_rejected";
  }

  return "unknown";
}

export function isRetryableProviderFailure(kind: AiProviderFailureKind | undefined) {
  return kind === "transient";
}

/**
 * The provider returned a response whose content cannot be used. Carries the response's usage, since
 * it was billed, and (Stage 2C) a fixed reason code. Its message is fixed per code: it never
 * contains model output (a JSON.parse error, for one, quotes the text it failed on).
 * Invalid-JSON investigation (2026-12-11): optionally also the response's structural diagnostics
 * (counts, enumerated codes and booleans only; see provider-output-diagnostics.ts).
 */
export class AiProviderOutputError extends Error {
  constructor(
    message: string,
    readonly usage: AiProviderUsage,
    options?: { cause?: unknown },
    readonly code: AiProviderOutputFailureCode = "schema_validation_failed",
    readonly diagnostics?: ProviderOutputDiagnostics,
  ) {
    super(message, options);
    this.name = "AiProviderOutputError";
  }
}

/** The fixed reason code of an unusable response, if the error carries one. */
export function failureCodeFromError(error: unknown): AiProviderOutputFailureCode | undefined {
  return error instanceof AiProviderOutputError ? error.code : undefined;
}

/** The structural diagnostics of an unusable response, if the error carries them. */
export function outputDiagnosticsFromError(error: unknown): ProviderOutputDiagnostics | undefined {
  return error instanceof AiProviderOutputError ? error.diagnostics : undefined;
}

/**
 * A request was refused before sending because its output format has no approved
 * max_output_tokens limit (Stage 2C: unknown formats fail closed, never a default limit).
 */
export class AiProviderOutputLimitError extends Error {
  constructor(formatName: string) {
    super(`No approved output token limit for format "${formatName}"; the request was not sent.`);
    this.name = "AiProviderOutputLimitError";
  }
}

/** A provider request was not started because too little of the job's time budget remained. */
export class AiProviderBudgetError extends Error {
  constructor(remainingMs: number) {
    super(`Not enough time budget left for another provider request (${Math.max(0, Math.round(remainingMs))} ms remaining).`);
    this.name = "AiProviderBudgetError";
  }
}

/**
 * Stage 2D.2: errors from a request that was sent (or may have been) but returned no usage: HTTP
 * errors, timeouts, aborts, connection failures. Kept outside the error objects so their classes
 * (and so their failure classification) are unchanged.
 */
const sentWithoutUsage = new WeakMap<object, string | null>();

export function markRequestSentWithoutUsage(error: unknown, model: string | null) {
  if (typeof error === "object" && error !== null) sentWithoutUsage.set(error, model);
}

/**
 * The usage to account for a failed step: a billed response's reported usage; or `reported: false`
 * for a request that was sent but returned no usage (so the attempt cannot look completely
 * reported); or undefined when no request was sent (e.g. refused for lack of budget).
 */
export function usageFromError(error: unknown): AiProviderUsage | undefined {
  if (error instanceof AiProviderOutputError) return error.usage;
  if (typeof error === "object" && error !== null && sentWithoutUsage.has(error)) {
    return { reported: false, model: sentWithoutUsage.get(error) ?? null };
  }
  return undefined;
}
