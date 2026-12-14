import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import { createAiJobDbFake, type AiJobDbFake } from "@/test/mocks/ai-job-db-fake";

/**
 * PROMPT_VERSION 1.7: grounding issue locations.
 *
 * Part 1: the provider schema, the stored-package schema and the prompt. Part 2: the pure builder
 * (server-side resolution of the model's location against the package's own item ids). Part 3: the
 * storage sanitiser and its bounds. Part 4: the worker, with the real OpenAIProvider and only
 * `responses.create` and the database faked. No network, OpenAI or database access.
 *
 * These controlled fixtures prove how locations are validated, resolved, bounded and stored. They do
 * NOT show that GPT-6 Luna will locate issues correctly: that can only be observed in a live run.
 */

type CreateArgs = { text: { format: { name: string } } };
const mockCreate = jest.fn<(args: CreateArgs, options?: unknown) => Promise<unknown>>();
const mockDb: { current: AiJobDbFake | null } = { current: null };
const mockReportServerError = jest.fn();

jest.mock("openai", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    responses: { create: (args: CreateArgs, options?: unknown) => mockCreate(args, options) },
  })),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => mockDb.current!.client.from(table),
    rpc: (name: string, args: Record<string, unknown>) => mockDb.current!.client.rpc(name, args),
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: (...args: unknown[]) => mockReportServerError(...args) }));
jest.mock("@/services/ai/ai-provider-factory", () => {
  const actual = jest.requireActual<typeof import("@/services/ai/ai-provider-factory")>("@/services/ai/ai-provider-factory");
  return { AIProviderConfigurationError: actual.AIProviderConfigurationError, assertAIProviderConfiguration: jest.fn(), getAIProvider: jest.fn() };
});

import { getAIProvider } from "@/services/ai/ai-provider-factory";
import { AI_JOB_MAX_ATTEMPTS, processQueuedAiGenerationJobs } from "./ai-job.service";
import { OpenAIProvider, buildStrictTextFormat, PROVIDER_OUTPUT_FORMATS } from "@/services/ai/providers/openai.provider";
import * as groundingDiagnosticsModule from "@/services/ai/grounding-diagnostics";
import {
  GROUNDING_ISSUE_LOCATIONS_VERSION,
  GROUNDING_ITEM_EXCERPT_STATUSES,
  GROUNDING_LOCATION_RESOLUTIONS,
  MAX_GROUNDING_ISSUE_LOCATION_ENTRIES,
  MAX_GROUNDING_ISSUE_LOCATIONS_JSON_LENGTH,
  MAX_GROUNDING_LOCATION_INDEX,
  groundingIssueLocations,
  sanitizeGroundingIssueLocations,
  type GroundingIssueLocationDiagnostics,
  type GroundingIssueLocationInput,
} from "@/services/ai/grounding-diagnostics";
import {
  aiGeneratedPayloadSchema,
  contentGroundingResultSchema,
  GROUNDING_ISSUE_CATEGORIES,
  GROUNDING_ITEM_SECTIONS,
  GROUNDING_LOCATION_FIELDS,
  GROUNDING_LOCATION_SECTIONS,
  GROUNDING_SECTION_FIELDS,
  groundingProviderOutputSchema,
  PROMPT_VERSION,
} from "@/services/ai/ai-schemas";
import { buildGroundingPrompt, GROUNDING_DEFINITIONS, GROUNDING_LOCATION_RULE } from "@/services/ai/prompts/grounding.prompt";
import { GROUNDING_CONFIDENCE_THRESHOLD, LEGACY_OMISSION_MARKER } from "@/services/ai/content-validation.service";
import { evaluateGroundingDecision } from "@/services/ai/grounding-decision";
import {
  EXCERPTS,
  PACKAGE_GROUNDING_LOCATION,
  POLICY_DOCUMENT_ID,
  POLICY_SOURCE_TEXT,
  POLICY_TITLE,
  VALID_OUTPUT_BY_FORMAT,
  groundingIssue,
  responsesApiResult,
  validGroundingOutput,
  validLessonListOutput,
} from "@/test/fixtures/openai-provider-responses";

/** Must never be stored: stands in for issue text, model-written ids and generated content. */
const SENTINEL = "SENTINEL-LOCATION-5f2c";

const at = (section: string, itemId: string | null, field: string | null) => ({ section, itemId, field });
const issueAt = (severity: "warning" | "error", category: string, location: unknown, message = `${SENTINEL} issue text`) =>
  ({ message, severity, category, location });

const reference = (excerpt: string, sourceDocumentId = POLICY_DOCUMENT_ID) =>
  ({ sourceDocumentId, sourceSection: "Section", sourcePage: null, sourceExcerpt: excerpt, sourceReference: "Policy - Section" });

/** A package as the worker builds it: server ids, and each item's own excerpt (valid or deliberately not). */
const PACKAGE = {
  lessons: [
    { id: "lesson-1", content: SENTINEL, sourceReferences: [reference(EXCERPTS.scope)] },
    { id: "lesson-2", content: SENTINEL, sourceReferences: [reference(EXCERPTS.exitsClear)] },
    { id: "lesson-3", content: SENTINEL, sourceReferences: [reference("")] },
  ],
  quizQuestions: [
    { id: "quiz-1", question: SENTINEL, sourceReference: reference(EXCERPTS.alarm) },
    { id: "quiz-2", question: SENTINEL, sourceReference: reference("Report hazards to supervisors.") },
  ],
  scenarios: [{ id: "scenario-1", situation: SENTINEL, sourceReference: reference(EXCERPTS.lifts) }],
  flashcards: [{ id: "flashcard-1", front: SENTINEL, sourceReference: reference(`${EXCERPTS.scope} ${LEGACY_OMISSION_MARKER}`) }],
  keyRules: [
    { id: "rule-1", rule: SENTINEL, sourceReference: reference(EXCERPTS.hotWorkPermit) },
    { id: "rule-2", rule: SENTINEL, sourceReference: reference("Every visitor must sign the fire register at the main gate on arrival.") },
  ],
};

