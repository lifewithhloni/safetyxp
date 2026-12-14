import { describe, expect, it } from "@jest/globals";

/**
 * PROMPT_VERSION 1.9: grounding citation instructions (option A) and privacy-safe grounding citation
 * failure diagnostics (option E). Offline only: prompt text and pure functions, no provider, network,
 * database or environment access. The exact-quote check (findSourceExcerptFailures) is the authority in
 * every case below; the diagnostics only describe citations it has already rejected.
 */

import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { findSourceExcerptFailures, LEGACY_OMISSION_MARKER } from "@/services/ai/content-validation.service";
import {
  buildGroundingCitationDiagnostics,
  GROUNDING_CITATION_DIAGNOSTICS_VERSION,
  MAX_CITATION_DIAGNOSTIC_ENTRIES,
  MAX_CITATION_DIAGNOSTIC_JSON_LENGTH,
  MAX_CITATION_FAILED_COUNT,
  MAX_CITATION_WORD_COUNT,
  sanitizeGroundingCitationDiagnostics,
  withoutPageMarkerLines,
  type GroundingCitationDiagnostics,
  type GroundingCitationEntry,
} from "@/services/ai/grounding-citation-diagnostics";
import { buildFlashcardPrompt } from "@/services/ai/prompts/flashcard.prompt";
import { buildGroundingPrompt, GROUNDING_CITATION_RULES, GROUNDING_NEUTRAL_EXAMPLE_EXCERPT } from "@/services/ai/prompts/grounding.prompt";
import { buildKeyRulePrompt } from "@/services/ai/prompts/key-rule.prompt";
import { buildLessonPrompt } from "@/services/ai/prompts/lesson.prompt";
import { buildPolicyAnalysisPrompt } from "@/services/ai/prompts/policy-analysis.prompt";
import { buildQuizPrompt } from "@/services/ai/prompts/quiz.prompt";
import { buildScenarioPrompt } from "@/services/ai/prompts/scenario.prompt";
import { buildSourceExcerptRules, buildSourceReferenceGuidance, LIST_PROMPT_EXAMPLE_EXCERPT } from "@/services/ai/prompts/source-reference.guidance";
import { buildSummaryPrompt } from "@/services/ai/prompts/summary.prompt";
import { EXCERPT_FAILURE_REASONS } from "@/services/ai/validation-diagnostics";

const DOC = "doc-v19-001";
const TITLE = "Synthetic Assembly Policy";
const FORMER_EXAMPLE = "All employees must ensure that fire exits and emergency escape routes remain clear at all times.";

// ---------------------------------------------------------------------------------------------
// A. The grounding prompt
// ---------------------------------------------------------------------------------------------

