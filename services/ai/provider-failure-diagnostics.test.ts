import { describe, expect, it } from "@jest/globals";
import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError, LengthFinishReasonError } from "openai/error";
import { z } from "zod";
import { AiProviderBudgetError, AiProviderOutputError, classifyProviderError } from "@/services/ai/ai-provider-errors";
import {
  buildProviderFailureDiagnostics,
  sanitizeProviderFailureDiagnostics,
} from "@/services/ai/provider-failure-diagnostics";

/**
 * Provider failure diagnostics (2026-12-14): a fixed vocabulary only. The kind, the error class, a
 * bounded HTTP status and the provider's error type/code mapped through allowlists. Never the message,
 * a request id or any other provider- or model-supplied text.
 */

const headers = new Headers({ "x-request-id": "req_SECRET_REQUEST_ID" });
const SECRET_MESSAGE = "Incorrect API key provided: sk-proj-SECRETKEYFRAGMENT. You can find your API key at ...";
const apiError = (status: number, body: Record<string, unknown>) =>
  APIError.generate(status, { error: { message: SECRET_MESSAGE, param: "SECRET_PARAM", ...body } }, SECRET_MESSAGE, headers);
const diagnose = (error: unknown) => buildProviderFailureDiagnostics(error, classifyProviderError(error));

function expectNoProviderText(value: unknown) {
  const json = JSON.stringify(value);
  for (const fragment of ["sk-", "SECRET", "Incorrect API key", "req_", "param"]) expect(json).not.toContain(fragment);
}

describe("buildProviderFailureDiagnostics: HTTP status errors", () => {
  it.each([
    ["401 invalid key", apiError(401, { type: "invalid_request_error", code: "invalid_api_key" }),
      { kind: "provider_rejected", errorClass: "http_status", httpStatus: 401, providerErrorType: "invalid_request_error", providerErrorCode: "invalid_api_key" }],
    ["429 exhausted credit (live shape)", apiError(429, { type: "insufficient_quota", code: "credit_balance_exhausted" }),
      { kind: "provider_rejected", errorClass: "http_status", httpStatus: 429, providerErrorType: "insufficient_quota", providerErrorCode: "credit_balance_exhausted" }],
    ["404 unknown model", apiError(404, { type: "invalid_request_error", code: "model_not_found" }),
      { kind: "provider_rejected", errorClass: "http_status", httpStatus: 404, providerErrorType: "invalid_request_error", providerErrorCode: "model_not_found" }],
    ["403 unsupported region", apiError(403, { type: "permission_error", code: "unsupported_country_region_territory" }),
      { kind: "provider_rejected", errorClass: "http_status", httpStatus: 403, providerErrorType: "permission_error", providerErrorCode: "unsupported_country_region_territory" }],
    ["429 rate limit", apiError(429, { type: "requests", code: "rate_limit_exceeded" }),
      { kind: "transient", errorClass: "http_status", httpStatus: 429, providerErrorType: "requests", providerErrorCode: "rate_limit_exceeded" }],
    ["503 with no type or code", apiError(503, {}),
      { kind: "transient", errorClass: "http_status", httpStatus: 503 }],
  ])("describes a %s", (_label, error, expected) => {
    const diagnostics = diagnose(error);
    expect(diagnostics).toEqual(expected);
    expectNoProviderText(diagnostics);
  });

  it("maps an error type or code outside the allowlists to \"other\" (never echoes it)", () => {
    const diagnostics = diagnose(apiError(400, { type: "SECRET_new_type", code: "SECRET_new_code_sk-abc" }));
    expect(diagnostics).toEqual({ kind: "provider_rejected", errorClass: "http_status", httpStatus: 400, providerErrorType: "other", providerErrorCode: "other" });
  });

  it("omits a null or missing code and type", () => {
    expect(diagnose(apiError(401, { type: null, code: null }))).toEqual({ kind: "provider_rejected", errorClass: "http_status", httpStatus: 401 });
  });
});

