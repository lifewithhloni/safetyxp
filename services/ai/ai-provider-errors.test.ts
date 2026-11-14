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

  it("does not assume unknown errors are transient", () => {
    expect(classifyProviderError(new Error("rate limit, probably"))).toBe("unknown");
    expect(classifyProviderError(new TypeError("cannot read properties of undefined"))).toBe("unknown");
    expect(classifyProviderError("string thrown")).toBe("unknown");
    expect(isRetryableProviderFailure("unknown")).toBe(false);
  });
});
