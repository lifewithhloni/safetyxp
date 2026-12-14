import { describe, expect, it } from "@jest/globals";

/**
 * CP6 post-grounding validation diagnostics: the pure builders, their bounds and allowlists, and the
 * structured excerpt/relevance results that the worker records. Rules and messages are unchanged.
 */

import { aiGeneratedPayloadSchema } from "@/services/ai/ai-schemas";
import {
  findKeyRuleRelevanceFailures,
  findSourceExcerptFailures,
  MIN_SOURCE_EXCERPT_WORDS,
  sourceExcerptMessages,
  validateKeyRuleEvidenceRelevance,
  validateSourceExcerpts,
} from "@/services/ai/content-validation.service";
import {
  countOnlyDiagnostics,
  itemDiagnostics,
  MAX_DIAGNOSTIC_ITEMS,
  MAX_DIAGNOSTIC_JSON_LENGTH,
  MAX_FAILED_COUNT,
  MAX_SCHEMA_PATH_DEPTH,
  sanitizePathSegment,
  sanitizeSchemaPath,
  sanitizeValidationDiagnostics,
  schemaDiagnostics,
  VALIDATION_CHECK_CODES,
} from "@/services/ai/validation-diagnostics";

const MARKERS = ["GENERATED-TEXT-MARKER", "person@example.test", "sk-proj-abcdefghijklmnop", "Fire doors must never be wedged open."];
const expectNoMarkers = (value: unknown) => {
  const json = JSON.stringify(value);
  for (const marker of MARKERS) expect(json).not.toContain(marker);
};

describe("stable codes", () => {
  it("lists the six post-grounding checks in the worker's order", () => {
    expect([...VALIDATION_CHECK_CODES]).toEqual([
      "package_schema_invalid", "content_validation_failed", "package_rules_invalid",
      "source_excerpt_invalid", "key_rule_relevance_failed", "grounding_reference_invalid",
    ]);
  });
});

describe("countOnlyDiagnostics (content validation, package rules)", () => {
  it("records the check and the count, with no items", () => {
    expect(countOnlyDiagnostics("content_validation_failed", 3)).toEqual({ version: 1, check: "content_validation_failed", failedCount: 3, items: [], truncated: false });
    expect(countOnlyDiagnostics("package_rules_invalid", 1)).toEqual({ version: 1, check: "package_rules_invalid", failedCount: 1, items: [], truncated: false });
  });

  it("caps the count at 1,000 and never records an invalid count", () => {
    expect(countOnlyDiagnostics("content_validation_failed", 5_000).failedCount).toBe(MAX_FAILED_COUNT);
    expect(countOnlyDiagnostics("content_validation_failed", -1).failedCount).toBe(0);
    expect(countOnlyDiagnostics("content_validation_failed", 2.5).failedCount).toBe(0);
  });
});

describe("itemDiagnostics (excerpt, relevance, grounding references)", () => {
  it("records several failing items by section, index and reason", () => {
    const diagnostics = itemDiagnostics("source_excerpt_invalid", [
      { section: "quizQuestions", index: 0, reason: "excerpt_not_found" },
      { section: "keyRules", index: 4, reason: "excerpt_too_short" },
    ]);
    expect(diagnostics).toEqual({
      version: 1, check: "source_excerpt_invalid", failedCount: 2, truncated: false,
      items: [{ section: "quizQuestions", index: 0, reason: "excerpt_not_found" }, { section: "keyRules", index: 4, reason: "excerpt_too_short" }],
    });
  });

  it("keeps at most 10 items, sets truncated and keeps the full count", () => {
    const failures = Array.from({ length: 25 }, (_, index) => ({ section: "flashcards" as const, index, reason: "excerpt_not_found" as const }));
    const diagnostics = itemDiagnostics("source_excerpt_invalid", failures);
    expect(diagnostics.items).toHaveLength(MAX_DIAGNOSTIC_ITEMS);
    expect(diagnostics.failedCount).toBe(25);
    expect(diagnostics.truncated).toBe(true);
  });

  it("drops entries with an unknown section, an invalid index or a reason that does not belong to the check", () => {
    const diagnostics = itemDiagnostics("key_rule_relevance_failed", [
      { section: "keyRules", index: 0, reason: "excerpt_does_not_support_rule" },
      { section: "GENERATED-TEXT-MARKER" as never, index: 1, reason: "excerpt_does_not_support_rule" },
      { section: "keyRules", index: -1, reason: "excerpt_does_not_support_rule" },
      { section: "keyRules", index: 1.5, reason: "excerpt_does_not_support_rule" },
      { section: "keyRules", index: 2, reason: "excerpt_not_found" },
    ]);
    expect(diagnostics.items).toEqual([{ section: "keyRules", index: 0, reason: "excerpt_does_not_support_rule" }]);
    expect(diagnostics.failedCount).toBe(5);
    expectNoMarkers(diagnostics);
  });

  it("flags an unavailable source text only for the excerpt checks", () => {
    expect(itemDiagnostics("grounding_reference_invalid", [], { sourceUnavailable: true })).toMatchObject({ sourceUnavailable: true, failedCount: 0 });
    expect(itemDiagnostics("key_rule_relevance_failed", [], { sourceUnavailable: true })).not.toHaveProperty("sourceUnavailable");
  });
});