const build = (issues: unknown, overrides: Partial<GroundingIssueLocationInput> = {}) => groundingIssueLocations({
  issues, sourceReferences: [reference(EXCERPTS.scope)], payload: PACKAGE, sourceText: POLICY_SOURCE_TEXT, trustedDocumentId: POLICY_DOCUMENT_ID, ...overrides,
});

// ---------------------------------------------------------------------------------------------
// Part 1: schemas and prompt
// ---------------------------------------------------------------------------------------------

describe("PROMPT_VERSION 1.7 schemas", () => {
  const groundingResult = (issues: unknown[]) => ({ issues, sourceReferences: [reference(EXCERPTS.scope)], grounded: true, confidence: 0.9 });

  it("is now 1.10 (location introduced in 1.7)", () => {
    expect(PROMPT_VERSION).toBe("1.11");
  });

  it("9. the strict provider schema requires a valid location on every issue", () => {
    expect(groundingProviderOutputSchema.safeParse(groundingResult([issueAt("warning", "ambiguity", at("lessons", "lesson-1", "content"))])).success).toBe(true);
    expect(groundingProviderOutputSchema.safeParse(groundingResult([issueAt("warning", "ambiguity", PACKAGE_GROUNDING_LOCATION)])).success).toBe(true);
    for (const bad of [
      undefined, null, "lessons", {}, at("chapters", null, null), at("lessons", 2 as unknown as string, "content"), at("lessons", "lesson-1", "body"),
      { section: "lessons", itemId: "lesson-1" }, { section: "lessons", field: "content" },
    ]) {
      const candidate = bad === undefined ? { message: "x", severity: "warning", category: "ambiguity" } : issueAt("warning", "ambiguity", bad);
      expect(groundingProviderOutputSchema.safeParse(groundingResult([candidate])).success).toBe(false);
    }
  });

  it("9. the strict schema sent to OpenAI requires location with its section and field enums", () => {
    const schema = buildStrictTextFormat(PROVIDER_OUTPUT_FORMATS.grounding).schema as {
      properties: { issues: { items: { properties: Record<string, { properties: Record<string, unknown>; required: string[] }>; required: string[] } } };
    };
    const item = schema.properties.issues.items;
    expect(item.required).toEqual(["message", "severity", "category", "location"]);
    const location = item.properties.location;
    expect(location.required).toEqual(["section", "itemId", "field"]);
    expect(JSON.stringify(location.properties.section)).toContain(JSON.stringify([...GROUNDING_LOCATION_SECTIONS]));
    expect(JSON.stringify(location.properties.field)).toContain(JSON.stringify([...GROUNDING_LOCATION_FIELDS]));
  });

  it("10. previously stored packages without location still parse; a stored location is kept", () => {
    const legacy = groundingResult([{ message: "Stored before 1.7.", severity: "warning", category: "ambiguity" }, { message: "Stored before 1.6.", severity: "warning" }]);
    expect(contentGroundingResultSchema.safeParse(legacy).success).toBe(true);
    const located = groundingResult([issueAt("warning", "ambiguity", at("lessons", "lesson-1", "content"), "Stored in 1.7.")]);
    const parsed = contentGroundingResultSchema.parse(located);
    expect(parsed.issues[0].location).toEqual(at("lessons", "lesson-1", "content"));
    // An invalid stored location is still refused rather than read loosely.
    expect(contentGroundingResultSchema.safeParse(groundingResult([issueAt("warning", "ambiguity", at("chapters", null, null))])).success).toBe(false);
    const shape = aiGeneratedPayloadSchema.shape.grounding;
    expect(shape.safeParse(legacy).success).toBe(true);
  });

  it("the field allowlist is exactly the union of the package's section fields plus \"other\"", () => {
    const union = new Set<string>(["other", ...Object.values(GROUNDING_SECTION_FIELDS).flat()]);
    expect(new Set(GROUNDING_LOCATION_FIELDS)).toEqual(union);
    expect(GROUNDING_LOCATION_FIELDS).toHaveLength(union.size);
    expect(Object.keys(GROUNDING_SECTION_FIELDS)).toEqual([...GROUNDING_LOCATION_SECTIONS]);
  });

  it("the section fields are the real generated package fields", () => {
    const lessonKeys = Object.keys(aiGeneratedPayloadSchema.shape.lessons.element.shape);
    for (const [section, fields] of Object.entries(GROUNDING_SECTION_FIELDS)) {
      const sectionSchema = (aiGeneratedPayloadSchema.shape as Record<string, unknown>)[section] as { element?: { shape?: Record<string, unknown> }; shape?: Record<string, unknown> } | undefined;
      const keys = section === "package" || section === "learningObjectives" ? [] : Object.keys(sectionSchema?.element?.shape ?? sectionSchema?.shape ?? {});
      for (const field of fields) expect(keys).toContain(field);
    }
    expect(lessonKeys).toEqual(expect.arrayContaining(["workplaceExamples", "keyTakeaways", "content"]));
  });
});

