import { afterEach, describe, expect, it } from "@jest/globals";
import {
  AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT_VARIABLE,
  AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT_VARIABLE,
  parseDailyAttemptLimit,
  readAiGenerationQuotaConfig,
} from "./ai-generation-limits";

/** Phase 8 Stage S2.1: strict, fail-closed parsing of the daily attempt quota configuration. */

const ORIGINAL = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL };
});

describe("parseDailyAttemptLimit", () => {
  it.each([["10", 10], ["3", 3], ["1", 1], ["2147483647", 2147483647]])("accepts %s", (raw, value) => {
    expect(parseDailyAttemptLimit(raw)).toBe(value);
  });

  it.each<[string, string | undefined]>([
    ["missing", undefined],
    ["empty", ""],
    ["zero", "0"],
    ["negative", "-1"],
    ["explicit plus sign", "+3"],
    ["decimal", "1.5"],
    ["trailing decimal point", "3."],
    ["exponent", "1e3"],
    ["hexadecimal", "0x10"],
    ["leading zero", "03"],
    ["non-numeric", "ten"],
    ["leading whitespace", " 3"],
    ["trailing whitespace", "3 "],
    ["thousands separator", "1,000"],
    ["beyond a Postgres integer", "2147483648"],
    ["unsafe integer", "9007199254740993"],
    ["Infinity", "Infinity"],
  ])("rejects %s", (_label, raw) => {
    expect(parseDailyAttemptLimit(raw)).toBeNull();
  });
});

describe("readAiGenerationQuotaConfig", () => {
  it("reads the approved values (10 global, 3 per company)", () => {
    process.env[AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT_VARIABLE] = "10";
    process.env[AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT_VARIABLE] = "3";
    expect(readAiGenerationQuotaConfig()).toEqual({ valid: true, globalDailyAttemptLimit: 10, companyDailyAttemptLimit: 3 });
  });

  it.each<[string, string | undefined, string | undefined, Array<"global" | "company">]>([
    ["both missing", undefined, undefined, ["global", "company"]],
    ["global missing", undefined, "3", ["global"]],
    ["company missing", "10", undefined, ["company"]],
    ["global zero", "0", "3", ["global"]],
    ["company negative", "10", "-3", ["company"]],
    ["both malformed", "ten", "3.5", ["global", "company"]],
  ])("is invalid (never unlimited) when %s, naming only the settings", (_label, globalValue, companyValue, invalid) => {
    if (globalValue === undefined) delete process.env[AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT_VARIABLE];
    else process.env[AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT_VARIABLE] = globalValue;
    if (companyValue === undefined) delete process.env[AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT_VARIABLE];
    else process.env[AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT_VARIABLE] = companyValue;

    const config = readAiGenerationQuotaConfig();

    expect(config).toEqual({ valid: false, invalidSettings: invalid });
    expect(JSON.stringify(config)).not.toMatch(/ten|3\.5|-3/);
  });

  it("reads the values at call time", () => {
    process.env[AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT_VARIABLE] = "10";
    process.env[AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT_VARIABLE] = "3";
    expect(readAiGenerationQuotaConfig().valid).toBe(true);
    process.env[AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT_VARIABLE] = "0";
    expect(readAiGenerationQuotaConfig().valid).toBe(false);
  });
});