describe("schemaDiagnostics (package schema)", () => {
  it("records Zod issue codes and paths from a real schema failure, never Zod's message or the input", () => {
    const result = aiGeneratedPayloadSchema.safeParse({ analysis: { title: "GENERATED-TEXT-MARKER" }, summary: "person@example.test" });
    expect(result.success).toBe(false);
    if (result.success) return;
    const diagnostics = schemaDiagnostics(result.error.issues);
    expect(diagnostics.check).toBe("package_schema_invalid");
    expect(diagnostics.failedCount).toBe(Math.min(result.error.issues.length, MAX_FAILED_COUNT));
    for (const item of diagnostics.items) {
      expect(Object.keys(item).sort()).toEqual(["path", "reason"]);
    }
    expect(diagnostics.items[0]).toMatchObject({ path: expect.any(Array), reason: expect.any(String) });
    expectNoMarkers(diagnostics);
    expect(JSON.stringify(diagnostics)).not.toContain(result.error.issues[0].message);
  });

  it("maps unknown issue codes to other", () => {
    expect(schemaDiagnostics([{ code: "GENERATED-TEXT-MARKER", path: ["lessons", 0] }]).items).toEqual([{ path: ["lessons", 0], reason: "other" }]);
  });

  it("sanitises path segments: field names and bounded indices only", () => {
    expect(sanitizePathSegment("sourceExcerpt")).toBe("sourceExcerpt");
    expect(sanitizePathSegment(3)).toBe(3);
    for (const unsafe of ["has spaces", "person@example.test", "x".repeat(41), "1starts-with-digit", "", -1, 2.5, 99_999, Symbol("s"), null]) {
      expect(sanitizePathSegment(unsafe)).toBe("?");
    }
    expect(sanitizeSchemaPath(["a", "b", "c", "d", "e", "f", "g", "h"])).toHaveLength(MAX_SCHEMA_PATH_DEPTH);
    expect(sanitizeSchemaPath("not an array")).toEqual([]);
  });

  it("stays under 2 KB in the worst case, dropping items and setting truncated", () => {
    const segment = "a".repeat(40);
    const issues = Array.from({ length: 50 }, () => ({ code: "invalid_type", path: Array.from({ length: 10 }, () => segment) }));
    const diagnostics = schemaDiagnostics(issues);
    expect(JSON.stringify(diagnostics).length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_JSON_LENGTH);
    expect(diagnostics.truncated).toBe(true);
    expect(diagnostics.failedCount).toBe(50);
    expect(diagnostics.items.length).toBeGreaterThan(0);
  });
});