describe("PROMPT_VERSION 1.7 grounding prompt", () => {
  const instructions = buildGroundingPrompt(POLICY_TITLE, POLICY_SOURCE_TEXT, "{}", POLICY_DOCUMENT_ID).instructions;

  it("explains location, its sections and fields, and forbids text in it", () => {
    expect(instructions).toContain("PROMPT_VERSION=1.11");
    expect(GROUNDING_DEFINITIONS).toContain(GROUNDING_LOCATION_RULE);
    expect(instructions).toContain(GROUNDING_LOCATION_RULE);
    for (const section of GROUNDING_LOCATION_SECTIONS) expect(instructions).toContain(`"${section}"`);
    expect(instructions).toContain("Never put quotations, explanations or other text in location");
    expect(instructions).toContain('the exact "id" value of the affected item as it appears in GENERATED_CONTENT_JSON');
    expect(instructions).toContain('Use null for "analysis", "summary", "learningObjectives" and "package", which have no item ids.');
    expect(instructions).toContain("Never invent an id that does not appear in GENERATED_CONTENT_JSON.");
    expect(instructions).toContain("as precisely as possible");
    expect(instructions).toContain("{ issues:[{message,severity,category,location:{section,itemId,field}}], sourceReferences[], grounded, confidence }");
  });

  it("keeps the 1.6 standard, verdict, severity and illustrative-content rules unchanged", () => {
    expect(instructions).toContain("Claims must be supported by, or consistent with, the supplied source policy.");
    expect(instructions).toContain("If grounded is false, at least one issue with severity 'error' must identify the specific reason. If there are no error issues, grounded must be true.");
    expect(instructions).toContain("An unsupported safety instruction is never acceptable as illustration.");
    expect(instructions).toContain('Severity "error" (each of these is always an error): any contradiction of the policy; any invented obligation or unsupported safety instruction; any unsupported factual claim that materially changes the policy\'s meaning.');
  });

  it("17. the gate is unchanged: threshold exactly 0.70, and a location never changes a decision", () => {
    expect(GROUNDING_CONFIDENCE_THRESHOLD).toBe(0.7);
    const decide = (issues: unknown[], fields: Record<string, unknown> = {}) => evaluateGroundingDecision(
      { issues, sourceReferences: [reference(EXCERPTS.scope)], grounded: true, confidence: 0.9, ...fields } as never,
      { threshold: GROUNDING_CONFIDENCE_THRESHOLD, trustedDocumentId: POLICY_DOCUMENT_ID },
    );
    const plain = { message: "x", severity: "error", category: "unsupported_claim" };
    const located = { ...plain, location: at("lessons", "lesson-2", "workplaceExamples") };
    expect(decide([located], { grounded: false })).toEqual(decide([plain], { grounded: false }));
    expect(decide([{ ...located, severity: "warning" }])).toEqual(decide([{ ...plain, severity: "warning" }]));
    expect(decide([], { confidence: 0.69 }).reasons).toEqual(["CONFIDENCE_BELOW_THRESHOLD"]);
    expect(decide([], { confidence: 0.7 }).outcome).toBe("eligible");
  });
});

// ---------------------------------------------------------------------------------------------
// Part 2: the builder
// ---------------------------------------------------------------------------------------------

