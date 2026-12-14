import { beforeEach, describe, expect, it, jest } from "@jest/globals";

// The OpenAI client is replaced before the provider is imported: no network
// request is ever made. Each test decides what `responses.create` returns.
type CreateArgs = {
  model: string;
  instructions?: string;
  input: Array<{ role: string; content: string }> | string;
  text: { format: { type: string; name: string; schema: Record<string, unknown>; strict: boolean } };
};
const mockCreate = jest.fn<(args: CreateArgs) => Promise<unknown>>();

jest.mock("openai", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({ responses: { create: (args: CreateArgs) => mockCreate(args) } })),
}));

import { OpenAIProvider, PROVIDER_OUTPUT_FORMATS, buildStrictTextFormat, toOutboundJsonSchema } from "@/services/ai/providers/openai.provider";
import { MockAIProvider } from "@/services/ai/mock-ai-provider";
import { validateSourceExcerpts } from "@/services/ai/content-validation.service";
import { buildLessonPrompt } from "@/services/ai/prompts/lesson.prompt";
import type { ProviderPrompt } from "@/services/ai/prompts/untrusted-input";
import { buildQuizPrompt } from "@/services/ai/prompts/quiz.prompt";
import { buildScenarioPrompt } from "@/services/ai/prompts/scenario.prompt";
import { buildFlashcardPrompt } from "@/services/ai/prompts/flashcard.prompt";
import { buildKeyRulePrompt } from "@/services/ai/prompts/key-rule.prompt";
import type { PolicyAnalysis, PolicyDocumentMetadata } from "@/types/ai-content";
import {
  EXCERPTS,
  MALFORMED_JSON_OUTPUT_TEXT,
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  VALID_OUTPUT_BY_FORMAT,
  emptyKeyRuleListOutput,
  emptyLessonListOutput,
  flashcardsMissingSourceReferenceOutput,
  keyRulesBareArrayOutput,
  keyRulesEmptyRuleOutput,
  keyRulesMissingSourceExcerptOutput,
  keyRulesMissingSourceReferenceOutput,
  keyRulesWrongRootKeyOutput,
  legacyBareArrayLessonsOutput,
  lessonsMissingContentOutput,
  lessonsMissingSourceExcerptOutput,
  lessonsWrongRootKeyOutput,
  quizInvalidDifficultyOutput,
  responsesApiResult,
  scenarioXpOutOfRangeOutput,
  validFlashcardListOutput,
  validKeyRuleListOutput,
  validLessonListOutput,
  validQuizListOutput,
  validScenarioListOutput,
  withoutKey,
} from "@/test/fixtures/openai-provider-responses";

const metadata: PolicyDocumentMetadata = {
  id: POLICY_DOCUMENT_ID,
  name: POLICY_TITLE,
  type: "pdf",
  size: POLICY_SOURCE_TEXT.length,
  uploadedAt: "2026-11-05T00:00:00.000Z",
  pages: 1,
  source: "policy_documents",
  status: "AI_GENERATED",
};

const analysis: PolicyAnalysis = {
  documentId: POLICY_DOCUMENT_ID,
  pagesAnalyzed: 1,
  topics: ["Evacuation"],
  estimatedReadingTimeMinutes: 5,
  majorSections: ["4. Evacuation Procedure"],
  potentialAmbiguities: [],
  potentialSafetySensitiveStatements: [EXCERPTS.lifts, EXCERPTS.fireDoors],
  status: "AI_GENERATED",
};

const normalized = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
const inSource = (text: string) => normalized(POLICY_SOURCE_TEXT).includes(normalized(text));

function respondWith(payload: unknown, outputText?: string) {
  mockCreate.mockResolvedValueOnce(responsesApiResult(payload, outputText));
}

beforeEach(() => {
  mockCreate.mockReset();
});

// ---------------------------------------------------------------------------
// Strict JSON Schema request contract
// ---------------------------------------------------------------------------

