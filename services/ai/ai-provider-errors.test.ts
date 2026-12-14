import { describe, expect, it } from "@jest/globals";
import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  LengthFinishReasonError,
} from "openai/error";
import { z } from "zod";
import {
  AiProviderBudgetError,
  AiProviderOutputError,
  classifyProviderError,
  isBillingExhaustedError,
  isRetryableProviderFailure,
} from "@/services/ai/ai-provider-errors";

const headers = new Headers();
const apiError = (status: number, code?: string) =>
  APIError.generate(status, { error: { message: `status ${status}`, code: code ?? null } }, `status ${status}`, headers);

describe("classifyProviderError", () => {
  it.each([
    ["connection failure", new APIConnectionError({ message: "socket hang up" })],
    ["request timeout", new APIConnectionTimeoutError()],
    ["429 rate limit", apiError(429, "rate_limit_exceeded")],
    ["408 request timeout", apiError(408)],
    ["409 conflict", apiError(409)],
    ["500 server error", apiError(500)],
    ["502 bad gateway", apiError(502)],
    ["503 unavailable", apiError(503)],
  ])("treats %s as transient", (_label, error) => {
    expect(classifyProviderError(error)).toBe("transient");
    expect(isRetryableProviderFailure(classifyProviderError(error))).toBe(true);
  });

  it.each([
    ["429 insufficient quota", apiError(429, "insufficient_quota")],
    ["400 bad request (e.g. invalid schema)", apiError(400, "invalid_json_schema")],
    ["401 authentication", apiError(401)],
    ["403 permission denied", apiError(403)],
    ["404 unknown model", apiError(404, "model_not_found")],
    ["422 unprocessable", apiError(422)],
  ])("treats %s as provider_rejected (not retried)", (_label, error) => {
    expect(classifyProviderError(error)).toBe("provider_rejected");
    expect(isRetryableProviderFailure(classifyProviderError(error))).toBe(false);
  });

  it.each([
    ["unusable output", new AiProviderOutputError("OpenAI response was empty.", { reported: false, model: null })],
    ["invalid JSON", new SyntaxError("Unexpected end of JSON input")],
    ["schema mismatch", z.object({ a: z.string() }).safeParse({}).error!],
    ["truncated by the token limit", new LengthFinishReasonError()],
  ])("treats %s as a content failure (not retried)", (_label, error) => {
    expect(classifyProviderError(error)).toBe("content");
    expect(isRetryableProviderFailure("content")).toBe(false);
  });

  it("treats an exhausted job budget and an aborted request as deadline failures", () => {
    expect(classifyProviderError(new AiProviderBudgetError(5_000))).toBe("deadline");
    expect(classifyProviderError(new APIUserAbortError())).toBe("deadline");
  });

  describe("Stage R7: billing exhaustion is provider_rejected, ordinary rate limits stay transient", () => {
    /** Exactly how the SDK builds the error from a response body: APIError.generate(status, body, ...). */
    const sdkError = (status: number, error: Record<string, unknown>) =>
      APIError.generate(status, { error: { message: "redacted", param: null, ...error } }, `status ${status}`, headers);

    it("the SDK copies the body's error type, code and param onto the error (the fields the fix reads)", () => {
      const error = sdkError(429, { type: "insufficient_quota", code: "credit_balance_exhausted", param: "model" });
      expect(error).toBeInstanceOf(APIError);
      expect(error).toMatchObject({ status: 429, type: "insufficient_quota", code: "credit_balance_exhausted", param: "model" });
    });

    it.each([
      ["429 with the live Phase 8 body (type insufficient_quota, code credit_balance_exhausted)", sdkError(429, { type: "insufficient_quota", code: "credit_balance_exhausted" })],
      ["429 with type insufficient_quota only", sdkError(429, { type: "insufficient_quota", code: null })],
      ["429 with code credit_balance_exhausted only", sdkError(429, { type: null, code: "credit_balance_exhausted" })],
      ["429 with code insufficient_quota only (older shape)", sdkError(429, { type: null, code: "insufficient_quota" })],
      ["a non-429 status carrying type insufficient_quota", sdkError(400, { type: "insufficient_quota", code: null })],
      ["a 5xx carrying code credit_balance_exhausted (billing wins over the 5xx rule)", sdkError(503, { type: null, code: "credit_balance_exhausted" })],
    ])("%s → provider_rejected (never retried)", (_label, error) => {
      expect(isBillingExhaustedError(error)).toBe(true);
      expect(classifyProviderError(error)).toBe("provider_rejected");
      expect(isRetryableProviderFailure(classifyProviderError(error))).toBe(false);
    });

    it.each([
      ["429 rate limit (type requests, code rate_limit_exceeded)", sdkError(429, { type: "requests", code: "rate_limit_exceeded" })],
      ["429 token rate limit (type tokens, code rate_limit_exceeded)", sdkError(429, { type: "tokens", code: "rate_limit_exceeded" })],
      ["429 without any billing indicator", sdkError(429, { type: null, code: null })],
      ["429 with no error body at all", APIError.generate(429, undefined, "429", headers)],
    ])("%s → transient (existing behaviour)", (_label, error) => {
      expect(isBillingExhaustedError(error)).toBe(false);
      expect(classifyProviderError(error)).toBe("transient");
    });

    it.each([
      ["401 authentication", sdkError(401, { type: "invalid_request_error", code: "invalid_api_key" }), "provider_rejected"],
      ["403 permission", sdkError(403, { type: "invalid_request_error", code: "unsupported_country_region_territory" }), "provider_rejected"],
      ["400 invalid request", sdkError(400, { type: "invalid_request_error", code: "invalid_json_schema" }), "provider_rejected"],
      ["404 unknown model", sdkError(404, { type: "invalid_request_error", code: "model_not_found" }), "provider_rejected"],
      ["500 server error", sdkError(500, { type: "server_error", code: null }), "transient"],
      ["timeout", new APIConnectionTimeoutError(), "transient"],
      ["network failure", new APIConnectionError({ message: "socket hang up" }), "transient"],
    ])("%s keeps its existing classification", (_label, error, expected) => {
      expect(classifyProviderError(error)).toBe(expected);
    });
  });

  it("does not assume unknown errors are transient", () => {
    expect(classifyProviderError(new Error("rate limit, probably"))).toBe("unknown");
    expect(classifyProviderError(new TypeError("cannot read properties of undefined"))).toBe("unknown");
    expect(classifyProviderError("string thrown")).toBe("unknown");
    expect(isRetryableProviderFailure("unknown")).toBe(false);
  });
});