describe("A. grounding citation instructions (PROMPT_VERSION 1.9)", () => {
  const grounding = String(buildGroundingPrompt(TITLE, "1. Scope\nSynthetic policy text.", "{}", DOC).instructions);

  it("is version 1.10 (current) and the grounding prompt starts with it", () => {
    expect(PROMPT_VERSION).toBe("1.11");
    expect(grounding.startsWith("PROMPT_VERSION=1.11\n")).toBe(true);
  });

  it("requires every sourceExcerpt to be copied verbatim from the original supplied policy text", () => {
    expect(grounding).toContain(GROUNDING_CITATION_RULES);
    expect(grounding).toContain("- Copy every sourceExcerpt verbatim from the original supplied policy text in the POLICY_DOCUMENT block, character for character: the same words in the same order.");
  });

  it("forbids paraphrasing, summarising and rewriting", () => {
    expect(grounding).toContain("- Never paraphrase, summarise, shorten, reword or correct the passage.");
  });

  it("forbids ellipses and omission markers", () => {
    expect(grounding).toContain("- Never insert an ellipsis (\"...\" or \"…\") or any other omission marker that is not in the policy text, and never leave words out of the middle of a passage.");
    // The established omission-marker rule is still there too.
    expect(grounding).toContain(`- Never cite an omission marker such as "${LEGACY_OMISSION_MARKER}".`);
  });

  it("forbids joining separate passages", () => {
    expect(grounding).toContain("- Never join separate passages, sentences or list items into one excerpt. Each sourceExcerpt is one continuous passage: if it contains more than one sentence, they must follow each other directly in the policy text.");
  });

  it("forbids citations copied from the generated training content", () => {
    expect(grounding).toContain("- Never copy a citation from the generated training content (the GENERATED_CONTENT_JSON block), including its sourceExcerpt fields: they are the output being checked, not evidence. Cite only the POLICY_DOCUMENT block.");
  });

  it("requires punctuation, quotation marks and dash characters to be preserved exactly", () => {
    expect(grounding).toContain("- Preserve punctuation, quotation marks and dash characters exactly as they appear in the policy text. Do not change curly quotation marks to straight ones or straight to curly, and do not change one dash character into another.");
  });

  it("forbids citing across a page header or footer, with the approved wording", () => {
    expect(grounding).toContain("Never cite across a page header or footer. Cite a continuous passage before or after the header/footer instead, provided it independently satisfies the minimum eight-word requirement.");
  });

  it("requires each citation to identify a passage that actually exists", () => {
    expect(grounding).toContain("- Each citation must identify a passage that actually exists in the POLICY_DOCUMENT block. Never cite a passage from memory, from another policy or from an example in these instructions.");
  });

  it("removes the misleading topical example and shows an unmistakably labelled neutral one", () => {
    expect(grounding).not.toContain(FORMER_EXAMPLE);
    expect(grounding).not.toContain("Keep fire exits clear.");
    expect(grounding).not.toMatch(/Example \((?:valid|invalid)\)/);
    expect(grounding).toContain("- Illustrative example only. This sentence is invented, is not from the supplied policy and must never be cited:");
    expect(grounding).toContain(GROUNDING_NEUTRAL_EXAMPLE_EXCERPT);
    // Neutral: no safety topic.
    expect(GROUNDING_NEUTRAL_EXAMPLE_EXCERPT).not.toMatch(/fire|exit|emergency|evacuat|alarm|hazard|safety/i);
  });

  it("keeps the shared evidence rules (minimum length, no fabrication, omission marker) in the grounding prompt", () => {
    for (const rule of buildSourceExcerptRules({ includeExamples: false })) expect(grounding).toContain(rule);
  });

  it("states the citation rules once, after the definitions and the document id rule", () => {
    expect(grounding.split(GROUNDING_CITATION_RULES)).toHaveLength(2);
    expect(grounding.indexOf(GROUNDING_CITATION_RULES)).toBeGreaterThan(grounding.indexOf(`The trusted document ID is "${DOC}".`));
  });

  it("keeps the policy text and generated content out of the trusted instructions", () => {
    const prompt = buildGroundingPrompt(TITLE, "UNIQUE-POLICY-TEXT-4c1e must stay untrusted input.", "{\"marker\":\"UNIQUE-GENERATED-77aa\"}", DOC);
    expect(String(prompt.instructions)).not.toContain("UNIQUE-POLICY-TEXT-4c1e");
    expect(String(prompt.instructions)).not.toContain("UNIQUE-GENERATED-77aa");
  });
});