type JsonSchemaNode = {
  type?: string | string[];
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: unknown;
  items?: JsonSchemaNode;
  anyOf?: JsonSchemaNode[];
  default?: unknown;
};

/** Walks a JSON Schema and returns every strict-mode violation found. */
function strictModeViolations(node: JsonSchemaNode, path = "$"): string[] {
  const violations: string[] = [];
  if ("default" in node) violations.push(`${path}: uses "default"`);
  if (node.properties) {
    if (node.additionalProperties !== false) violations.push(`${path}: additionalProperties is not false`);
    const keys = Object.keys(node.properties).sort();
    const required = [...(node.required ?? [])].sort();
    if (JSON.stringify(keys) !== JSON.stringify(required)) violations.push(`${path}: not every property is required`);
    for (const [key, child] of Object.entries(node.properties)) violations.push(...strictModeViolations(child, `${path}.${key}`));
  }
  if (node.items) violations.push(...strictModeViolations(node.items, `${path}[]`));
  for (const [index, option] of (node.anyOf ?? []).entries()) violations.push(...strictModeViolations(option, `${path}|${index}`));
  return violations;
}

describe("OpenAIProvider — strict JSON Schema output formats", () => {
  it.each(Object.entries(PROVIDER_OUTPUT_FORMATS))("%s has an object root and satisfies strict-mode rules", (_key, format) => {
    const textFormat = buildStrictTextFormat(format);
    const schema = textFormat.schema as JsonSchemaNode;

    expect(textFormat.type).toBe("json_schema");
    expect(textFormat.strict).toBe(true);
    expect(textFormat.name).toBe(format.name);
    expect(schema.type).toBe("object");
    expect(strictModeViolations(schema)).toEqual([]);
  });

  it("requires a verbatim sourceExcerpt and the lesson body in the lesson schema", () => {
    const schema = buildStrictTextFormat(PROVIDER_OUTPUT_FORMATS.lessons).schema as JsonSchemaNode;
    const lesson = schema.properties!.lessons.items!;

    expect(lesson.required).toEqual(expect.arrayContaining(["description", "content", "sourceReferences"]));
    expect(lesson.properties!.sourceReferences.items!.required).toEqual(expect.arrayContaining(["sourceExcerpt", "sourcePage"]));
  });

  it("sends a strict json_schema format with the matching schema for each list generation", async () => {
    const calls: Array<[string, () => Promise<unknown>]> = [
      ["lesson_list", () => new OpenAIProvider("sk-test", "gpt-test").generateLessons(metadata, analysis, POLICY_SOURCE_TEXT)],
      ["quiz_question_list", () => new OpenAIProvider("sk-test", "gpt-test").generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT)],
      ["scenario_list", () => new OpenAIProvider("sk-test", "gpt-test").generateScenarios(metadata, analysis, POLICY_SOURCE_TEXT)],
      ["flashcard_list", () => new OpenAIProvider("sk-test", "gpt-test").generateFlashcards(metadata, analysis, POLICY_SOURCE_TEXT)],
      ["key_rule_list", () => new OpenAIProvider("sk-test", "gpt-test").generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT)],
    ];

    for (const [formatName, call] of calls) {
      respondWith(VALID_OUTPUT_BY_FORMAT[formatName]);
      await call();
      const request = mockCreate.mock.calls.at(-1)![0];
      expect(request.model).toBe("gpt-test");
      expect(request.text.format).toMatchObject({ type: "json_schema", name: formatName, strict: true });
      expect(request.text.format.schema).toMatchObject({ type: "object", additionalProperties: false });
      // Stage 2B: the policy text is untrusted user input; the reference rules are trusted instructions.
      const userContents = (request.input as Array<{ role: string; content: string }>).map((message) => message.content);
      expect(userContents.some((content) => content.includes(POLICY_SOURCE_TEXT))).toBe(true);
      expect(request.instructions).toContain(`sourceDocumentId must be "${POLICY_DOCUMENT_ID}"`);
      expect(request.instructions).not.toContain(POLICY_SOURCE_TEXT);
    }
  });

  it("never requests the unstructured json_object format", async () => {
    const provider = new OpenAIProvider("sk-test", "gpt-test");
    for (const payload of Object.values(VALID_OUTPUT_BY_FORMAT)) respondWith(payload);

    await provider.analyzePolicy(metadata, POLICY_SOURCE_TEXT);
    await provider.generateSummary(metadata, analysis, POLICY_SOURCE_TEXT);
    await provider.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    await provider.generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT);
    await provider.generateScenarios(metadata, analysis, POLICY_SOURCE_TEXT);
    await provider.generateFlashcards(metadata, analysis, POLICY_SOURCE_TEXT);
    await provider.generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(mockCreate).toHaveBeenCalledTimes(7);
    for (const [request] of mockCreate.mock.calls) {
      expect(request.text.format.type).toBe("json_schema");
      expect(request.text.format.strict).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// List prompts match the response structure
// ---------------------------------------------------------------------------

/** Every key used anywhere in a JSON value, with its count (keywords and property names alike). */
function keyCounts(node: unknown, counts = new Map<string, number>()): Map<string, number> {
  if (Array.isArray(node)) node.forEach((item) => keyCounts(item, counts));
  else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      keyCounts(value, counts);
    }
  }
  return counts;
}