describe("groundingIssueLocations", () => {
  it("1. an unsupported claim in lessons / lesson-2 / workplaceExamples resolves to server index 1", () => {
    const result = build([issueAt("error", "unsupported_claim", at("lessons", "lesson-2", "workplaceExamples"))]);
    expect(result).toEqual({
      version: GROUNDING_ISSUE_LOCATIONS_VERSION,
      issueCount: 1,
      truncated: false,
      entries: [{ severity: "error", category: "unsupported_claim", section: "lessons", index: 1, field: "workplaceExamples", resolution: "matched", itemExcerpt: "verified" }],
      groundingReferences: { count: 1, verbatimCount: 1, trustedIdCount: 1 },
    });
  });

  it("2. a supported claim in different words (a grounded result with no issues) creates no entry", () => {
    const result = build([]);
    expect(result).toMatchObject({ issueCount: 0, truncated: false, entries: [] });
    const decision = evaluateGroundingDecision({ ...validGroundingOutput, issues: [] }, { threshold: GROUNDING_CONFIDENCE_THRESHOLD, trustedDocumentId: POLICY_DOCUMENT_ID });
    expect(decision.outcome).toBe("eligible");
  });

  it("3. an illustrative scenario warning is located and does not by itself block a grounded result", () => {
    const issues = [issueAt("warning", "illustrative_content", at("scenarios", "scenario-1", "consequences"))];
    expect(build(issues).entries).toEqual([
      { severity: "warning", category: "illustrative_content", section: "scenarios", index: 0, field: "consequences", resolution: "matched", itemExcerpt: "verified" },
    ]);
    const decision = evaluateGroundingDecision({ ...validGroundingOutput, grounded: true, confidence: 0.9, issues } as never, { threshold: GROUNDING_CONFIDENCE_THRESHOLD, trustedDocumentId: POLICY_DOCUMENT_ID });
    expect(decision).toMatchObject({ outcome: "eligible", warningIssueCount: 1, errorIssueCount: 0 });
  });

  it("4-5. several issues across quiz, key-rule and analysis sections, errors first in reported order", () => {
    const result = build([
      issueAt("warning", "unverifiable_metadata", at("quizQuestions", "quiz-1", "xpReward")),
      issueAt("error", "unsupported_claim", at("keyRules", "rule-1", "rule")),
      issueAt("warning", "ambiguity", at("analysis", null, "riskAreas")),
      issueAt("error", "contradiction", at("quizQuestions", "quiz-1", "explanation")),
    ]);
    expect(result.entries.map((entry) => [entry.severity, entry.section, entry.index, entry.field, entry.resolution])).toEqual([
      ["error", "keyRules", 0, "rule", "matched"],
      ["error", "quizQuestions", 0, "explanation", "matched"],
      ["warning", "quizQuestions", 0, "xpReward", "matched"],
      ["warning", "analysis", null, "riskAreas", "section_only"],
    ]);
    expect(result).toMatchObject({ issueCount: 4, truncated: false });
  });

  it("6. more than 10 issues are capped, errors kept first, and truncated is set", () => {
    const issues = [
      ...Array.from({ length: 8 }, () => issueAt("warning", "ambiguity", at("summary", null, "shortSummary"))),
      ...Array.from({ length: 5 }, () => issueAt("error", "unsupported_claim", at("lessons", "lesson-1", "content"))),
    ];
    const result = build(issues);
    expect(result.issueCount).toBe(13);
    expect(result.truncated).toBe(true);
    expect(result.entries.length).toBeLessThanOrEqual(MAX_GROUNDING_ISSUE_LOCATION_ENTRIES);
    expect(result.entries.slice(0, 5).every((entry) => entry.severity === "error")).toBe(true);
  });

  it("7. unknown, wrong-section and id-for-a-section-without-ids resolve to unknown_item; null ids to section_only", () => {
    const result = build([
      issueAt("error", "unsupported_claim", at("lessons", "lesson-99", "content")),
      issueAt("error", "unsupported_claim", at("lessons", "quiz-1", "content")),
      issueAt("error", "unsupported_claim", at("analysis", "analysis-1", "riskAreas")),
      issueAt("error", "unsupported_claim", at("flashcards", null, "back")),
      issueAt("error", "unsupported_claim", at("package", null, null)),
    ]);
    expect(result.entries.map((entry) => [entry.resolution, entry.index, entry.itemExcerpt])).toEqual([
      ["unknown_item", null, null], ["unknown_item", null, null], ["unknown_item", null, null], ["section_only", null, null], ["section_only", null, null],
    ]);
  });

  it("8. forged ids, issue text and generated content are never copied; only the server index is kept", () => {
    const result = build([
      issueAt("error", "unsupported_claim", at("lessons", `lesson-1 ${SENTINEL}`, "content")),
      issueAt("error", "unsupported_claim", at("lessons", SENTINEL, "content")),
      issueAt("error", "unsupported_claim", at("lessons", "lesson-1", "content"), `${SENTINEL} message`),
      { ...issueAt("error", "unsupported_claim", at("lessons", "lesson-1", "content")), quote: SENTINEL, location: { ...at("lessons", "lesson-1", "content"), note: SENTINEL } },
    ]);
    expect(result.entries.map((entry) => entry.resolution)).toEqual(["unknown_item", "unknown_item", "matched", "matched"]);
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
    expect(JSON.stringify(result)).not.toContain("lesson-1");
    expect(JSON.stringify(sanitizeGroundingIssueLocations(result))).not.toContain(SENTINEL);
  });

  it("missing or invalid locations resolve to missing; fields are allowlisted per section", () => {
    const result = build([
      { message: "No location.", severity: "warning", category: "ambiguity" },
      issueAt("warning", "ambiguity", at("chapters", null, "content")),
      issueAt("warning", "ambiguity", { section: "lessons", itemId: 7, field: "content" }),
      issueAt("warning", "ambiguity", at("lessons", "lesson-1", "riskAreas")),
      issueAt("warning", "ambiguity", at("lessons", "lesson-1", SENTINEL)),
      issueAt("warning", "ambiguity", at("lessons", "lesson-1", null)),
      issueAt("warning", "SECRET-CATEGORY", at("lessons", "lesson-1", "content")),
    ]);
    expect(result.entries.map((entry) => [entry.resolution, entry.section, entry.field, entry.category])).toEqual([
      ["missing", null, null, "ambiguity"],
      ["missing", null, null, "ambiguity"],
      ["missing", null, null, "ambiguity"],
      ["matched", "lessons", "other", "ambiguity"],
      ["matched", "lessons", "other", "ambiguity"],
      ["matched", "lessons", null, "ambiguity"],
      ["matched", "lessons", "content", null],
    ]);
    expect(JSON.stringify(result)).not.toMatch(/SENTINEL|SECRET-CATEGORY|chapters/);
  });

  it("11. the matched item's own excerpt is re-checked with the existing excerpt rule", () => {
    const status = (section: string, itemId: string) => build([issueAt("error", "unsupported_claim", at(section, itemId, "other"))]).entries[0].itemExcerpt;
    expect(status("lessons", "lesson-1")).toBe("verified");
    expect(status("lessons", "lesson-3")).toBe("excerpt_empty");
    expect(status("quizQuestions", "quiz-2")).toBe("excerpt_too_short");
    expect(status("flashcards", "flashcard-1")).toBe("excerpt_omission_marker");
    expect(status("keyRules", "rule-2")).toBe("excerpt_not_found");
    // No source text: nothing could be checked, so no status (never "verified").
    expect(build([issueAt("error", "unsupported_claim", at("lessons", "lesson-1", "content"))], { sourceText: " " }).entries[0].itemExcerpt).toBeNull();
  });

  it("12. counts the grounding call's references: total, verbatim in the source, and carrying the trusted id", () => {
    const result = build([], {
      sourceReferences: [reference(EXCERPTS.scope), reference(EXCERPTS.alarm, "model-supplied-id"), reference("Not in the policy at all, though long enough to be checked."), { sourceExcerpt: 5 }, null],
    });
    expect(result.groundingReferences).toEqual({ count: 5, verbatimCount: 2, trustedIdCount: 2 });
    expect(build([], { sourceText: "" }).groundingReferences).toEqual({ count: 1, verbatimCount: null, trustedIdCount: 1 });
    expect(build([], { sourceReferences: "x" }).groundingReferences).toEqual({ count: 0, verbatimCount: 0, trustedIdCount: 0 });
  });

  it("never throws on malformed input; issues without a valid severity are skipped", () => {
    for (const issues of [null, undefined, "issues", { length: 2 }, [null, 7, "x", { severity: "critical" }]]) {
      expect(build(issues)).toMatchObject({ issueCount: 0, entries: [], truncated: false });
    }
    expect(build([issueAt("error", "unsupported_claim", at("lessons", "lesson-1", "content"))], { payload: { lessons: "x" as never } }).entries[0].resolution).toBe("unknown_item");
    expect(build([issueAt("error", "unsupported_claim", at("lessons", "lesson-1", "content"))], { payload: {} }).entries[0].resolution).toBe("unknown_item");
  });
});

