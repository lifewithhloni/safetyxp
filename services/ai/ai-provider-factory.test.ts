import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import {
  AIProviderConfigurationError,
  assertAIProviderConfiguration,
  getAIProvider,
  resolveAIProviderConfig,
} from "./ai-provider-factory";
import { MockAIProvider } from "./mock-ai-provider";
import { OpenAIProvider } from "./providers/openai.provider";

// Constructing OpenAIProvider only builds a client; no request is sent.
const FAKE_KEY = "sk-test-DO-NOT-LEAK-0123456789";
const originalEnv = { ...process.env };

function setEnv(values: Record<string, string | undefined>) {
  const env = process.env as Record<string, string | undefined>;
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
}

function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("Expected the call to throw.");
}

beforeEach(() => {
  process.env = { ...originalEnv } as NodeJS.ProcessEnv;
  setEnv({ NODE_ENV: "test", AI_PROVIDER: undefined, OPENAI_API_KEY: undefined, OPENAI_MODEL: undefined });
});

afterEach(() => {
  process.env = { ...originalEnv } as NodeJS.ProcessEnv;
});

describe("ai provider factory — production", () => {
  beforeEach(() => {
    setEnv({ NODE_ENV: "production", OPENAI_API_KEY: FAKE_KEY, OPENAI_MODEL: "gpt-4.1-mini" });
  });

  it("fails when AI_PROVIDER is missing", () => {
    expect(() => getAIProvider()).toThrow(AIProviderConfigurationError);
    expect(() => getAIProvider()).toThrow('AI_PROVIDER is required and must be "openai" in production.');
  });

  it("treats a blank AI_PROVIDER as missing", () => {
    setEnv({ AI_PROVIDER: "   " });
    expect(() => getAIProvider()).toThrow("AI_PROVIDER is required");
  });

  it("rejects AI_PROVIDER=mock", () => {
    setEnv({ AI_PROVIDER: "mock" });
    expect(() => getAIProvider()).toThrow("AI_PROVIDER=mock is not allowed in production");
  });

  it("rejects an explicit mock config, so callers cannot bypass the production rule", () => {
    setEnv({ AI_PROVIDER: "openai" });
    expect(() => getAIProvider({ provider: "mock" })).toThrow(AIProviderConfigurationError);
  });

  it("rejects an unknown provider without echoing its value", () => {
    setEnv({ AI_PROVIDER: "sk-misplaced-secret-value" });
    const error = captureError(() => getAIProvider());

    expect(error).toBeInstanceOf(AIProviderConfigurationError);
    expect(error.message).toContain("AI_PROVIDER has an unsupported value");
    expect(error.message).not.toContain("sk-misplaced-secret-value");
  });

  it("fails when OPENAI_API_KEY is missing", () => {
    setEnv({ AI_PROVIDER: "openai", OPENAI_API_KEY: undefined });
    expect(() => getAIProvider()).toThrow("Missing required environment variable(s) for AI_PROVIDER=openai: OPENAI_API_KEY.");
  });

  it("fails when OPENAI_API_KEY is blank", () => {
    setEnv({ AI_PROVIDER: "openai", OPENAI_API_KEY: "  " });
    expect(() => getAIProvider()).toThrow("OPENAI_API_KEY");
  });

  it("fails when OPENAI_MODEL is missing instead of applying a default model", () => {
    setEnv({ AI_PROVIDER: "openai", OPENAI_MODEL: undefined });
    expect(() => getAIProvider()).toThrow("Missing required environment variable(s) for AI_PROVIDER=openai: OPENAI_MODEL.");
  });

  it("reports every missing OpenAI variable at once", () => {
    setEnv({ AI_PROVIDER: "openai", OPENAI_API_KEY: undefined, OPENAI_MODEL: undefined });
    expect(() => getAIProvider()).toThrow("OPENAI_API_KEY, OPENAI_MODEL");
  });

  it("returns the OpenAI provider for a valid configuration", () => {
    setEnv({ AI_PROVIDER: "openai" });

    expect(getAIProvider()).toBeInstanceOf(OpenAIProvider);
    expect(resolveAIProviderConfig()).toEqual({ provider: "openai", apiKey: FAKE_KEY, model: "gpt-4.1-mini" });
    expect(() => assertAIProviderConfiguration()).not.toThrow();
  });
});

describe("ai provider factory — development", () => {
  beforeEach(() => {
    setEnv({ NODE_ENV: "development" });
  });

  it("uses the mock provider when AI_PROVIDER=mock is set explicitly", () => {
    setEnv({ AI_PROVIDER: "mock" });
    expect(getAIProvider()).toBeInstanceOf(MockAIProvider);
  });

  it("fails instead of defaulting to the mock provider when AI_PROVIDER is missing", () => {
    expect(() => getAIProvider()).toThrow('AI_PROVIDER is required; set it to "openai" or "mock".');
  });

  it("rejects an unknown provider", () => {
    setEnv({ AI_PROVIDER: "OpenAI" });
    expect(() => getAIProvider()).toThrow(AIProviderConfigurationError);
  });

  it("requires OPENAI_API_KEY and OPENAI_MODEL when AI_PROVIDER=openai", () => {
    setEnv({ AI_PROVIDER: "openai" });
    expect(() => getAIProvider()).toThrow("OPENAI_API_KEY, OPENAI_MODEL");
  });
});

describe("ai provider factory — automated tests", () => {
  it("defaults to the mock provider under NODE_ENV=test without any OpenAI configuration", () => {
    expect(getAIProvider()).toBeInstanceOf(MockAIProvider);
  });

  it("uses the mock provider when explicitly configured", () => {
    expect(getAIProvider({ provider: "mock" })).toBeInstanceOf(MockAIProvider);
  });

  it("still validates an explicit openai config", () => {
    expect(() => getAIProvider({ provider: "openai", apiKey: "" })).toThrow("OPENAI_API_KEY");
    expect(getAIProvider({ provider: "openai", apiKey: FAKE_KEY, model: "gpt-4.1-mini" })).toBeInstanceOf(OpenAIProvider);
  });
});

describe("ai provider factory — no silent fallback and no secret exposure", () => {
  const invalidProductionConfigs: Array<[string, Record<string, string | undefined>]> = [
    ["missing provider", { AI_PROVIDER: undefined }],
    ["mock provider", { AI_PROVIDER: "mock" }],
    ["unknown provider", { AI_PROVIDER: "anthropic" }],
    ["missing model", { AI_PROVIDER: "openai", OPENAI_MODEL: undefined }],
  ];

  it.each(invalidProductionConfigs)("never returns a provider for %s in production", (_label, overrides) => {
    setEnv({ NODE_ENV: "production", OPENAI_API_KEY: FAKE_KEY, OPENAI_MODEL: "gpt-4.1-mini", ...overrides });

    const error = captureError(() => getAIProvider());

    expect(error).toBeInstanceOf(AIProviderConfigurationError);
    expect(error.name).toBe("AIProviderConfigurationError");
    expect(error.message).not.toContain(FAKE_KEY);
    expect(String(error.stack)).not.toContain(FAKE_KEY);
    expect(() => assertAIProviderConfiguration()).toThrow(AIProviderConfigurationError);
  });
});