describe("outbound Structured Outputs schema (GPT-6 Luna compatibility: no minLength sent)", () => {
  const sample = () => ({
    type: "object",
    additionalProperties: false,
    required: ["title", "minLength", "items", "choice"],
    properties: {
      title: { type: "string", minLength: 1, pattern: "^[A-Z]", format: "date" },
      // A PROPERTY named minLength is data, not the keyword: it must be kept.
      minLength: { type: "integer", minimum: 0, maximum: 10 },
      items: {
        type: "array", minItems: 2, maxItems: 5,
        items: {
          type: "object", additionalProperties: false, required: ["label", "nested"],
          properties: {
            label: { type: "string", minLength: 3, enum: ["abc", "def"] },
            nested: { type: "array", items: { type: "string", minLength: 1 } },
          },
        },
      },
      choice: { anyOf: [{ type: "string", minLength: 2 }, { type: "null" }] },
    },
    $defs: { reused: { type: "string", minLength: 4, const: "x" } },
  });

  it("removes minLength at every depth (objects, arrays, anyOf branches, $defs)", () => {
    expect(JSON.stringify(toOutboundJsonSchema(sample()))).not.toMatch(/"minLength":\{?[0-9]/);
    const out = toOutboundJsonSchema(sample()) as ReturnType<typeof sample>;
    expect(out.properties.title).toEqual({ type: "string", pattern: "^[A-Z]", format: "date" });
    expect(out.properties.items.items.properties.label).toEqual({ type: "string", enum: ["abc", "def"] });
    expect(out.properties.items.items.properties.nested.items).toEqual({ type: "string" });
    expect(out.properties.choice.anyOf).toEqual([{ type: "string" }, { type: "null" }]);
    expect(out.$defs.reused).toEqual({ type: "string", const: "x" });
  });

  it("keeps every other keyword, and property names and data values that happen to be called minLength", () => {
    const out = toOutboundJsonSchema(sample()) as ReturnType<typeof sample>;
    expect(out.properties.minLength).toEqual({ type: "integer", minimum: 0, maximum: 10 });
    expect(out.required).toEqual(["title", "minLength", "items", "choice"]);
    expect(out.properties.items).toMatchObject({ type: "array", minItems: 2, maxItems: 5 });
    expect(out.additionalProperties).toBe(false);
    const before = keyCounts(sample());
    const after = keyCounts(out);
    // Exactly the five minLength keywords are gone; the property named minLength (and every other key) stays.
    expect(before.get("minLength")).toBe(6);
    expect(after.get("minLength")).toBe(1);
    for (const [key, count] of before) if (key !== "minLength") expect([key, after.get(key)]).toEqual([key, count]);
  });

  it("never modifies its input (returns a deep copy)", () => {
    const input = sample();
    const snapshot = JSON.stringify(input);
    const out = toOutboundJsonSchema(input) as ReturnType<typeof sample>;
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(out).not.toBe(input);
    expect(out.properties).not.toBe(input.properties);
    expect(out.required).not.toBe(input.required);
  });

  it.each(Object.entries(PROVIDER_OUTPUT_FORMATS).filter(([key]) => key !== "riskInsight"))(
    "%s: the transmitted schema has no minLength, keeps every other keyword and still satisfies strict mode",
    (_key, format) => {
      const built = buildStrictTextFormat(format).schema;
      const snapshot = JSON.stringify(built);
      const transmitted = toOutboundJsonSchema(built) as JsonSchemaNode;

      expect(JSON.stringify(built)).toMatch(/"minLength"/); // the source schema keeps its non-empty-string checks
      expect(JSON.stringify(transmitted)).not.toMatch(/"minLength"/);
      expect(JSON.stringify(built)).toBe(snapshot); // not mutated
      expect(strictModeViolations(transmitted)).toEqual([]);
      expect(transmitted.type).toBe("object");
      const before = keyCounts(built);
      const after = keyCounts(transmitted);
      for (const [key, count] of before) if (key !== "minLength") expect([key, after.get(key)]).toEqual([key, count]);
    },
  );

  it("sends the transformed schema in the request body for every list generation (mocked SDK)", async () => {
    const calls: Array<[keyof typeof PROVIDER_OUTPUT_FORMATS, string, () => Promise<unknown>]> = [
      ["lessons", "lesson_list", () => new OpenAIProvider("sk-test", "gpt-test").generateLessons(metadata, analysis, POLICY_SOURCE_TEXT)],
      ["quizQuestions", "quiz_question_list", () => new OpenAIProvider("sk-test", "gpt-test").generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT)],
      ["scenarios", "scenario_list", () => new OpenAIProvider("sk-test", "gpt-test").generateScenarios(metadata, analysis, POLICY_SOURCE_TEXT)],
      ["flashcards", "flashcard_list", () => new OpenAIProvider("sk-test", "gpt-test").generateFlashcards(metadata, analysis, POLICY_SOURCE_TEXT)],
      ["keyRules", "key_rule_list", () => new OpenAIProvider("sk-test", "gpt-test").generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT)],
    ];
    for (const [key, formatName, call] of calls) {
      respondWith(VALID_OUTPUT_BY_FORMAT[formatName]);
      await call();
      const request = mockCreate.mock.calls.at(-1)![0];
      expect(request.text.format.schema).toEqual(toOutboundJsonSchema(buildStrictTextFormat(PROVIDER_OUTPUT_FORMATS[key]).schema));
      expect(JSON.stringify(request.text.format.schema)).not.toMatch(/"minLength"/);
    }
  });

  /** Every path to a string value in `value` (object keys and array indexes). */
  function stringPaths(value: unknown, path: Array<string | number> = []): Array<Array<string | number>> {
    if (typeof value === "string") return [path];
    if (Array.isArray(value)) return value.flatMap((item, index) => stringPaths(item, [...path, index]));
    if (value && typeof value === "object") return Object.entries(value).flatMap(([key, child]) => stringPaths(child, [...path, key]));
    return [];
  }
  const withEmptyString = (value: unknown, path: Array<string | number>): unknown => {
    const copy = structuredClone(value) as Record<string | number, unknown>;
    let node = copy as Record<string | number, unknown>;
    for (const key of path.slice(0, -1)) node = node[key] as Record<string | number, unknown>;
    node[path[path.length - 1]] = "";
    return copy;
  };

  it.each(Object.entries(PROVIDER_OUTPUT_FORMATS).filter(([key]) => key !== "riskInsight"))(
    "%s: the received schema still rejects an empty string in every string field of a valid response",
    (_key, format) => {
      const valid = VALID_OUTPUT_BY_FORMAT[format.name];
      expect(format.received.safeParse(valid).success).toBe(true);
      const paths = stringPaths(valid);
      expect(paths.length).toBeGreaterThan(0);
      const accepted = paths.filter((path) => format.received.safeParse(withEmptyString(valid, path)).success).map((path) => path.join("."));
      expect(accepted).toEqual([]);
    },
  );

  it("through the provider, a response with an empty string or too few items is rejected (schema_validation_failed)", async () => {
    const valid = VALID_OUTPUT_BY_FORMAT.lesson_list as { lessons: Array<Record<string, unknown>> };
    respondWith({ lessons: valid.lessons.slice(0, 1) });
    const tooFew = await new OpenAIProvider("sk-test", "gpt-6-luna").generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(tooFew).toMatchObject({ success: false, failureKind: "content", failureCode: "schema_validation_failed" });

    respondWith({ lessons: valid.lessons.map((lesson, i) => (i === 0 ? { ...lesson, description: "" } : lesson)) });
    const empty = await new OpenAIProvider("sk-test", "gpt-6-luna").generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(empty).toMatchObject({ success: false, failureKind: "content", failureCode: "schema_validation_failed" });
  });

  it("received responses are still validated in full: empty strings and out-of-range item counts are rejected", () => {
    const valid = VALID_OUTPUT_BY_FORMAT.lesson_list as { lessons: Array<Record<string, unknown>> };
    expect(PROVIDER_OUTPUT_FORMATS.lessons.received.safeParse(valid).success).toBe(true);
    const emptyTitle = { lessons: valid.lessons.map((lesson, i) => (i === 0 ? { ...lesson, title: "" } : lesson)) };
    expect(PROVIDER_OUTPUT_FORMATS.lessons.received.safeParse(emptyTitle).success).toBe(false);
    expect(PROVIDER_OUTPUT_FORMATS.lessons.received.safeParse({ lessons: valid.lessons.slice(0, 1) }).success).toBe(false);
    const quiz = VALID_OUTPUT_BY_FORMAT.quiz_question_list as { quizQuestions: Array<Record<string, unknown>> };
    const emptyQuestion = { quizQuestions: quiz.quizQuestions.map((q, i) => (i === 0 ? { ...q, question: "" } : q)) };
    expect(PROVIDER_OUTPUT_FORMATS.quizQuestions.received.safeParse(emptyQuestion).success).toBe(false);
    expect(PROVIDER_OUTPUT_FORMATS.summary.received.safeParse({ ...(VALID_OUTPUT_BY_FORMAT.policy_summary as object), shortSummary: "" }).success).toBe(false);
  });
});