// ---------------------------------------------------------------------------------------------
// Part 3: the sanitiser
// ---------------------------------------------------------------------------------------------

describe("sanitizeGroundingIssueLocations", () => {
  const valid = build([
    issueAt("error", "unsupported_claim", at("lessons", "lesson-2", "workplaceExamples")),
    issueAt("warning", "ambiguity", at("analysis", null, "riskAreas")),
    issueAt("warning", "ambiguity", at("lessons", "lesson-99", "content")),
    { message: "No location.", severity: "warning", category: "ambiguity" },
  ]);

  it("keeps a valid diagnostic unchanged", () => {
    expect(sanitizeGroundingIssueLocations(valid)).toEqual(valid);
  });

  it("13. drops unknown keys and all free text", () => {
    const smuggled = {
      ...valid, message: SENTINEL,
      entries: valid.entries.map((entry) => ({ ...entry, itemId: SENTINEL, message: SENTINEL })),
      groundingReferences: { ...valid.groundingReferences, excerpt: SENTINEL },
    };
    const sanitized = sanitizeGroundingIssueLocations(smuggled);
    expect(sanitized).toEqual(valid);
    expect(JSON.stringify(sanitized)).not.toContain(SENTINEL);
  });

  it("14. malformed diagnostics store nothing", () => {
    const entry = valid.entries[0];
    const withEntry = (patch: Record<string, unknown>) => ({ ...valid, entries: [{ ...entry, ...patch }, ...valid.entries.slice(1)] });
    for (const bad of [
      null, "x", [], { ...valid, version: 2 }, { ...valid, issueCount: -1 }, { ...valid, issueCount: 1.5 }, { ...valid, issueCount: "4" },
      { ...valid, issueCount: 2 }, { ...valid, truncated: "no" }, { ...valid, entries: "x" }, { ...valid, groundingReferences: null },
      { ...valid, entries: Array.from({ length: MAX_GROUNDING_ISSUE_LOCATION_ENTRIES + 1 }, () => entry), issueCount: 20, truncated: true },
      { ...valid, truncated: false, entries: valid.entries.slice(1) },
      withEntry({ severity: "critical" }), withEntry({ category: SENTINEL }), withEntry({ section: "chapters" }), withEntry({ field: SENTINEL }),
      withEntry({ index: -1 }), withEntry({ index: 0.5 }), withEntry({ index: MAX_GROUNDING_LOCATION_INDEX + 1 }), withEntry({ index: "1" }),
      withEntry({ resolution: "probably" }), withEntry({ itemExcerpt: "fine" }), withEntry({ index: null }),
      withEntry({ resolution: "section_only" }), withEntry({ resolution: "unknown_item", index: null, itemExcerpt: "verified" }),
      withEntry({ resolution: "missing", index: null, itemExcerpt: null }), withEntry({ field: "riskAreas" }),
      withEntry({ section: "analysis", resolution: "matched" }),
      { ...valid, groundingReferences: { count: 1, verbatimCount: 2, trustedIdCount: 1 } },
      { ...valid, groundingReferences: { count: 1, verbatimCount: 1, trustedIdCount: 2 } },
      { ...valid, groundingReferences: { count: -1, verbatimCount: null, trustedIdCount: 0 } },
      { ...valid, groundingReferences: { count: 1, verbatimCount: "1", trustedIdCount: 1 } },
    ]) {
      expect(sanitizeGroundingIssueLocations(bad)).toBeNull();
    }
  });

  it("15. the worst case stays within 1.5 KB; entries are left out (truncated) rather than exceeding it", () => {
    // Longest values: the longest category, the longest item section and field, the longest excerpt status.
    const worst = Array.from({ length: 50 }, () => issueAt("warning", "unverifiable_metadata", at("quizQuestions", "quiz-2", "sourceReference")));
    const result = build(worst, { sourceReferences: Array.from({ length: 2_000 }, () => reference(EXCERPTS.scope)) });
    const serialised = JSON.stringify(result);
    expect(serialised.length).toBeLessThanOrEqual(MAX_GROUNDING_ISSUE_LOCATIONS_JSON_LENGTH);
    expect(result).toMatchObject({ issueCount: 50, truncated: true });
    expect(result.entries.length).toBeGreaterThan(0);
    expect(result.entries.length).toBeLessThanOrEqual(MAX_GROUNDING_ISSUE_LOCATION_ENTRIES);
    expect(result.groundingReferences.count).toBe(1000);
    expect(sanitizeGroundingIssueLocations(result)).toEqual(result);
    // A hand-made value over the bound is refused, never stored.
    const oversized = { ...result, entries: Array.from({ length: MAX_GROUNDING_ISSUE_LOCATION_ENTRIES }, () => result.entries[0]) };
    expect(JSON.stringify(oversized).length).toBeGreaterThan(MAX_GROUNDING_ISSUE_LOCATIONS_JSON_LENGTH);
    expect(sanitizeGroundingIssueLocations(oversized)).toBeNull();
  });

  it("uses only the documented code lists", () => {
    expect(GROUNDING_LOCATION_RESOLUTIONS).toEqual(["matched", "unknown_item", "section_only", "missing"]);
    expect(GROUNDING_ITEM_EXCERPT_STATUSES).toEqual(["verified", "excerpt_empty", "excerpt_omission_marker", "excerpt_too_short", "excerpt_not_found"]);
    expect(GROUNDING_ITEM_SECTIONS).toEqual(["lessons", "quizQuestions", "scenarios", "flashcards", "keyRules"]);
    expect(GROUNDING_ISSUE_CATEGORIES).toHaveLength(5);
  });
});

// ---------------------------------------------------------------------------------------------
// Part 4: the worker
// ---------------------------------------------------------------------------------------------

let db: AiJobDbFake;

