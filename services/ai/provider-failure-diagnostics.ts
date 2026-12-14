import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError, ContentFilterFinishReasonError, LengthFinishReasonError } from "openai/error";
import { ZodError } from "zod";
import type { AiProviderFailureKind } from "@/types/ai-content";
import { AiProviderBudgetError, AiProviderOutputError } from "@/services/ai/ai-provider-errors";

/**
 * Provider failure diagnostics (2026-12-14).
 *
 * Why: a live job failed on its first provider request as provider_rejected, and nothing recorded
 * which rejection it was (invalid key, exhausted credit, unknown model, ...). The error message is
 * free text and is never stored, so the cause could not be told apart without another paid attempt.
 *
 * What is recorded: only a fixed vocabulary. The classified failure kind, the kind of error object
 * (HTTP status, connection, timeout, ...), the HTTP status as a bounded integer, and the provider's
 * error `type` and `code` mapped through allowlists (any value outside them becomes "other"). Never the
 * error message, a request id, headers, a parameter name or any other provider- or model-supplied text.
 *
 * Diagnostics only: nothing here changes how a failure is classified or whether a job is retried, and
 * the result goes to audit metadata only (never a Sentry tag, never the job's message).
 */

export type ProviderFailureErrorClass =
  | "http_status"   // the provider answered with an HTTP error status
  | "connection"    // no response: network, DNS, proxy or TLS failure
  | "timeout"       // no response within the request timeout
  | "aborted"       // the request was aborted (the job's deadline)
  | "budget"        // the request was not started: the job's time budget was spent
  | "output"        // a response arrived but could not be used
  | "other";        // anything else

export type ProviderFailureDiagnostics = {
  kind: AiProviderFailureKind;
  errorClass: ProviderFailureErrorClass;
  /** Only for errorClass "http_status": an integer from 100 to 599. */
  httpStatus?: number;
  /** The provider's error type, if it is one of PROVIDER_ERROR_TYPES; any other value is "other". */
  providerErrorType?: string;
  /** The provider's error code, if it is one of PROVIDER_ERROR_CODES; any other value is "other". */
  providerErrorCode?: string;
};

const FAILURE_KINDS: ReadonlySet<string> = new Set<AiProviderFailureKind>(["transient", "content", "provider_rejected", "deadline", "unknown"]);
const ERROR_CLASSES: ReadonlySet<string> = new Set<ProviderFailureErrorClass>(["http_status", "connection", "timeout", "aborted", "budget", "output", "other"]);

/** OpenAI error `type` values worth telling apart. Fixed strings from this file, never echoed input. */
export const PROVIDER_ERROR_TYPES: ReadonlySet<string> = new Set([
  "invalid_request_error",
  "authentication_error",
  "permission_error",
  "not_found_error",
  "rate_limit_error",
  "insufficient_quota",
  "server_error",
  "api_error",
  "tokens",
  "requests",
]);

/** OpenAI error `code` values worth telling apart. Fixed strings from this file, never echoed input. */
export const PROVIDER_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_api_key",
  "insufficient_quota",
  "credit_balance_exhausted",
  "billing_hard_limit_reached",
  "model_not_found",
  "rate_limit_exceeded",
  "context_length_exceeded",
  "invalid_json_schema",
  "unsupported_parameter",
  "unsupported_value",
  "invalid_value",
  "invalid_type",
  "missing_required_parameter",
  "unknown_parameter",
  "organization_deactivated",
  "account_deactivated",
  "invalid_organization",
  "project_not_found",
  "unsupported_country_region_territory",
  "server_error",
]);

const OTHER = "other";

/** An allowlisted value, "other" for any other string, or undefined when there is no string. */
function allowlisted(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return allowed.has(value) ? value : OTHER;
}

function boundedStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function errorClassOf(error: unknown): ProviderFailureErrorClass {
  if (error instanceof AiProviderBudgetError) return "budget";
  if (error instanceof AiProviderOutputError || error instanceof SyntaxError || error instanceof ZodError
    || error instanceof LengthFinishReasonError || error instanceof ContentFilterFinishReasonError) return "output";
  // Order matters: a timeout is a connection error, and both abort and connection errors are APIErrors.
  if (error instanceof APIUserAbortError) return "aborted";
  if (error instanceof APIConnectionTimeoutError) return "timeout";
  if (error instanceof APIConnectionError) return "connection";
  if (error instanceof APIError && boundedStatus(error.status) !== undefined) return "http_status";
  return "other";
}

/**
 * The diagnostics for a failed provider request. Never throws: on any unexpected input it returns
 * the kind and "other", or undefined if even the kind is not one of the fixed values.
 */
export function buildProviderFailureDiagnostics(error: unknown, kind: AiProviderFailureKind): ProviderFailureDiagnostics | undefined {
  try {
    const errorClass = errorClassOf(error);
    const diagnostics: Record<string, unknown> = { kind, errorClass };
    if (errorClass === "http_status" && error instanceof APIError) {
      diagnostics.httpStatus = error.status;
      const type = allowlisted(error.type, PROVIDER_ERROR_TYPES);
      const code = allowlisted(error.code, PROVIDER_ERROR_CODES);
      if (type) diagnostics.providerErrorType = type;
      if (code) diagnostics.providerErrorCode = code;
    }
    return sanitizeProviderFailureDiagnostics(diagnostics) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Rebuilds the diagnostics from the allowlists before storage, so nothing outside the bounded shape
 * can be written. Returns null for anything that is not valid diagnostics. Never throws.
 */
export function sanitizeProviderFailureDiagnostics(value: unknown): ProviderFailureDiagnostics | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const input = value as Record<string, unknown>;
    if (typeof input.kind !== "string" || !FAILURE_KINDS.has(input.kind)) return null;
    if (typeof input.errorClass !== "string" || !ERROR_CLASSES.has(input.errorClass)) return null;
    const result: ProviderFailureDiagnostics = {
      kind: input.kind as AiProviderFailureKind,
      errorClass: input.errorClass as ProviderFailureErrorClass,
    };
    if (result.errorClass !== "http_status") return result;
    const httpStatus = boundedStatus(input.httpStatus);
    if (httpStatus !== undefined) result.httpStatus = httpStatus;
    const type = allowlisted(input.providerErrorType, PROVIDER_ERROR_TYPES);
    const code = allowlisted(input.providerErrorCode, PROVIDER_ERROR_CODES);
    if (type) result.providerErrorType = type;
    if (code) result.providerErrorCode = code;
    return result;
  } catch {
    return null;
  }
}