describe("sanitizeValidationDiagnostics (the gate before storage)", () => {
  it("returns builder output unchanged", () => {
    for (const diagnostics of [
      countOnlyDiagnostics("package_rules_invalid", 2),
      itemDiagnostics("grounding_reference_invalid", [{ section: "grounding", index: 1, reason: "excerpt_not_found" }]),
      schemaDiagnostics([{ code: "too_small", path: ["grounding", "sourceReferences", 1, "sourceExcerpt"] }]),
    ]) {
      expect(sanitizeValidationDiagnostics(diagnostics)).toEqual(diagnostics);
    }
  });

  it("drops any field outside the shape (e.g. a raw message) and rebuilds path segments", () => {
    const tampered = { ...countOnlyDiagnostics("content_validation_failed", 1), message: "Duplicate lesson title detected at lesson 2: GENERATED-TEXT-MARKER" };
    expect(sanitizeValidationDiagnostics(tampered)).toEqual(countOnlyDiagnostics("content_validation_failed", 1));
    const schema = { version: 1, check: "package_schema_invalid", failedCount: 1, truncated: false, items: [{ path: ["lessons", "person@example.test"], reason: "too_small", input: "GENERATED-TEXT-MARKER" }] };
    const cleaned = sanitizeValidationDiagnostics(schema);
    expect(cleaned?.items).toEqual([{ path: ["lessons", "?"], reason: "too_small" }]);
    expectNoMarkers(cleaned);
  });

  it("refuses malformed diagnostics outright", () => {
    const base = itemDiagnostics("source_excerpt_invalid", [{ section: "lessons", index: 0, reason: "excerpt_empty" }]);
    for (const bad of [
      null, [], "text", { ...base, version: 2 }, { ...base, check: "unknown_check" }, { ...base, failedCount: -1 }, { ...base, truncated: "no" },
      { ...base, items: [{ section: "lessons", index: 0, reason: "excerpt_does_not_support_rule" }] },
      { ...base, items: [{ section: "GENERATED-TEXT-MARKER", index: 0, reason: "excerpt_empty" }] },
      { ...countOnlyDiagnostics("package_rules_invalid", 1), items: [{ section: "lessons", index: 0, reason: "excerpt_empty" }] },
      { ...itemDiagnostics("key_rule_relevance_failed", []), sourceUnavailable: true },
    ]) {
      expect(sanitizeValidationDiagnostics(bad)).toBeNull();
    }
  });
});

describe("structured excerpt and relevance results (content-validation.service)", () => {
  const SOURCE = "Emergency exits must be kept clear of stock, pallets and waste at all times. Fire doors must never be wedged open.\n[... content omitted for length ...] trailing words for the omission marker case";
  const items = [
    { label: "Lesson 1", excerpt: "Emergency exits must be kept clear of stock, pallets and waste at all times." },
    { label: "Lesson 2", excerpt: undefined },
    { label: "Quiz question 1", excerpt: "Fire doors must never be wedged open." },
    { label: "Flashcard 1", excerpt: "Emergency exits must be kept clear of everything at all times today." },
    { label: "Key rule 1", excerpt: "[... content omitted for length ...] trailing words for the omission marker" },
  ];

  it("returns one stable reason per failing item, in input order", () => {
    expect(findSourceExcerptFailures(items, SOURCE)).toEqual({
      sourceUnavailable: false,
      failures: [
        { index: 1, reason: "excerpt_empty" },
        { index: 2, reason: "excerpt_too_short" },
        { index: 3, reason: "excerpt_not_found" },
        { index: 4, reason: "excerpt_omission_marker" },
      ],
    });
    expect(findSourceExcerptFailures(items, "   ")).toEqual({ sourceUnavailable: true, failures: [] });
  });

  it("produces exactly the established messages (validateSourceExcerpts is a wrapper)", () => {
    expect(sourceExcerptMessages(items, findSourceExcerptFailures(items, SOURCE))).toEqual(validateSourceExcerpts(items, SOURCE));
    expect(validateSourceExcerpts(items, SOURCE)).toEqual([
      "Lesson 2 has an empty source excerpt.",
      `Quiz question 1 source excerpt is shorter than ${MIN_SOURCE_EXCERPT_WORDS} words.`,
      "Flashcard 1 source excerpt not found in source document.",
      "Key rule 1 source excerpt cites an omission marker, not policy text.",
    ]);
    expect(validateSourceExcerpts(items, "")).toEqual(["Source text is unavailable for excerpt verification."]);
  });

  it("returns the indices of key rules whose excerpt does not support them, matching the message function", () => {
    const rules = [
      { label: "Key rule 1", rule: "Keep exits clear", excerpt: "Emergency exits must be kept clear of stock, pallets and waste at all times." },
      { label: "Key rule 2", rule: "Wear safety boots", excerpt: "Emergency exits must be kept clear of stock, pallets and waste at all times." },
      { label: "Key rule 3", rule: "Report hazards", excerpt: undefined },
    ];
    expect(findKeyRuleRelevanceFailures(rules)).toEqual([1, 2]);
    expect(validateKeyRuleEvidenceRelevance(rules)).toEqual([
      "Key rule 2 source excerpt does not support the rule.",
      "Key rule 3 source excerpt does not support the rule.",
    ]);
  });
});