function serve(grounding: unknown) {
  mockCreate.mockImplementation(async (args) => {
    const name = args.text.format.name;
    return responsesApiResult(name === "content_grounding_result" ? grounding : VALID_OUTPUT_BY_FORMAT[name]);
  });
}

function seed() {
  db.tables.policies.push({ id: "policy-1", company_id: "company-a", title: POLICY_TITLE });
  db.tables.policy_documents.push({ id: POLICY_DOCUMENT_ID, policy_id: "policy-1", company_id: "company-a", ...readyV2Source(POLICY_SOURCE_TEXT) });
  db.tables.ai_generation_jobs.push({
    ...sourcePinFor(POLICY_SOURCE_TEXT),
    id: "job-1", company_id: "company-a", policy_id: "policy-1", policy_document_id: POLICY_DOCUMENT_ID, campaign_id: null, created_by: "admin-1",
    status: "QUEUED", attempt_count: 0, claimed_at: null, lease_expires_at: null, next_attempt_at: null,
    generation_requested_at: db.iso(db.now() - 60_000), worker_token: null, created_at: db.iso(db.now() - 60_000),
  });
}

async function runUntilSettled() {
  for (let pass = 0; pass < AI_JOB_MAX_ATTEMPTS + 2; pass += 1) {
    await processQueuedAiGenerationJobs({ now: db.now });
    db.advanceClock(60 * 60_000);
  }
}

const jobRow = () => db.tables.ai_generation_jobs.find((row) => row.id === "job-1")!;
const failCalls = () => db.rpcCalls.filter((call) => call.name === "fail_ai_generation_job");
const auditOf = (action: string) => db.tables.audit_logs.find((row) => row.action === action) as { metadata: Record<string, unknown> } | undefined;
const sentryContexts = () => mockReportServerError.mock.calls.map(([, context]) => context);

/** The live 33e4c7dd shape: one unsupported claim (here located in lesson-2's examples) and three warnings. */
const REJECTED = {
  ...validGroundingOutput,
  grounded: false,
  confidence: 0.96,
  issues: [
    issueAt("warning", "unverifiable_metadata", at("lessons", "lesson-1", "estimatedMinutes")),
    issueAt("error", "unsupported_claim", at("lessons", "lesson-2", "workplaceExamples")),
    issueAt("warning", "illustrative_content", at("scenarios", "scenario-1", "consequences")),
    issueAt("warning", "unverifiable_metadata", at("package", `${SENTINEL}-forged-id`, null)),
  ],
};

beforeEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  mockCreate.mockReset();
  db = createAiJobDbFake();
  mockDb.current = db;
  (getAIProvider as jest.Mock).mockImplementation(() => new OpenAIProvider("sk-test-not-a-real-key", "gpt-6-luna"));
});

