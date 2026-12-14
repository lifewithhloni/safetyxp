import { describe, expect, it, jest } from "@jest/globals";

/**
 * PROMPT_VERSION 1.6 (version pins updated for 1.7): the grounding response schema order, the verdict/issue consistency and trusted
 * document id instructions, the bounded grounding issue diagnostics, and the unchanged gate.
 *
 * Driven through the REAL OpenAI SDK with a fake `fetch` (assertions read the serialised request body).
 * No network, OpenAI or database access.
 */

import { GROUNDING_CONFIDENCE_THRESHOLD } from "@/services/ai/content-validation.service";
import { evaluateGroundingDecision } from "@/services/ai/grounding-decision";
import {
  aiGeneratedPayloadSchema,
  contentGroundingResultSchema,
  GROUNDING_ISSUE_CATEGORIES,
  groundingProviderOutputSchema,
  PROMPT_VERSION,
} from "@/services/ai/ai-schemas";
import {
  groundingIssueDiagnostics,
  MAX_GROUNDING_ISSUE_COUNT,
  MAX_GROUNDING_ISSUE_DIAGNOSTICS_JSON_LENGTH,
  sanitizeGroundingIssueDiagnostics,
} from "@/services/ai/grounding-diagnostics";
import { GROUNDING_DOCUMENT_ID_RULE, GROUNDING_STANDARD, GROUNDING_VERDICT_RULE } from "@/services/ai/prompts/grounding.prompt";
import { buildStrictTextFormat, GPT_6_LUNA_MODEL, OpenAIProvider, PROVIDER_OUTPUT_FORMATS } from "@/services/ai/providers/openai.provider";
import type { PolicyDocumentMetadata } from "@/types/ai-content";
import {
  EXCERPTS,
  PACKAGE_GROUNDING_LOCATION,
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  validFlashcardListOutput,
  validGroundingOutput,
  validKeyRuleListOutput,
  validLessonListOutput,
  validPolicyAnalysisOutput,
  validQuizListOutput,
  validScenarioListOutput,
  validSummaryOutput,
} from "@/test/fixtures/openai-provider-responses";

const ORDER = ["issues", "sourceReferences", "grounded", "confidence"];

const metadata: PolicyDocumentMetadata = {
  id: POLICY_DOCUMENT_ID, name: POLICY_TITLE, type: "pdf", size: 1, uploadedAt: "", pages: 1, source: "test", status: "AI_GENERATED",
};

function packageUnderCheck() {
  return {
    analysis: validPolicyAnalysisOutput,
    summary: validSummaryOutput,
    learningObjectives: ["Apply evacuation requirements according to policy guidance."],
    lessons: validLessonListOutput.lessons,
    quizQuestions: validQuizListOutput.quizQuestions,
    scenarios: validScenarioListOutput.scenarios,
    flashcards: validFlashcardListOutput.flashcards,
    keyRules: validKeyRuleListOutput.keyRules,
    grounding: { grounded: false, confidence: 0, issues: [], sourceReferences: [] },
  };
}

function responseBody(payload: unknown) {
  return {
    id: "resp_grounding", object: "response", created_at: 1_765_000_000, status: "completed", model: GPT_6_LUNA_MODEL,
    output: [{ id: "msg_grounding", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: JSON.stringify(payload), annotations: [] }] }],
    usage: { input_tokens: 3000, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 400, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 3400 },
  };
}