describe("list-generation prompts", () => {
  it.each<[string, (policyTitle: string, extractedText: string, documentId?: string) => ProviderPrompt]>([
    ["lessons", buildLessonPrompt],
    ["quizQuestions", buildQuizPrompt],
    ["scenarios", buildScenarioPrompt],
    ["flashcards", buildFlashcardPrompt],
    ["keyRules", buildKeyRulePrompt],
  ])("asks for a JSON object keyed by %s, not a bare array", (key, build) => {
    const built = build(POLICY_TITLE, POLICY_SOURCE_TEXT, POLICY_DOCUMENT_ID);
    const prompt = built.instructions;

    expect(prompt).toContain(`exactly one key, "${key}"`);
    expect(prompt).toContain(`{ "${key}": [`);
    expect(prompt).not.toMatch(/Return strict JSON array/i);
    expect(prompt).toMatch(/sourceExcerpt must be a single passage copied VERBATIM/);
    expect(prompt).toContain("never in sourceExcerpt");
    // Stage 2B: the policy text is supplied, unchanged, as untrusted input only.
    expect(built.input.some((message) => message.content.includes(POLICY_SOURCE_TEXT))).toBe(true);
    expect(prompt).not.toContain(POLICY_SOURCE_TEXT);
  });

  it("asks for a concise rule in the model's words and a separate verbatim excerpt", () => {
    const prompt = buildKeyRulePrompt(POLICY_TITLE, POLICY_SOURCE_TEXT, POLICY_DOCUMENT_ID).instructions;
    expect(prompt).toContain("rule is a concise, meaningful instruction written in your own words");
    expect(prompt).toContain("rule and sourceReference.sourceExcerpt are different fields");
    expect(prompt).toContain("its sourceSection must be the section that contains that passage");
    expect(prompt).toContain("If the policy text does not support a rule, leave it out.");
  });

  it("asks for the full lesson body separately from the description", () => {
    const prompt = buildLessonPrompt(POLICY_TITLE, POLICY_SOURCE_TEXT, POLICY_DOCUMENT_ID).instructions;
    expect(prompt).toContain("content is the full lesson body");
    expect(prompt).toContain("not a repeat of description");
  });
});