describe("worker: grounding issue locations", () => {
  it("the package fixture has the items the scenarios name", () => {
    expect(validLessonListOutput.lessons.length).toBeGreaterThanOrEqual(2);
  });

  it("18. a blocked package fails once, is not retried, persists nothing, and records the safe locations", async () => {
    serve(REJECTED);
    seed();
    await runUntilSettled();

    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(failCalls()).toHaveLength(1);
    expect(failCalls()[0].args.p_retryable).toBe(false);
    expect(mockCreate).toHaveBeenCalledTimes(8);
    expect(db.tables.generated_content).toEqual([]);

    const metadata = auditOf("AI Generation Failed")!.metadata;
    expect(metadata).toMatchObject({
      failureStage: "grounding",
      groundingDecision: { outcome: "blocked", reasons: ["NOT_GROUNDED", "ERROR_ISSUES_PRESENT"], confidence: 0.96, errorIssueCount: 1, warningIssueCount: 3 },
      // Unchanged: the category counts.
      groundingIssueCategories: { version: 1, error: { unsupported_claim: 1 }, warning: { illustrative_content: 1, unverifiable_metadata: 2 }, uncategorized: { error: 0, warning: 0 } },
    });
    expect(metadata.groundingIssueLocations).toEqual({
      version: 1,
      issueCount: 4,
      truncated: false,
      entries: [
        { severity: "error", category: "unsupported_claim", section: "lessons", index: 1, field: "workplaceExamples", resolution: "matched", itemExcerpt: "verified" },
        { severity: "warning", category: "unverifiable_metadata", section: "lessons", index: 0, field: "estimatedMinutes", resolution: "matched", itemExcerpt: "verified" },
        { severity: "warning", category: "illustrative_content", section: "scenarios", index: 0, field: "consequences", resolution: "matched", itemExcerpt: "verified" },
        { severity: "warning", category: "unverifiable_metadata", section: "package", index: null, field: null, resolution: "unknown_item", itemExcerpt: null },
      ],
      groundingReferences: { count: 1, verbatimCount: 1, trustedIdCount: 1 },
    });
    expect(sanitizeGroundingIssueLocations(metadata.groundingIssueLocations)).toEqual(metadata.groundingIssueLocations);
    expect(JSON.stringify(metadata.groundingIssueLocations).length).toBeLessThanOrEqual(MAX_GROUNDING_ISSUE_LOCATIONS_JSON_LENGTH);
  });

  it("16. no issue text, model-written id, excerpt or policy text reaches the audit or Sentry", async () => {
    serve(REJECTED);
    seed();
    await runUntilSettled();
    const recorded = JSON.stringify({ audit: db.tables.audit_logs, sentry: sentryContexts(), job: jobRow() });
    expect(recorded).not.toContain(SENTINEL);
    expect(recorded).not.toContain(EXCERPTS.scope);
    expect(recorded).not.toContain(POLICY_SOURCE_TEXT.slice(0, 40));
  });

  it("3. a grounded package with a located illustrative warning completes and records the location", async () => {
    serve({ ...validGroundingOutput, confidence: 0.95, issues: [issueAt("warning", "illustrative_content", at("scenarios", "scenario-1", "consequences"))] });
    seed();
    await runUntilSettled();

    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    expect(db.tables.generated_content).toHaveLength(9);
    expect(auditOf("AI Generation Completed")!.metadata).toMatchObject({
      groundingDecision: { outcome: "eligible", warningIssueCount: 1 },
      groundingIssueLocations: {
        version: 1, issueCount: 1, truncated: false,
        entries: [{ severity: "warning", category: "illustrative_content", section: "scenarios", index: 0, field: "consequences", resolution: "matched", itemExcerpt: "verified" }],
      },
    });
    // The model-supplied location is used for the audit only; the stored grounding issue does not keep it.
    const grounding = db.tables.generated_content.find((row) => row.content_type === "grounding") as { content: { data: { issues: Array<Record<string, unknown>> } } };
    expect(grounding.content.data.issues[0]).not.toHaveProperty("location");
  });

  it("the fixture's neutral location (whole package) is accepted end to end", async () => {
    serve({ ...validGroundingOutput, issues: [groundingIssue("warning", "ambiguity")] });
    seed();
    await runUntilSettled();
    expect(jobRow().status).toBe("READY_FOR_REVIEW");
    expect(auditOf("AI Generation Completed")!.metadata.groundingIssueLocations).toMatchObject({ entries: [{ section: "package", resolution: "section_only" }] });
  });

  it("9. a provider issue without a location is refused at the boundary: the job fails as unusable output, nothing persists", async () => {
    serve({ ...validGroundingOutput, issues: [{ message: SENTINEL, severity: "warning", category: "ambiguity" }] });
    seed();
    await runUntilSettled();
    expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
    expect(db.tables.generated_content).toEqual([]);
    expect(auditOf("AI Generation Failed")!.metadata).toMatchObject({ failureStage: "grounding", failureCode: "schema_validation_failed" });
    expect(auditOf("AI Generation Failed")!.metadata).not.toHaveProperty("groundingIssueLocations");
    expect(JSON.stringify(db.tables.audit_logs)).not.toContain(SENTINEL);
  });

  describe("privacy: the model-supplied location is never persisted with the package", () => {
    /** A grounded result whose issues carry model-written ids, one of them forged with marker text. */
    const FORGED_ID = `${SENTINEL}-forged-item-id`;
    const ELIGIBLE_WITH_LOCATIONS = {
      ...validGroundingOutput,
      confidence: 0.95,
      issues: [
        issueAt("warning", "illustrative_content", at("lessons", "lesson-2", "workplaceExamples"), "Illustrative example to check."),
        issueAt("warning", "unverifiable_metadata", at("quizQuestions", FORGED_ID, "xpReward"), "Points value is not in the policy."),
        issueAt("warning", "ambiguity", at("analysis", null, "riskAreas"), "Hazard list could be clearer."),
      ],
    };
    const storedGroundingIssues = () => (db.tables.generated_content.find((row) => row.content_type === "grounding") as {
      content: { data: { issues: Array<Record<string, unknown>> } };
    }).content.data.issues;

    it("1. builds the audit diagnostic from the original, unstripped location", async () => {
      serve(ELIGIBLE_WITH_LOCATIONS);
      seed();
      await runUntilSettled();

      expect(jobRow().status).toBe("READY_FOR_REVIEW");
      expect(auditOf("AI Generation Completed")!.metadata.groundingIssueLocations).toEqual({
        version: 1, issueCount: 3, truncated: false,
        entries: [
          { severity: "warning", category: "illustrative_content", section: "lessons", index: 1, field: "workplaceExamples", resolution: "matched", itemExcerpt: "verified" },
          { severity: "warning", category: "unverifiable_metadata", section: "quizQuestions", index: null, field: "xpReward", resolution: "unknown_item", itemExcerpt: null },
          { severity: "warning", category: "ambiguity", section: "analysis", index: null, field: "riskAreas", resolution: "section_only", itemExcerpt: null },
        ],
        groundingReferences: { count: 1, verbatimCount: 1, trustedIdCount: 1 },
      });
    });

    it("2. the persisted package contains no model-supplied location or itemId", async () => {
      serve(ELIGIBLE_WITH_LOCATIONS);
      seed();
      await runUntilSettled();

      expect(db.tables.generated_content).toHaveLength(9);
      for (const issue of storedGroundingIssues()) expect(issue).not.toHaveProperty("location");
      const persisted = JSON.stringify(db.tables.generated_content);
      expect(persisted).not.toContain('"location"');
      expect(persisted).not.toContain('"itemId"');
      expect(persisted).not.toContain(FORGED_ID);
      // The completion RPC (what is written) carries no location either.
      expect(JSON.stringify(db.rpcCalls.filter((call) => call.name === "complete_ai_generation_job"))).not.toMatch(/"location"|"itemId"|SENTINEL/);
    });

    it("3. the audit holds only the server-resolved diagnostic: no model id, no location object, no issue text", async () => {
      serve(ELIGIBLE_WITH_LOCATIONS);
      seed();
      await runUntilSettled();

      const audit = JSON.stringify(db.tables.audit_logs);
      expect(audit).not.toContain('"itemId"');
      expect(audit).not.toContain('"location"');
      expect(audit).not.toContain(SENTINEL);
      expect(audit).not.toContain("lesson-2");
      expect(audit).not.toContain("Illustrative example to check.");
      const metadata = auditOf("AI Generation Completed")!.metadata;
      expect(sanitizeGroundingIssueLocations(metadata.groundingIssueLocations)).toEqual(metadata.groundingIssueLocations);
    });

    it("4. every pre-existing grounding issue field is kept unchanged and in order", async () => {
      serve(ELIGIBLE_WITH_LOCATIONS);
      seed();
      await runUntilSettled();

      const stored = storedGroundingIssues();
      expect(stored).toEqual(ELIGIBLE_WITH_LOCATIONS.issues.map(({ message, severity, category }) => ({ message, severity, category })));
      for (const issue of stored) expect(Object.keys(issue)).toEqual(["message", "severity", "category"]);
      // The rest of the stored grounding result is unchanged too.
      const grounding = db.tables.generated_content.find((row) => row.content_type === "grounding") as { content: { data: Record<string, unknown> } };
      expect(grounding.content.data).toMatchObject({ grounded: true, confidence: 0.95, sourceReferences: [expect.objectContaining({ sourceDocumentId: POLICY_DOCUMENT_ID })] });
    });

    it("5. old persisted packages (issues without location, or without category) remain readable", () => {
      const stored = { ...validGroundingOutput, issues: [{ message: "Stored before 1.6.", severity: "warning" }, { message: "Stored in 1.6.", severity: "warning", category: "ambiguity" }] };
      expect(contentGroundingResultSchema.safeParse(stored).success).toBe(true);
      expect(aiGeneratedPayloadSchema.shape.grounding.safeParse(stored).success).toBe(true);
      // And what 1.7 now stores (no location) is the same shape as 1.6 stored.
      expect(contentGroundingResultSchema.safeParse({ ...stored, issues: [{ message: "Stored in 1.7.", severity: "warning", category: "illustrative_content" }] }).success).toBe(true);
    });

    it("the strict provider schema still requires location; the shared read schema keeps it optional", () => {
      const result = (issues: unknown[]) => ({ ...validGroundingOutput, issues });
      const unlocated = { message: "x", severity: "warning", category: "ambiguity" };
      expect(groundingProviderOutputSchema.safeParse(result([unlocated])).success).toBe(false);
      expect(groundingProviderOutputSchema.safeParse(result([{ ...unlocated, location: PACKAGE_GROUNDING_LOCATION }])).success).toBe(true);
      expect(contentGroundingResultSchema.safeParse(result([unlocated])).success).toBe(true);
    });

    it("6. a diagnostic-building failure changes neither the decision nor the stripping", async () => {
      jest.spyOn(groundingDiagnosticsModule, "groundingIssueLocations").mockImplementation(() => { throw new Error("boom"); });
      serve(ELIGIBLE_WITH_LOCATIONS);
      seed();
      await runUntilSettled();

      expect(jobRow().status).toBe("READY_FOR_REVIEW");
      const metadata = auditOf("AI Generation Completed")!.metadata;
      expect(metadata).toMatchObject({ groundingDecision: { outcome: "eligible", reasons: [], warningIssueCount: 3 } });
      expect(metadata).not.toHaveProperty("groundingIssueLocations");
      for (const issue of storedGroundingIssues()) expect(Object.keys(issue)).toEqual(["message", "severity", "category"]);
      expect(JSON.stringify(db.tables.generated_content)).not.toContain(FORGED_ID);
    });
  });

  describe("19. a diagnostic failure never changes the decision or the job outcome", () => {
    it("builder throws on an eligible package: it still completes, without the diagnostic", async () => {
      jest.spyOn(groundingDiagnosticsModule, "groundingIssueLocations").mockImplementation(() => { throw new Error(`boom ${SENTINEL}`); });
      serve({ ...validGroundingOutput, issues: [issueAt("warning", "illustrative_content", at("scenarios", "scenario-1", "consequences"))] });
      seed();
      await runUntilSettled();

      expect(groundingDiagnosticsModule.groundingIssueLocations).toHaveBeenCalled();
      expect(jobRow().status).toBe("READY_FOR_REVIEW");
      expect(db.tables.generated_content).toHaveLength(9);
      const metadata = auditOf("AI Generation Completed")!.metadata;
      expect(metadata).toMatchObject({ groundingDecision: { outcome: "eligible" }, groundingIssueCategories: { warning: { illustrative_content: 1 } } });
      expect(metadata).not.toHaveProperty("groundingIssueLocations");
      expect(JSON.stringify([db.tables.audit_logs, sentryContexts()])).not.toContain(SENTINEL);
    });

    it("builder throws on a blocked package: it is still blocked with the same decision", async () => {
      jest.spyOn(groundingDiagnosticsModule, "groundingIssueLocations").mockImplementation(() => { throw new Error("boom"); });
      serve(REJECTED);
      seed();
      await runUntilSettled();

      expect(jobRow()).toMatchObject({ status: "FAILED", attempt_count: 1 });
      expect(failCalls()[0].args.p_retryable).toBe(false);
      const metadata = auditOf("AI Generation Failed")!.metadata;
      expect(metadata).toMatchObject({ failureStage: "grounding", groundingDecision: { outcome: "blocked", reasons: ["NOT_GROUNDED", "ERROR_ISSUES_PRESENT"] } });
      expect(metadata).not.toHaveProperty("groundingIssueLocations");
    });

    it("a malformed diagnostic is dropped by the storage check, and the job is unaffected", async () => {
      jest.spyOn(groundingDiagnosticsModule, "groundingIssueLocations").mockImplementation(
        () => ({ version: 1, issueCount: 1, truncated: false, entries: [{ severity: "warning", note: SENTINEL }], groundingReferences: { count: 0, verbatimCount: 0, trustedIdCount: 0 } }) as unknown as GroundingIssueLocationDiagnostics,
      );
      serve({ ...validGroundingOutput, issues: [issueAt("warning", "illustrative_content", at("scenarios", "scenario-1", "consequences"))] });
      seed();
      await runUntilSettled();

      expect(jobRow().status).toBe("READY_FOR_REVIEW");
      expect(auditOf("AI Generation Completed")!.metadata).not.toHaveProperty("groundingIssueLocations");
      expect(JSON.stringify(db.tables.audit_logs)).not.toContain(SENTINEL);
    });
  });
});