/** A provider whose fake fetch answers with `answer` and records every serialised request body. */
function provider(answer: unknown) {
  const bodies: Array<Record<string, unknown>> = [];
  const fetch = jest.fn(async (_url: unknown, init: unknown) => {
    bodies.push(JSON.parse((init as RequestInit).body as string) as Record<string, unknown>);
    return new Response(JSON.stringify(responseBody(answer)), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  return { instance: new OpenAIProvider("sk-test-not-real", GPT_6_LUNA_MODEL, { fetch }), bodies };
}

const [reference] = validGroundingOutput.sourceReferences;
const result = (fields: Record<string, unknown>) => ({ issues: [], sourceReferences: [reference], grounded: true, confidence: 0.9, ...fields });
// PROMPT_VERSION 1.7: every provider issue carries a location (here the neutral whole-package one).
const issue = (severity: "warning" | "error", category: string, message = "An issue the model reported.") => ({ message, severity, category, location: PACKAGE_GROUNDING_LOCATION });

async function decide(answer: unknown) {
  const response = await provider(answer).instance.validateContentGrounding(metadata, POLICY_SOURCE_TEXT, packageUnderCheck());
  expect(response.success).toBe(true);
  return evaluateGroundingDecision(response.data, { threshold: GROUNDING_CONFIDENCE_THRESHOLD, trustedDocumentId: POLICY_DOCUMENT_ID });
}

describe("PROMPT_VERSION 1.10 (pins updated from 1.9)", () => {
  it("is 1.10", () => {
    expect(PROMPT_VERSION).toBe("1.11");
  });
});

describe("grounding response schema order", () => {
  it("the strict JSON schema sent to OpenAI lists issues, sourceReferences, grounded, confidence, all required", () => {
    const schema = buildStrictTextFormat(PROVIDER_OUTPUT_FORMATS.grounding).schema as { properties: Record<string, { items?: { properties: Record<string, unknown>; required: string[] } }>; required: string[] };
    expect(Object.keys(schema.properties)).toEqual(ORDER);
    expect(schema.required).toEqual(ORDER);
    const issueItem = schema.properties.issues.items!;
    expect(Object.keys(issueItem.properties)).toEqual(["message", "severity", "category", "location"]);
    expect(issueItem.required).toEqual(["message", "severity", "category", "location"]);
    expect(issueItem.properties.category).toEqual({ type: "string", enum: [...GROUNDING_ISSUE_CATEGORIES] });
  });

  it("the request actually sent uses that order and the category enum", async () => {
    const { instance, bodies } = provider(result({}));
    await instance.validateContentGrounding(metadata, POLICY_SOURCE_TEXT, packageUnderCheck());
    const format = (bodies[0].text as { format: { name: string; strict: boolean; schema: { properties: Record<string, unknown>; required: string[] } } }).format;
    expect(format).toMatchObject({ name: "content_grounding_result", strict: true });
    expect(Object.keys(format.schema.properties)).toEqual(ORDER);
    expect(format.schema.required).toEqual(ORDER);
  });

  it("the shared result schema keeps the same order and the same constraints", () => {
    expect(Object.keys(contentGroundingResultSchema.shape)).toEqual(ORDER);
    expect(Object.keys(groundingProviderOutputSchema.shape)).toEqual(ORDER);
    expect(contentGroundingResultSchema.safeParse(result({ confidence: 1.01 })).success).toBe(false);
    expect(contentGroundingResultSchema.safeParse(result({ grounded: "true" })).success).toBe(false);
    expect(contentGroundingResultSchema.safeParse(result({ issues: [{ message: "", severity: "warning" }] })).success).toBe(false);
  });

  it("stays compatible with stored packages: an issue without a category still parses; an unknown category never does", () => {
    expect(contentGroundingResultSchema.safeParse(result({ issues: [{ message: "Stored before 1.6.", severity: "warning" }] })).success).toBe(true);
    expect(contentGroundingResultSchema.safeParse(result({ issues: [issue("warning", "not_a_category")] })).success).toBe(false);
    // The provider output requires a category.
    expect(groundingProviderOutputSchema.safeParse(result({ issues: [{ message: "No category.", severity: "warning" }] })).success).toBe(false);
    expect(groundingProviderOutputSchema.safeParse(result({ issues: [issue("warning", "ambiguity")] })).success).toBe(true);
  });

  it("aiGeneratedPayloadSchema accepts the grounding object in either key order", () => {
    const base = packageUnderCheck();
    const reordered = { issues: [issue("warning", "illustrative_content")], sourceReferences: [reference], grounded: true, confidence: 0.9 };
    const legacyOrder = { grounded: true, confidence: 0.9, issues: [{ message: "Stored before 1.6.", severity: "warning" }], sourceReferences: [reference] };
    expect(aiGeneratedPayloadSchema.safeParse({ ...base, grounding: reordered }).success).toBe(true);
    expect(aiGeneratedPayloadSchema.safeParse({ ...base, grounding: legacyOrder }).success).toBe(true);
  });
});

describe("the grounding request (provider)", () => {
  it("includes the trusted document id and the rule that every reference must use it", async () => {
    const { instance, bodies } = provider(result({}));
    await instance.validateContentGrounding(metadata, POLICY_SOURCE_TEXT, packageUnderCheck());
    const instructions = bodies[0].instructions as string;
    expect(instructions).toContain(GROUNDING_DOCUMENT_ID_RULE);
    expect(instructions).toContain(`The trusted document ID is "${POLICY_DOCUMENT_ID}".`);
    expect(instructions).toContain(GROUNDING_STANDARD);
    expect(instructions).toContain(GROUNDING_VERDICT_RULE);
    expect(instructions).toContain(`PROMPT_VERSION=1.11`);
  });

  it("takes the id only from the trusted metadata, never from the generated content", async () => {
    const { instance, bodies } = provider(result({}));
    const content = packageUnderCheck();
    content.keyRules = content.keyRules.map((rule) => ({ ...rule, sourceReference: { ...rule.sourceReference, sourceDocumentId: "content-supplied-id" } }));
    await instance.validateContentGrounding(metadata, POLICY_SOURCE_TEXT, content);
    expect(bodies[0].instructions as string).toContain(`The trusted document ID is "${POLICY_DOCUMENT_ID}".`);
    expect(bodies[0].instructions as string).not.toContain("content-supplied-id");
  });

  it("returns a model-supplied id unchanged for the worker to replace; the gate only counts it", async () => {
    const decision = await decide(result({ sourceReferences: [{ ...reference, sourceDocumentId: "model-supplied-id" }] }));
    expect(decision).toMatchObject({ outcome: "eligible", documentIdMismatchCount: 1 });
  });

  it("refuses a response whose issue has an unknown or missing category (fails closed, nothing parsed)", async () => {
    for (const bad of [issue("warning", "made_up_category"), { message: "No category.", severity: "warning" }]) {
      const response = await provider(result({ issues: [bad] })).instance.validateContentGrounding(metadata, POLICY_SOURCE_TEXT, packageUnderCheck());
      expect(response.success).toBe(false);
      expect(response.data).toMatchObject({ grounded: false, sourceReferences: [] });
    }
  });
});

describe("grounding verdict consistency through the unchanged gate", () => {
  it("1. supported policy content is accepted", async () => {
    expect(await decide(result({ grounded: true, confidence: 0.92 }))).toMatchObject({ outcome: "eligible", reasons: [] });
  });

  it("2. an illustrative scenario consistent with the policy is accepted, with a warning", async () => {
    expect(await decide(result({ grounded: true, issues: [issue("warning", "illustrative_content")] })))
      .toMatchObject({ outcome: "eligible", warningIssueCount: 1, errorIssueCount: 0 });
  });

  it("3. an unsupported safety instruction is rejected", async () => {
    expect(await decide(result({ grounded: false, confidence: 0.9, issues: [issue("error", "unsupported_claim", "Adds a safety instruction the policy does not contain.")] })))
      .toMatchObject({ outcome: "blocked", reasons: ["NOT_GROUNDED", "ERROR_ISSUES_PRESENT"], errorIssueCount: 1 });
  });

  it("4. a contradiction of the policy is rejected", async () => {
    expect(await decide(result({ grounded: false, confidence: 0.95, issues: [issue("error", "contradiction", "Says exits may be blocked briefly.")] })))
      .toMatchObject({ outcome: "blocked", reasons: ["NOT_GROUNDED", "ERROR_ISSUES_PRESENT"] });
  });

  it("5. grounded false with zero errors is rejected as NOT_GROUNDED", async () => {
    expect(await decide(result({ grounded: false, confidence: 0.98, issues: [issue("warning", "illustrative_content"), issue("warning", "unverifiable_metadata")] })))
      .toMatchObject({ outcome: "blocked", reasons: ["NOT_GROUNDED"], confidence: 0.98, errorIssueCount: 0, warningIssueCount: 2 });
  });

  it("6. grounded false with an explicit error is rejected", async () => {
    expect(await decide(result({ grounded: false, issues: [issue("error", "unsupported_claim")] })))
      .toMatchObject({ outcome: "blocked", reasons: ["NOT_GROUNDED", "ERROR_ISSUES_PRESENT"] });
  });

  it("7. grounded true with an error is rejected", async () => {
    expect(await decide(result({ grounded: true, confidence: 0.98, issues: [issue("error", "contradiction")] })))
      .toMatchObject({ outcome: "blocked", reasons: ["ERROR_ISSUES_PRESENT"] });
  });

  it("8. grounded true, confidence 0.98, warnings only and a valid reference is accepted", async () => {
    expect(await decide(result({ grounded: true, confidence: 0.98, issues: [issue("warning", "illustrative_content"), issue("warning", "ambiguity")] })))
      .toMatchObject({ outcome: "eligible", reasons: [], warningIssueCount: 2, referenceCount: 1 });
  });

  it("9. confidence below 0.70 is rejected", async () => {
    expect(GROUNDING_CONFIDENCE_THRESHOLD).toBe(0.7);
    expect((await decide(result({ confidence: 0.69 }))).reasons).toEqual(["CONFIDENCE_BELOW_THRESHOLD"]);
    expect((await decide(result({ confidence: 0.7 }))).outcome).toBe("eligible");
  });

  it("10. no source references is rejected", async () => {
    expect((await decide(result({ sourceReferences: [] }))).reasons).toEqual(["NO_REFERENCES"]);
  });
});

describe("grounding issue diagnostics", () => {
  it("counts issues per allowlisted category, keeping warnings and errors separate, in allowlist order", () => {
    const diagnostics = groundingIssueDiagnostics([
      issue("warning", "illustrative_content"), issue("warning", "illustrative_content"), issue("warning", "unverifiable_metadata"),
      issue("error", "contradiction"), issue("error", "unsupported_claim"), issue("error", "unsupported_claim"), issue("warning", "ambiguity"),
    ]);
    expect(diagnostics).toEqual({
      version: 1,
      error: { contradiction: 1, unsupported_claim: 2 },
      warning: { ambiguity: 1, illustrative_content: 2, unverifiable_metadata: 1 },
      uncategorized: { error: 0, warning: 0 },
    });
    expect(Object.keys(diagnostics.warning)).toEqual(["ambiguity", "illustrative_content", "unverifiable_metadata"]);
  });

  it("counts a missing or unknown category as uncategorized and never copies its value", () => {
    const diagnostics = groundingIssueDiagnostics([
      { message: "No category.", severity: "warning" }, issue("error", "SECRET-CATEGORY-VALUE"), issue("warning", "__proto__"), issue("warning", "toString"),
    ]);
    expect(diagnostics).toEqual({ version: 1, error: {}, warning: {}, uncategorized: { error: 1, warning: 3 } });
    expect(JSON.stringify(diagnostics)).not.toMatch(/SECRET-CATEGORY-VALUE|__proto__|toString/);
  });

  it("skips issues without a valid severity and reads non-arrays as no issues", () => {
    expect(groundingIssueDiagnostics([{ message: "x", severity: "critical", category: "contradiction" }, null, 7])).toEqual(
      { version: 1, error: {}, warning: {}, uncategorized: { error: 0, warning: 0 } });
    for (const value of [undefined, null, "issues", { length: 1 }]) {
      expect(groundingIssueDiagnostics(value)).toEqual({ version: 1, error: {}, warning: {}, uncategorized: { error: 0, warning: 0 } });
    }
  });

  it("never stores issue messages, excerpts, generated content or personal data", () => {
    const markers = ["ISSUE-TEXT-MARKER-0d1e", "someone@example.test", EXCERPTS.scope, POLICY_TITLE, "GENERATED-CONTENT-MARKER-77aa"];
    const diagnostics = groundingIssueDiagnostics(markers.map((marker, i) => ({
      ...issue(i % 2 === 0 ? "warning" : "error", GROUNDING_ISSUE_CATEGORIES[i]), message: marker, excerpt: marker, generated: marker,
    })));
    const stored = JSON.stringify(sanitizeGroundingIssueDiagnostics(diagnostics));
    for (const marker of markers) expect(stored).not.toContain(marker);
  });

  it("caps counts and stays within the size bound in the worst case", () => {
    const many = GROUNDING_ISSUE_CATEGORIES.flatMap((category) =>
      (["error", "warning"] as const).flatMap((severity) => Array.from({ length: MAX_GROUNDING_ISSUE_COUNT + 5 }, () => issue(severity, category))));
    many.push(...Array.from({ length: MAX_GROUNDING_ISSUE_COUNT + 5 }, () => issue("warning", "unknown")));
    const diagnostics = groundingIssueDiagnostics(many);
    for (const severity of ["error", "warning"] as const) {
      for (const category of GROUNDING_ISSUE_CATEGORIES) expect(diagnostics[severity][category]).toBe(MAX_GROUNDING_ISSUE_COUNT);
    }
    expect(diagnostics.uncategorized.warning).toBe(MAX_GROUNDING_ISSUE_COUNT);
    const stored = sanitizeGroundingIssueDiagnostics(diagnostics);
    expect(stored).toEqual(diagnostics);
    expect(JSON.stringify(stored).length).toBeLessThanOrEqual(MAX_GROUNDING_ISSUE_DIAGNOSTICS_JSON_LENGTH);
  });

  it("the storage check rebuilds from the allowlists: unknown keys and text are dropped, malformed values store nothing", () => {
    const valid = groundingIssueDiagnostics([issue("warning", "ambiguity")]);
    expect(sanitizeGroundingIssueDiagnostics({ ...valid, message: "leak", warning: { ...valid.warning, other: 3, note: "leak" } }))
      .toEqual({ version: 1, error: {}, warning: { ambiguity: 1 }, uncategorized: { error: 0, warning: 0 } });
    for (const bad of [
      null, "x", { ...valid, version: 2 }, { ...valid, error: [] }, { ...valid, warning: { ambiguity: 0 } }, { ...valid, warning: { ambiguity: 1.5 } },
      { ...valid, warning: { ambiguity: MAX_GROUNDING_ISSUE_COUNT + 1 } }, { ...valid, warning: { ambiguity: "1" } },
      { ...valid, uncategorized: { error: -1, warning: 0 } }, { ...valid, uncategorized: null },
    ]) {
      expect(sanitizeGroundingIssueDiagnostics(bad)).toBeNull();
    }
  });
});