// ---------------------------------------------------------------------------
// Valid responses are mapped without losing fields
// ---------------------------------------------------------------------------

describe("OpenAIProvider — valid list responses", () => {
  it("keeps the lesson body and the verbatim excerpt separate from the description", async () => {
    respondWith(validLessonListOutput);
    const result = await new OpenAIProvider("sk-test").generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result.success).toBe(true);
    // Stage 2C: the fixture holds the approved minimum of 4 lessons.
    expect(result.data).toHaveLength(validLessonListOutput.lessons.length);
    result.data.forEach((lesson, index) => {
      const fixture = validLessonListOutput.lessons[index];
      expect(lesson).toMatchObject({
        id: fixture.id,
        description: fixture.description,
        content: fixture.content,
        sourceDocumentId: POLICY_DOCUMENT_ID,
        sourceSection: fixture.sourceReferences[0].sourceSection,
        sourceExcerpt: fixture.sourceReferences[0].sourceExcerpt,
        status: "AI_GENERATED",
      });
      expect(lesson.content).not.toBe(lesson.description);
      expect(lesson.sourceExcerpt).not.toBe(lesson.description);
    });
  });

  it("keeps quiz explanations separate from their source excerpts", async () => {
    respondWith(validQuizListOutput);
    const result = await new OpenAIProvider("sk-test").generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result.success).toBe(true);
    result.data.forEach((question, index) => {
      const fixture = validQuizListOutput.quizQuestions[index];
      expect(question.explanation).toBe(fixture.explanation);
      expect(question.sourceExcerpt).toBe(fixture.sourceReference.sourceExcerpt);
      expect(question.correctAnswer).toBe(fixture.correctAnswer);
    });
  });

  it("keeps scenario explanations separate from their source excerpts", async () => {
    respondWith(validScenarioListOutput);
    const result = await new OpenAIProvider("sk-test").generateScenarios(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result.success).toBe(true);
    expect(result.data[0].explanation).toBe(validScenarioListOutput.scenarios[0].explanation);
    expect(result.data[0].sourceExcerpt).toBe(EXCERPTS.exitsClear);
  });

  it("keeps flashcard answers separate from their source excerpts", async () => {
    respondWith(validFlashcardListOutput);
    const result = await new OpenAIProvider("sk-test").generateFlashcards(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result.success).toBe(true);
    expect(result.data.map((card) => card.back)).toEqual(validFlashcardListOutput.flashcards.map((card) => card.back));
    expect(result.data.slice(0, 2).map((card) => card.sourceExcerpt)).toEqual([EXCERPTS.lifts, EXCERPTS.fireWatch]);
    expect(result.data.map((card) => card.sourceExcerpt)).toEqual(validFlashcardListOutput.flashcards.map((card) => card.sourceReference.sourceExcerpt));
  });

  it("keeps key-rule wording, source section and verbatim excerpt in separate fields", async () => {
    respondWith(validKeyRuleListOutput);
    const result = await new OpenAIProvider("sk-test").generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    // Stage 2C: the fixture holds the approved minimum of 8 key rules.
    expect(result.data).toHaveLength(validKeyRuleListOutput.keyRules.length);
    result.data.forEach((rule, index) => {
      const fixture = validKeyRuleListOutput.keyRules[index];
      expect(rule).toEqual({
        id: fixture.id,
        rule: fixture.rule,
        category: fixture.category,
        status: "AI_GENERATED",
        sourceDocumentId: POLICY_DOCUMENT_ID,
        sourceSection: fixture.sourceReference.sourceSection,
        sourceExcerpt: fixture.sourceReference.sourceExcerpt,
      });
      expect(rule.sourceExcerpt).not.toBe(rule.rule);
    });
  });

  it("does not derive key rules or excerpts from the analysis statements", async () => {
    respondWith(validKeyRuleListOutput);
    const result = await new OpenAIProvider("sk-test").generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT);
    const analysisStatements: string[] = analysis.potentialSafetySensitiveStatements;

    expect(result.data.map((rule) => rule.rule).filter((text) => analysisStatements.includes(text))).toEqual([]);
    expect(result.data.slice(0, 3).map((rule) => rule.sourceExcerpt)).toEqual([EXCERPTS.fireDoors, EXCERPTS.lifts, EXCERPTS.hotWorkPermit]);
    expect(result.data.map((rule) => rule.sourceExcerpt)).toEqual(validKeyRuleListOutput.keyRules.map((rule) => rule.sourceReference.sourceExcerpt));
  });

  it("fixture excerpts are genuine source passages and generated fields are not", () => {
    const excerpts = [
      ...validLessonListOutput.lessons.flatMap((lesson) => lesson.sourceReferences.map((reference) => reference.sourceExcerpt)),
      ...validQuizListOutput.quizQuestions.map((question) => question.sourceReference.sourceExcerpt),
      ...validScenarioListOutput.scenarios.map((scenario) => scenario.sourceReference.sourceExcerpt),
      ...validFlashcardListOutput.flashcards.map((card) => card.sourceReference.sourceExcerpt),
      ...validKeyRuleListOutput.keyRules.map((rule) => rule.sourceReference.sourceExcerpt),
    ];
    const generated = [
      ...validKeyRuleListOutput.keyRules.map((rule) => rule.rule),
      ...validLessonListOutput.lessons.flatMap((lesson) => [lesson.description, lesson.content]),
      ...validQuizListOutput.quizQuestions.map((question) => question.explanation),
      ...validScenarioListOutput.scenarios.map((scenario) => scenario.explanation),
      ...validFlashcardListOutput.flashcards.map((card) => card.back),
    ];

    expect(excerpts.every(inSource)).toBe(true);
    expect(generated.filter(inSource)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Invalid responses fail closed
// ---------------------------------------------------------------------------

describe("OpenAIProvider — invalid list responses", () => {
  const provider = () => new OpenAIProvider("sk-test");

  it.each([
    ["a bare array (the pre-C1 prompt shape)", legacyBareArrayLessonsOutput],
    ["the wrong root key", lessonsWrongRootKeyOutput],
    ["an empty lesson list", emptyLessonListOutput],
    ["a lesson without its content body", lessonsMissingContentOutput],
    ["a lesson reference without a source excerpt", lessonsMissingSourceExcerptOutput],
  ])("rejects lessons given %s", async (_label, payload) => {
    respondWith(payload);
    const result = await provider().generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result.success).toBe(false);
    expect(result.data).toEqual([]);
    expect(result.errors?.[0]).toBeTruthy();
  });

  it.each([
    ["a bare array", keyRulesBareArrayOutput],
    ["the wrong root key", keyRulesWrongRootKeyOutput],
    ["an empty key-rule list", emptyKeyRuleListOutput],
    ["a rule without a source reference", keyRulesMissingSourceReferenceOutput],
    ["a source reference without an excerpt", keyRulesMissingSourceExcerptOutput],
    ["an empty rule", keyRulesEmptyRuleOutput],
  ])("rejects key rules given %s, with no fallback rule", async (_label, payload) => {
    respondWith(payload);
    const result = await provider().generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT);

    expect(result.success).toBe(false);
    expect(result.data).toEqual([]);
    expect(result.errors?.[0]).toBeTruthy();
  });

  it("rejects truncated key-rule JSON, with no fallback rule", async () => {
    respondWith(null, MALFORMED_JSON_OUTPUT_TEXT);
    const result = await provider().generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(result).toMatchObject({ success: false, data: [] });
  });

  it("returns no fallback rule when the key-rule call fails", async () => {
    mockCreate.mockRejectedValueOnce(new Error("OpenAI API error: rate_limit_exceeded"));
    const result = await provider().generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT);
    // A plain Error is not an SDK error, so it is not assumed to be transient.
    // Stage 2D.2: the request was attempted, so it is accounted as attempted without usage.
    // 2026-12-14: it also says which failure it was (fixed vocabulary only, never the message).
    expect(result).toEqual({ success: false, data: [], errors: ["OpenAI API error: rate_limit_exceeded"], failureKind: "unknown", failureDiagnostics: { kind: "unknown", errorClass: "other" }, usage: { reported: false, model: expect.any(String) } });
  });

  it("rejects a quiz question with an out-of-contract difficulty", async () => {
    respondWith(quizInvalidDifficultyOutput);
    const result = await provider().generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(result).toMatchObject({ success: false, data: [] });
  });

  it("rejects a scenario whose XP reward is out of range", async () => {
    respondWith(scenarioXpOutOfRangeOutput);
    const result = await provider().generateScenarios(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(result).toMatchObject({ success: false, data: [] });
  });

  it("rejects flashcards without a source reference", async () => {
    respondWith(flashcardsMissingSourceReferenceOutput);
    const result = await provider().generateFlashcards(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(result).toMatchObject({ success: false, data: [] });
  });

  it("rejects truncated JSON output", async () => {
    respondWith(null, MALFORMED_JSON_OUTPUT_TEXT);
    const result = await provider().generateLessons(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(result).toMatchObject({ success: false, data: [] });
  });

  it("rejects an empty response", async () => {
    respondWith(null, "");
    const result = await provider().generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT);
    expect(result).toMatchObject({ success: false, data: [], errors: ["OpenAI response was empty."] });
  });

  it("rejects a policy analysis that omits a required list instead of defaulting it", async () => {
    respondWith(withoutKey(VALID_OUTPUT_BY_FORMAT.policy_analysis as Record<string, unknown>, "ambiguities"));
    const result = await provider().analyzePolicy(metadata, POLICY_SOURCE_TEXT);
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Mock provider cites the document it is given
// ---------------------------------------------------------------------------

describe("MockAIProvider — source excerpts", () => {
  it("quotes passages from the supplied policy text, so excerpts verify against an independent document", async () => {
    const mock = new MockAIProvider();
    const lessons = (await mock.generateLessons(metadata, analysis, POLICY_SOURCE_TEXT)).data;
    const quiz = (await mock.generateQuiz(metadata, analysis, POLICY_SOURCE_TEXT)).data;
    const scenarios = (await mock.generateScenarios(metadata, analysis, POLICY_SOURCE_TEXT)).data;
    const flashcards = (await mock.generateFlashcards(metadata, analysis, POLICY_SOURCE_TEXT)).data;
    const keyRules = (await mock.generateKeyRules(metadata, analysis, POLICY_SOURCE_TEXT)).data;

    const items = [...lessons, ...quiz, ...scenarios, ...flashcards, ...keyRules].map((item, index) => ({ label: `Item ${index + 1}`, excerpt: item.sourceExcerpt }));
    expect(validateSourceExcerpts(items, POLICY_SOURCE_TEXT)).toEqual([]);
    for (const lesson of lessons) {
      expect(lesson.content).toBeTruthy();
      expect(lesson.content).not.toBe(lesson.description);
    }
  });
});