describe("buildProviderFailureDiagnostics: errors without an HTTP status", () => {
  it.each([
    ["a connection failure", new APIConnectionError({ message: "connect ECONNREFUSED SECRET_HOST" }), { kind: "transient", errorClass: "connection" }],
    ["a request timeout", new APIConnectionTimeoutError(), { kind: "transient", errorClass: "timeout" }],
    ["an aborted request", new APIUserAbortError(), { kind: "deadline", errorClass: "aborted" }],
    ["a spent time budget", new AiProviderBudgetError(5_000), { kind: "deadline", errorClass: "budget" }],
    ["an unusable response", new AiProviderOutputError("SECRET output", { reported: false, model: null }), { kind: "content", errorClass: "output" }],
    ["invalid JSON", new SyntaxError("SECRET json"), { kind: "content", errorClass: "output" }],
    ["a schema mismatch", z.object({ a: z.string() }).safeParse({}).error!, { kind: "content", errorClass: "output" }],
    ["a truncated response", new LengthFinishReasonError(), { kind: "content", errorClass: "output" }],
    ["a plain error", new Error("SECRET sk-proj-abc"), { kind: "unknown", errorClass: "other" }],
    ["a thrown string", "SECRET sk-proj-abc", { kind: "unknown", errorClass: "other" }],
  ])("describes %s with its class only", (_label, error, expected) => {
    const diagnostics = diagnose(error);
    expect(diagnostics).toEqual(expected);
    expectNoProviderText(diagnostics);
  });

  it("never throws, even for an error whose properties throw", () => {
    const hostile = new Proxy(apiError(401, { code: "invalid_api_key" }), {
      get(target, property) {
        if (property === "code" || property === "type") throw new Error("SECRET getter");
        return Reflect.get(target, property);
      },
    });
    expect(() => buildProviderFailureDiagnostics(hostile, "provider_rejected")).not.toThrow();
  });

  it("returns undefined for a kind that is not one of the fixed values", () => {
    expect(buildProviderFailureDiagnostics(new Error("x"), "SECRET_kind" as never)).toBeUndefined();
  });
});

describe("sanitizeProviderFailureDiagnostics", () => {
  it("keeps valid diagnostics unchanged", () => {
    const valid = { kind: "provider_rejected", errorClass: "http_status", httpStatus: 401, providerErrorType: "invalid_request_error", providerErrorCode: "invalid_api_key" };
    expect(sanitizeProviderFailureDiagnostics(valid)).toEqual(valid);
  });

  it("drops every key outside the shape (message, request id, headers, ...)", () => {
    expect(sanitizeProviderFailureDiagnostics({
      kind: "provider_rejected", errorClass: "http_status", httpStatus: 401,
      message: SECRET_MESSAGE, requestId: "req_SECRET", headers: { authorization: "Bearer sk-SECRET" }, param: "SECRET_PARAM",
    })).toEqual({ kind: "provider_rejected", errorClass: "http_status", httpStatus: 401 });
  });

  it.each([
    [null], [undefined], ["provider_rejected"], [42], [[{ kind: "transient", errorClass: "timeout" }]],
    [{ errorClass: "timeout" }], [{ kind: "transient" }],
    [{ kind: "SECRET", errorClass: "timeout" }], [{ kind: "transient", errorClass: "SECRET" }],
  ])("rejects %p", (value) => {
    expect(sanitizeProviderFailureDiagnostics(value)).toBeNull();
  });

  it.each([[99], [600], [401.5], ["401"], [Number.NaN], [-1]])("drops an HTTP status of %p", (httpStatus) => {
    expect(sanitizeProviderFailureDiagnostics({ kind: "provider_rejected", errorClass: "http_status", httpStatus })).toEqual({ kind: "provider_rejected", errorClass: "http_status" });
  });

  it("maps any unlisted type or code string to \"other\" and drops non-strings", () => {
    expect(sanitizeProviderFailureDiagnostics({ kind: "provider_rejected", errorClass: "http_status", httpStatus: 400, providerErrorType: "SECRET sk-abc", providerErrorCode: "x".repeat(10_000) }))
      .toEqual({ kind: "provider_rejected", errorClass: "http_status", httpStatus: 400, providerErrorType: "other", providerErrorCode: "other" });
    expect(sanitizeProviderFailureDiagnostics({ kind: "provider_rejected", errorClass: "http_status", httpStatus: 400, providerErrorType: { a: 1 }, providerErrorCode: 7 }))
      .toEqual({ kind: "provider_rejected", errorClass: "http_status", httpStatus: 400 });
  });

  it("keeps the HTTP status, type and code only for an HTTP status error", () => {
    expect(sanitizeProviderFailureDiagnostics({ kind: "transient", errorClass: "connection", httpStatus: 503, providerErrorType: "server_error", providerErrorCode: "server_error" }))
      .toEqual({ kind: "transient", errorClass: "connection" });
  });

  it("never throws, even for an object whose properties throw", () => {
    const hostile = { get kind(): string { throw new Error("SECRET"); } };
    expect(sanitizeProviderFailureDiagnostics(hostile)).toBeNull();
  });

  it("is always small: well under 300 characters of JSON", () => {
    const largest = sanitizeProviderFailureDiagnostics({ kind: "provider_rejected", errorClass: "http_status", httpStatus: 599, providerErrorType: "invalid_request_error", providerErrorCode: "unsupported_country_region_territory" });
    expect(JSON.stringify(largest).length).toBeLessThan(300);
  });
});