describe("A. the other seven prompts are unchanged apart from the version number", () => {
  const TEXT = "1. Scope\nSynthetic policy text.";
  const others = {
    analysis: String(buildPolicyAnalysisPrompt(TITLE, TEXT).instructions),
    summary: String(buildSummaryPrompt(TITLE, TEXT).instructions),
    lessons: String(buildLessonPrompt(TITLE, TEXT, DOC).instructions),
    quiz: String(buildQuizPrompt(TITLE, TEXT, DOC).instructions),
    scenarios: String(buildScenarioPrompt(TITLE, TEXT, DOC).instructions),
    flashcards: String(buildFlashcardPrompt(TITLE, TEXT, DOC).instructions),
    keyRules: String(buildKeyRulePrompt(TITLE, TEXT, DOC).instructions),
  };
  const listPrompts = [others.lessons, others.quiz, others.scenarios, others.flashcards, others.keyRules];

  it("buildSourceExcerptRules() keeps its eight lines word for word by default", () => {
    expect(buildSourceExcerptRules()).toEqual([
      "- The generated text of an item (rule, question, answer, title, description) may be short and concise. Do not drop a legitimate safety instruction because it is short, and do not invent, expand or change its meaning.",
      "- sourceExcerpt must contain at least 8 words. When the instruction itself is shorter, copy the complete original sentence, or the surrounding passage, that contains it.",
      "- Never add unrelated text to reach the minimum length. The excerpt must contain the words that state the item, so that it actually supports the item.",
      "- Never paraphrase, fabricate or complete an excerpt from memory: if it is not in the policy text, it is not evidence.",
      `- Never cite an omission marker such as "${LEGACY_OMISSION_MARKER}".`,
      "- If no verbatim passage of at least 8 words in the policy text supports an item, leave that item out.",
      `- Example (valid): item "Keep fire exits clear." with sourceExcerpt "${FORMER_EXAMPLE}"`,
      "- Example (invalid): the same item with an unrelated passage, e.g. one about employee attendance, or with a sentence that is not in the policy text.",
    ]);
    expect(LIST_PROMPT_EXAMPLE_EXCERPT).toBe(FORMER_EXAMPLE);
    expect(buildSourceExcerptRules({ includeExamples: false })).toEqual(buildSourceExcerptRules().slice(0, 6));
  });

  it("the five list prompts still contain the complete shared source reference guidance", () => {
    for (const prompt of listPrompts) expect(prompt).toContain(buildSourceReferenceGuidance(DOC));
  });

  it("none of the seven receives the grounding-only citation rules or neutral example", () => {
    for (const prompt of Object.values(others)) {
      expect(prompt.startsWith("PROMPT_VERSION=1.11\n")).toBe(true);
      expect(prompt).not.toContain("Citation rules for every sourceExcerpt");
      // PROMPT_VERSION 1.11: the key-rule prompt now has its own (differently worded) page header and
      // punctuation rules (KEY_RULE_EXACT_COPY_RULES), so the check is that no line of the grounding-only
      // block appears verbatim in any of the seven.
      for (const line of GROUNDING_CITATION_RULES.split("\n")) expect(prompt).not.toContain(line);
      expect(prompt).not.toContain(GROUNDING_NEUTRAL_EXAMPLE_EXCERPT);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// E. Grounding citation failure diagnostics
// ---------------------------------------------------------------------------------------------

const header = (page: number) => `SYNTHETIC TEST ONLY — NOT FOR OPERATIONAL USE Page ${page}`;
const SOURCE = [
  header(1),
  "1. Assembly",
  "On hearing the alarm, everyone must walk to “ASSEMBLY POINT A” and wait there for the warden.",
  "Visitors must stay with their host — never leave a visitor alone during an evacuation.",
  "Contractors must sign in at reception before starting any work on the site.",
  "Anyone who notices missing, damaged or inaccessible equipment",
  "",
  header(2),
  "must report it to the facilities coordinator promptly.",
  "2. Drills",
  "Evacuation drills are held twice a year and every employee must take part in them.",
].join("\n");

const GENERATED_ONLY = "Report broken equipment to the facilities team straight away, before your shift ends.";
const GENERATED = {
  analysis: { title: "Synthetic", summary: "Synthetic summary." },
  lessons: [{ id: "lesson-1", title: "Equipment", content: `Remember: ${GENERATED_ONLY} It matters.` }],
  // The grounding section is excluded from the generated-content comparison.
  grounding: { sourceReferences: [{ sourceExcerpt: "Grounding-only sentence that appears nowhere else in this package at all." }] },
};

const CITATIONS = {
  exact: "Contractors must sign in at reception before starting any work on the site.",
  paraphrase: "Contractors are required to sign in at the reception desk before any site work begins.",
  punctuation: "On hearing the alarm everyone must walk to “ASSEMBLY POINT A” and wait there for the warden.",
  straightQuotes: "On hearing the alarm, everyone must walk to \"ASSEMBLY POINT A\" and wait there for the warden.",
  dash: "Visitors must stay with their host - never leave a visitor alone during an evacuation.",
  quotesAndDash: "Visitors must stay with their host – never leave a visitor alone during an evacuation.",
  ellipsis: "On hearing the alarm, everyone must walk to … and wait there for the warden.",
  dotEllipsis: "Contractors must sign in at reception ... any work on the site.",
  joined: "Contractors must sign in at reception before starting any work on the site. Evacuation drills are held twice a year and every employee must take part in them.",
  pageSplit: "Anyone who notices missing, damaged or inaccessible equipment must report it to the facilities coordinator promptly.",
  generatedOnly: GENERATED_ONLY,
  groundingOnly: "Grounding-only sentence that appears nowhere else in this package at all.",
  formerExample: FORMER_EXAMPLE,
  neutralExample: GROUNDING_NEUTRAL_EXAMPLE_EXCERPT,
} as const;
type CitationName = keyof typeof CITATIONS;

/** Runs the real exact-quote check first, then the diagnostics on exactly the citations it rejected. */
function diagnose(names: readonly CitationName[], generatedContent: unknown = GENERATED, source = SOURCE) {
  const excerpts = names.map((name) => CITATIONS[name]);
  const check = findSourceExcerptFailures(excerpts.map((excerpt) => ({ excerpt })), source);
  const diagnostics = buildGroundingCitationDiagnostics({ excerpts, failures: check.failures, sourceText: source, generatedContent });
  return { check, diagnostics };
}
const entryFor = (name: CitationName): GroundingCitationEntry => {
  const { check, diagnostics } = diagnose([name]);
  expect(check.failures).toHaveLength(1);
  expect(diagnostics!.entries).toHaveLength(1);
  return diagnostics!.entries[0];
};
const NO_FLAGS = {
  quoteVariantMatch: false, dashVariantMatch: false, quoteAndDashVariantMatch: false, pageMarkerRemovedMatch: false,
  generatedContentMatch: false, formerPromptExampleMatch: false, neutralPromptExampleMatch: false, containsEllipsis: false,
};

describe("E. the exact-quote check stays the sole authority", () => {
  it("accepts an exact citation, and the diagnostics have nothing to describe", () => {
    const { check, diagnostics } = diagnose(["exact"]);
    expect(check).toEqual({ sourceUnavailable: false, failures: [] });
    expect(diagnostics).toBeNull();
  });

  it.each([
    "paraphrase", "punctuation", "straightQuotes", "dash", "quotesAndDash", "ellipsis", "dotEllipsis",
    "joined", "pageSplit", "generatedOnly", "groundingOnly", "formerExample", "neutralExample",
  ] as const)("still rejects the %s citation as excerpt_not_found, whatever the diagnostics say", (name) => {
    const { check, diagnostics } = diagnose([name]);
    expect(check.failures).toEqual([{ index: 0, reason: "excerpt_not_found" }]);
    expect(diagnostics!.entries[0]).toMatchObject({ index: 0, reason: "excerpt_not_found" });
  });

  it("never changes which citations are rejected: the same check run again after the diagnostics gives the same result", () => {
    const names: CitationName[] = ["exact", "straightQuotes", "exact", "dash", "pageSplit"];
    const excerpts = names.map((name) => CITATIONS[name]);
    const before = findSourceExcerptFailures(excerpts.map((excerpt) => ({ excerpt })), SOURCE);
    const frozen = Object.freeze([...excerpts]);
    buildGroundingCitationDiagnostics({ excerpts: frozen, failures: before.failures, sourceText: SOURCE, generatedContent: GENERATED });
    const after = findSourceExcerptFailures(excerpts.map((excerpt) => ({ excerpt })), SOURCE);
    expect(after).toEqual(before);
    expect(before.failures.map((failure) => failure.index)).toEqual([1, 3, 4]);
  });

  it("describes only the citations the check rejected, by their own index", () => {
    const { diagnostics } = diagnose(["exact", "straightQuotes", "exact", "pageSplit"]);
    expect(diagnostics!.entries.map((entry) => entry.index)).toEqual([1, 3]);
    expect(diagnostics!.failedCount).toBe(2);
  });
});

describe("E. the diagnostics identify each condition", () => {
  it("a paraphrase: no variant explains it, and only part of it is found in the source", () => {
    const entry = entryFor("paraphrase");
    expect(entry).toMatchObject(NO_FLAGS);
    expect(entry.longestMatchPercent).toBeGreaterThan(0);
    expect(entry.longestMatchPercent).toBeLessThan(50);
  });

  it("changed punctuation: no variant explains it, most of it is found", () => {
    const entry = entryFor("punctuation");
    expect(entry).toMatchObject(NO_FLAGS);
    expect(entry.longestMatchPercent).toBeGreaterThanOrEqual(50);
    expect(entry.longestMatchPercent).toBeLessThan(100);
  });

  it("straight quotation marks for curly ones: matches only with quote variants folded", () => {
    expect(entryFor("straightQuotes")).toMatchObject({ ...NO_FLAGS, quoteVariantMatch: true, quoteAndDashVariantMatch: true });
  });

  it("a hyphen for an em dash: matches only with dash variants folded", () => {
    expect(entryFor("dash")).toMatchObject({ ...NO_FLAGS, dashVariantMatch: true, quoteAndDashVariantMatch: true });
  });

  it("an en dash for an em dash: matches only with dash variants folded", () => {
    expect(entryFor("quotesAndDash")).toMatchObject({ ...NO_FLAGS, dashVariantMatch: true, quoteAndDashVariantMatch: true });
  });

  it("an ellipsis (… or ...) is detected", () => {
    expect(entryFor("ellipsis")).toMatchObject({ ...NO_FLAGS, containsEllipsis: true });
    expect(entryFor("dotEllipsis")).toMatchObject({ ...NO_FLAGS, containsEllipsis: true });
  });

  it("joined passages: no variant explains it, and the longest run covers only one of them", () => {
    const entry = entryFor("joined");
    expect(entry).toMatchObject(NO_FLAGS);
    expect(entry.longestMatchPercent).toBeGreaterThanOrEqual(40);
    expect(entry.longestMatchPercent).toBeLessThan(100);
  });

  it("a sentence split by a page header: matches once header/footer lines are removed (from a private copy)", () => {
    const entry = entryFor("pageSplit");
    expect(entry).toMatchObject({ ...NO_FLAGS, pageMarkerRemovedMatch: true });
    expect(entry.longestMatchPercent).toBeLessThan(100);
  });

  it("a citation copied from the generated content: matches the generated content, not the source", () => {
    const entry = entryFor("generatedOnly");
    expect(entry).toMatchObject({ ...NO_FLAGS, generatedContentMatch: true });
  });

  it("the grounding section itself is not counted as generated content", () => {
    expect(entryFor("groundingOnly")).toMatchObject(NO_FLAGS);
  });

  it("the former prompt example and the neutral example are recognised", () => {
    expect(entryFor("formerExample")).toMatchObject({ ...NO_FLAGS, formerPromptExampleMatch: true });
    expect(entryFor("neutralExample")).toMatchObject({ ...NO_FLAGS, neutralPromptExampleMatch: true });
  });

  it("records the other excerpt failure reasons unchanged", () => {
    const excerpts = ["", `${LEGACY_OMISSION_MARKER} more words here to pass the length`, "Contractors must sign in."];
    const check = findSourceExcerptFailures(excerpts.map((excerpt) => ({ excerpt })), SOURCE);
    const diagnostics = buildGroundingCitationDiagnostics({ excerpts, failures: check.failures, sourceText: SOURCE, generatedContent: GENERATED })!;
    expect(diagnostics.entries.map((entry) => entry.reason)).toEqual(["excerpt_empty", "excerpt_omission_marker", "excerpt_too_short"]);
    expect(diagnostics.entries[0]).toMatchObject({ ...NO_FLAGS, longestMatchPercent: 0, wordCount: 0 });
    // "in." keeps its full stop, so 3 of the 4 words ("contractors must sign") form the longest run in the source.
    expect(diagnostics.entries[2]).toMatchObject({ longestMatchPercent: 75, wordCount: 4 });
  });

  it("removes only page header/footer lines from the private copy (running headers and bare page numbers)", () => {
    const text = ["Header Line Page 1", "Body one.", "3", "Page 4 of 9", "Header Line Page 2", "Body two mentions page 5 once."].join("\n");
    expect(withoutPageMarkerLines(text)).toBe(["Body one.", "Body two mentions page 5 once."].join("\n"));
    expect(withoutPageMarkerLines(SOURCE)).not.toContain("NOT FOR OPERATIONAL USE");
  });

  it("matches the actual header/footer shape of the synthetic Fire Safety test source", () => {
    const fire = [
      "SYNTHETIC TEST ONLY — NOT FOR OPERATIONAL USE Page 1",
      "Anyone who notices missing, damaged, discharged or inaccessible equipment",
      "",
      "SYNTHETIC TEST ONLY — NOT FOR OPERATIONAL USE Page 3",
      "must report it to the facilities coordinator promptly.",
    ].join("\n");
    const excerpt = "Anyone who notices missing, damaged, discharged or inaccessible equipment must report it to the facilities coordinator promptly.";
    const check = findSourceExcerptFailures([{ excerpt }], fire);
    expect(check.failures).toEqual([{ index: 0, reason: "excerpt_not_found" }]);
    const diagnostics = buildGroundingCitationDiagnostics({ excerpts: [excerpt], failures: check.failures, sourceText: fire, generatedContent: {} })!;
    expect(diagnostics.entries[0]).toMatchObject({ pageMarkerRemovedMatch: true, quoteVariantMatch: false, dashVariantMatch: false });
  });
});

describe("E. privacy: no source or citation text, and no substring of either", () => {
  const ALL: CitationName[] = ["paraphrase", "punctuation", "straightQuotes", "dash", "ellipsis", "joined", "pageSplit", "generatedOnly", "formerExample", "neutralExample"];

  /** Every string anywhere in the value (keys and values). */
  const strings = (value: unknown): string[] => {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.flatMap(strings);
    if (value && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)]);
    return [];
  };
  const ALLOWED_STRINGS = new Set<string>([
    "version", "failedCount", "entries", "truncated", "index", "reason", "longestMatchPercent", "wordCount",
    "quoteVariantMatch", "dashVariantMatch", "quoteAndDashVariantMatch", "pageMarkerRemovedMatch", "generatedContentMatch",
    "formerPromptExampleMatch", "neutralPromptExampleMatch", "containsEllipsis", ...EXCERPT_FAILURE_REASONS,
  ]);

  it("contains only allowlisted keys and reason codes, booleans and bounded integers", () => {
    const { diagnostics } = diagnose(ALL);
    for (const value of strings(diagnostics)) expect(ALLOWED_STRINGS.has(value)).toBe(true);
    for (const entry of diagnostics!.entries) {
      for (const [key, value] of Object.entries(entry)) {
        if (key === "reason") continue;
        expect(["boolean", "number"]).toContain(typeof value);
        if (typeof value === "number") expect(Number.isInteger(value)).toBe(true);
      }
    }
  });

  it("no word of the source, the citations or the generated content appears in the serialised diagnostic", () => {
    const json = JSON.stringify(diagnose(ALL).diagnostics);
    const words = new Set(
      [SOURCE, GENERATED_ONLY, ...ALL.map((name) => CITATIONS[name])].join(" ").toLowerCase().match(/[a-z]{4,}/g) ?? [],
    );
    // Field names are fixed English words; compare against the values only.
    const values = JSON.stringify(JSON.parse(json, (key, value) => (typeof value === "string" && !EXCERPT_FAILURE_REASONS.includes(value as never) ? "X" : value)));
    const valueText = values.replace(/"[A-Za-z]+":/g, "").toLowerCase();
    for (const word of words) expect(valueText).not.toContain(word);
    for (const name of ALL) {
      const citation = CITATIONS[name];
      for (let i = 0; i + 12 <= citation.length; i += 6) expect(json).not.toContain(citation.slice(i, i + 12));
    }
    for (let i = 0; i + 12 <= SOURCE.length; i += 6) expect(json).not.toContain(SOURCE.slice(i, i + 12));
  });
});

describe("E. bounds", () => {
  it("describes at most 10 citations, keeps the full count and sets truncated", () => {
    const excerpts = Array.from({ length: 25 }, (_, i) => `Paraphrased citation number ${i} that is not in the synthetic policy text at all.`);
    const check = findSourceExcerptFailures(excerpts.map((excerpt) => ({ excerpt })), SOURCE);
    const diagnostics = buildGroundingCitationDiagnostics({ excerpts, failures: check.failures, sourceText: SOURCE, generatedContent: GENERATED })!;
    expect(diagnostics.entries).toHaveLength(MAX_CITATION_DIAGNOSTIC_ENTRIES);
    expect(diagnostics.failedCount).toBe(25);
    expect(diagnostics.truncated).toBe(true);
    expect(JSON.stringify(diagnostics).length).toBeLessThan(MAX_CITATION_DIAGNOSTIC_JSON_LENGTH);
  });

  it("the sanitiser keeps a stored diagnostic under the size bound", () => {
    const excerpts = Array.from({ length: 10 }, (_, i) => `Paraphrased citation number ${i} that is not in the synthetic policy text at all.`);
    const check = findSourceExcerptFailures(excerpts.map((excerpt) => ({ excerpt })), SOURCE);
    const diagnostics = buildGroundingCitationDiagnostics({ excerpts, failures: check.failures, sourceText: SOURCE, generatedContent: {} })!;
    expect(diagnostics.entries).toHaveLength(10);
    expect(diagnostics.truncated).toBe(false);
    const sanitized = sanitizeGroundingCitationDiagnostics(diagnostics)!;
    expect(sanitized).toEqual(diagnostics);
    expect(JSON.stringify(sanitized).length).toBeLessThan(MAX_CITATION_DIAGNOSTIC_JSON_LENGTH);
  });

  it("caps the word count, the failed count and the percentage", () => {
    const long = Array.from({ length: 5_000 }, (_, i) => `word${i}`).join(" ");
    const failures = Array.from({ length: 5_000 }, () => ({ index: 0, reason: "excerpt_not_found" as const }));
    const diagnostics = buildGroundingCitationDiagnostics({ excerpts: [long], failures, sourceText: SOURCE, generatedContent: {} })!;
    expect(diagnostics.failedCount).toBe(MAX_CITATION_FAILED_COUNT);
    expect(diagnostics.entries[0].wordCount).toBe(MAX_CITATION_WORD_COUNT);
    expect(diagnostics.entries[0].longestMatchPercent).toBeGreaterThanOrEqual(0);
    expect(diagnostics.entries[0].longestMatchPercent).toBeLessThanOrEqual(100);
  });

  it("walks generated content within its bounds, including a cyclic object", () => {
    const cyclic: Record<string, unknown> = { lessons: [{ content: GENERATED_ONLY }] };
    cyclic.self = cyclic;
    const check = findSourceExcerptFailures([{ excerpt: GENERATED_ONLY }], SOURCE);
    const diagnostics = buildGroundingCitationDiagnostics({ excerpts: [GENERATED_ONLY], failures: check.failures, sourceText: SOURCE, generatedContent: cyclic })!;
    expect(diagnostics.entries[0].generatedContentMatch).toBe(true);
  });
});

describe("E. malformed input fails safely", () => {
  it.each([
    ["no failures", { excerpts: ["x"], failures: [], sourceText: SOURCE, generatedContent: {} }],
    ["failures not an array", { excerpts: ["x"], failures: "excerpt_not_found", sourceText: SOURCE, generatedContent: {} }],
    ["excerpts not an array", { excerpts: null, failures: [{ index: 0, reason: "excerpt_not_found" }], sourceText: SOURCE, generatedContent: {} }],
    ["empty source", { excerpts: ["x"], failures: [{ index: 0, reason: "excerpt_not_found" }], sourceText: "   ", generatedContent: {} }],
    ["source not a string", { excerpts: ["x"], failures: [{ index: 0, reason: "excerpt_not_found" }], sourceText: 42, generatedContent: {} }],
  ])("returns null for %s", (_name, input) => {
    expect(buildGroundingCitationDiagnostics(input as never)).toBeNull();
  });

  it("skips failures with an invalid index or reason, and describes a missing excerpt with no matches", () => {
    const diagnostics = buildGroundingCitationDiagnostics({
      excerpts: ["only one"],
      failures: [
        { index: -1, reason: "excerpt_not_found" }, { index: 1.5, reason: "excerpt_not_found" },
        { index: 0, reason: "made_up_reason" as never }, null as never, { index: 7, reason: "excerpt_not_found" },
      ],
      sourceText: SOURCE,
      generatedContent: undefined,
    })!;
    expect(diagnostics.entries).toEqual([{ index: 7, reason: "excerpt_not_found", ...NO_FLAGS, longestMatchPercent: 0, wordCount: 0 }]);
    expect(diagnostics.failedCount).toBe(5);
    expect(diagnostics.truncated).toBe(true);
  });
});

describe("E. sanitizeGroundingCitationDiagnostics", () => {
  const valid = () => diagnose(["straightQuotes", "pageSplit"]).diagnostics as GroundingCitationDiagnostics;

  it("returns an identical copy of a valid diagnostic", () => {
    const diagnostics = valid();
    expect(sanitizeGroundingCitationDiagnostics(diagnostics)).toEqual(diagnostics);
    expect(sanitizeGroundingCitationDiagnostics(JSON.parse(JSON.stringify(diagnostics)))).toEqual(diagnostics);
    expect(diagnostics.version).toBe(GROUNDING_CITATION_DIAGNOSTICS_VERSION);
  });

  it("rejects an unexpected top-level field", () => {
    expect(sanitizeGroundingCitationDiagnostics({ ...valid(), citationText: CITATIONS.straightQuotes })).toBeNull();
    expect(sanitizeGroundingCitationDiagnostics({ ...valid(), [Symbol("x")]: 1 })).toBeNull();
  });

  it("rejects an unexpected entry field", () => {
    const diagnostics = valid();
    expect(sanitizeGroundingCitationDiagnostics({ ...diagnostics, entries: [{ ...diagnostics.entries[0], excerpt: CITATIONS.straightQuotes }] })).toBeNull();
    expect(sanitizeGroundingCitationDiagnostics({ ...diagnostics, entries: [{ ...diagnostics.entries[0], matchedText: "x" }] })).toBeNull();
  });

  it.each([
    ["null", null],
    ["an array", []],
    ["a string", "excerpt_not_found"],
    ["a wrong version", { version: 2, failedCount: 0, entries: [], truncated: false }],
    ["a missing truncated flag", { version: 1, failedCount: 0, entries: [] }],
    ["a negative count", { version: 1, failedCount: -1, entries: [], truncated: false }],
    ["entries not an array", { version: 1, failedCount: 1, entries: {}, truncated: false }],
    ["too many entries", { version: 1, failedCount: 11, entries: Array.from({ length: 11 }, () => ({})), truncated: false }],
  ])("rejects %s", (_name, value) => {
    expect(sanitizeGroundingCitationDiagnostics(value)).toBeNull();
  });

  it.each([
    ["a negative index", { index: -1 }],
    ["an unknown reason", { reason: "made_up_reason" }],
    ["a text reason", { reason: CITATIONS.paraphrase }],
    ["a percentage above 100", { longestMatchPercent: 101 }],
    ["a fractional percentage", { longestMatchPercent: 50.5 }],
    ["a NaN percentage", { longestMatchPercent: Number.NaN }],
    ["a string boolean", { quoteVariantMatch: "true" }],
    ["a missing boolean", { containsEllipsis: undefined }],
    ["a fractional word count", { wordCount: 2.5 }],
    ["a null entry", null],
  ])("rejects an entry with %s", (_name, patch) => {
    const diagnostics = valid();
    const entry = patch === null ? null : { ...diagnostics.entries[0], ...patch };
    expect(sanitizeGroundingCitationDiagnostics({ ...diagnostics, entries: [entry] })).toBeNull();
  });

  it("caps an oversized word count and failed count instead of storing them", () => {
    const diagnostics = valid();
    const sanitized = sanitizeGroundingCitationDiagnostics({ ...diagnostics, failedCount: 10_000_000, entries: [{ ...diagnostics.entries[0], wordCount: 10_000_000 }] })!;
    expect(sanitized.failedCount).toBe(MAX_CITATION_FAILED_COUNT);
    expect(sanitized.entries[0].wordCount).toBe(MAX_CITATION_WORD_COUNT);
  });
});
