import { afterEach, describe, expect, it } from "@jest/globals";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  AI_GENERATION_DISABLED_CODE,
  AI_GENERATION_DISABLED_MESSAGE,
  AiGenerationDisabledError,
  assertAiGenerationEnabled,
  isAiGenerationDisabledError,
  isAiGenerationEnabled,
} from "./ai-generation-switch";
import { AIProviderConfigurationError, getAIProvider } from "./ai-provider-factory";
import { MockAIProvider } from "./mock-ai-provider";
import { OpenAIProvider } from "./providers/openai.provider";

/**
 * Phase 8 Stage S1: the central AI generation switch. Jest enables it by default
 * (test/setup/ai-generation-enabled.ts); every case here sets or removes it explicitly.
 */

const ORIGINAL = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL };
});
const setSwitch = (value: string | undefined) => {
  if (value === undefined) delete process.env.AI_GENERATION_ENABLED;
  else process.env.AI_GENERATION_ENABLED = value;
};

describe("switch semantics (fail closed)", () => {
  it.each<[string, string | undefined]>([
    ["missing", undefined],
    ["empty", ""],
    ["false", "false"],
    ["TRUE", "TRUE"],
    ["True", "True"],
    [" true (leading space)", " true"],
    ["true (trailing space)", "true "],
    ["1", "1"],
    ["yes", "yes"],
    ["on", "on"],
  ])("%s disables AI generation", (_label, value) => {
    setSwitch(value);
    expect(isAiGenerationEnabled()).toBe(false);
    expect(() => assertAiGenerationEnabled()).toThrow(AiGenerationDisabledError);
  });

  it("only the exact string \"true\" enables it", () => {
    setSwitch("true");
    expect(isAiGenerationEnabled()).toBe(true);
    expect(() => assertAiGenerationEnabled()).not.toThrow();
  });

  it("is read at call time, not at module load", () => {
    setSwitch("true");
    expect(isAiGenerationEnabled()).toBe(true);
    setSwitch("false");
    expect(isAiGenerationEnabled()).toBe(false);
    setSwitch("true");
    expect(isAiGenerationEnabled()).toBe(true);
  });

  it("has a fixed code and a safe public message, and is found through a cause chain", () => {
    const error = new AiGenerationDisabledError();
    expect(error).toMatchObject({ code: AI_GENERATION_DISABLED_CODE, message: AI_GENERATION_DISABLED_MESSAGE });
    expect(AI_GENERATION_DISABLED_CODE).toBe("ai_generation_disabled");
    expect(AI_GENERATION_DISABLED_MESSAGE).toBe("AI generation is currently unavailable.");
    expect(isAiGenerationDisabledError(new Error("wrapped", { cause: new Error("inner", { cause: error }) }))).toBe(true);
    expect(isAiGenerationDisabledError(new Error("other"))).toBe(false);
  });
});

describe("provider factory", () => {
  it.each([["openai"], ["mock"]])("refuses to create the %s provider while disabled (before any configuration check)", (provider) => {
    setSwitch(undefined);
    process.env.AI_PROVIDER = provider;
    process.env.OPENAI_API_KEY = "sk-test-not-a-real-key";
    process.env.OPENAI_MODEL = "gpt-test";
    expect(() => getAIProvider()).toThrow(AiGenerationDisabledError);
    // An explicit config cannot bypass it either.
    expect(() => getAIProvider({ provider: "mock" })).toThrow(AiGenerationDisabledError);
  });

  it("creates providers exactly as before while enabled", () => {
    setSwitch("true");
    process.env.AI_PROVIDER = "mock";
    expect(getAIProvider()).toBeInstanceOf(MockAIProvider);
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "sk-test-not-a-real-key";
    process.env.OPENAI_MODEL = "gpt-test";
    expect(getAIProvider()).toBeInstanceOf(OpenAIProvider);
  });

  it("keeps the production restriction on the mock provider", () => {
    setSwitch("true");
    process.env = { ...process.env, NODE_ENV: "production", AI_PROVIDER: "mock" };
    expect(() => getAIProvider()).toThrow(AIProviderConfigurationError);
  });
});

describe("no second, unguarded OpenAI client", () => {
  it("`new OpenAI(` appears only in services/ai/providers/openai.provider.ts", () => {
    const root = path.resolve(__dirname, "../..");
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (["node_modules", ".next", ".git", "coverage"].includes(name)) continue;
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|tsx|js|mjs|cjs)$/.test(name) && !/\.test\./.test(name) && /new\s+OpenAI\s*\(/.test(readFileSync(full, "utf8"))) {
          hits.push(path.relative(root, full).split(path.sep).join("/"));
        }
      }
    };
    for (const dir of ["app", "services", "lib", "components", "features", "scripts", "utils", "hooks", "providers"]) {
      try { walk(path.join(root, dir)); } catch { /* directory absent */ }
    }
    expect(hits).toEqual(["services/ai/providers/openai.provider.ts"]);
  });
});
