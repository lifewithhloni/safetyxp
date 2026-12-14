import { describe, expect, it } from "@jest/globals";

/**
 * PROMPT_VERSION 1.10: key-rule citation instructions (option A) and privacy-safe item citation failure
 * diagnostics (option C). Offline only: prompt text, the real excerpt validator and pure functions; no
 * provider, network, database or environment access. findSourceExcerptFailures is the authority in every
 * case below; the diagnostics only describe citations it has already rejected.
 */

import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { countExcerptWords, findSourceExcerptFailures, LEGACY_OMISSION_MARKER, MIN_SOURCE_EXCERPT_WORDS } from "@/services/ai/content-validation.service";
import {
  buildItemCitationDiagnostics,
  ITEM_CITATION_DIAGNOSTICS_VERSION,
  MAX_ITEM_CITATION_ENTRIES,
  MAX_ITEM_CITATION_FAILED_COUNT,
  MAX_ITEM_CITATION_JSON_LENGTH,
  MAX_ITEM_CITATION_WORD_COUNT,
  sanitizeItemCitationDiagnostics,
  sourceSentenceBlocks,
  type ItemCitationDiagnostics,
} from "@/services/ai/item-citation-diagnostics";
import { buildFlashcardPrompt } from "@/services/ai/prompts/flashcard.prompt";
import { buildGroundingPrompt, GROUNDING_CITATION_RULES } from "@/services/ai/prompts/grounding.prompt";
import { buildKeyRulePrompt, KEY_RULE_CITATION_RULES, KEY_RULE_WORDING_RULE } from "@/services/ai/prompts/key-rule.prompt";
import { buildLessonPrompt } from "@/services/ai/prompts/lesson.prompt";
import { buildPolicyAnalysisPrompt } from "@/services/ai/prompts/policy-analysis.prompt";
import { buildQuizPrompt } from "@/services/ai/prompts/quiz.prompt";
import { buildScenarioPrompt } from "@/services/ai/prompts/scenario.prompt";
import { KEY_RULE_FIDELITY_EXAMPLES, KEY_RULE_SELECTION_RULES, SOURCE_FIDELITY_RULES } from "@/services/ai/prompts/source-fidelity.guidance";
import { buildSourceReferenceGuidance, LIST_PROMPT_EXAMPLE_EXCERPT } from "@/services/ai/prompts/source-reference.guidance";
import { buildSummaryPrompt } from "@/services/ai/prompts/summary.prompt";
import { EXCERPT_FAILURE_REASONS } from "@/services/ai/validation-diagnostics";

const DOC = "doc-v110-001";
const TITLE = "Synthetic Storage Policy";

// ---------------------------------------------------------------------------------------------
// A. The key-rule prompt
// ---------------------------------------------------------------------------------------------

describe("A. key-rule citation instructions (PROMPT_VERSION 1.10)", () => {
  const keyRules = String(buildKeyRulePrompt(TITLE, "1. Scope\nSynthetic policy text.", DOC).instructions);

  it("is version 1.10 and the key-rule prompt starts with it", () => {
    expect(PROMPT_VERSION).toBe("1.11");
    expect(keyRules.startsWith("PROMPT_VERSION=1.11\n")).toBe(true);
  });

  it("states the citation rules once, after the shared source reference guidance", () => {
    const block = KEY_RULE_CITATION_RULES.join("\n");
    expect(keyRules.split(block)).toHaveLength(2);
    expect(keyRules.indexOf(block)).toBeGreaterThan(keyRules.indexOf(buildSourceReferenceGuidance(DOC)));
  });

  it("1 + 8. requires at least eight words, and says punctuation and standalone dashes are not words", () => {
    expect(keyRules).toContain(`- Every sourceExcerpt must contain at least ${MIN_SOURCE_EXCERPT_WORDS} words. Only words count: punctuation marks and standalone dashes are not words, so a passage shorter than ${MIN_SOURCE_EXCERPT_WORDS} words is still too short however it is punctuated.`);
    expect(MIN_SOURCE_EXCERPT_WORDS).toBe(8);
  });

  it("2. prefers a longer continuous body-text passage that keeps conditions and exceptions", () => {
    expect(keyRules).toContain("- Prefer a longer continuous passage from the body text of the policy that states the same rule, so that the excerpt also carries the rule's conditions, qualifications and exceptions.");
  });

  it("3. a too-short summary sentence is cited with the adjacent sentence as one continuous passage", () => {
    expect(keyRules).toContain("- If the sentence that states the rule (for example a sentence in the policy's own key rules summary) is shorter than 8 words, copy it together with the sentence immediately before or after it, provided the two follow each other directly in the policy text as one continuous passage and together contain at least 8 words.");
  });

  it("4 + 5. adjacent sentences are allowed; non-adjacent passages are never joined", () => {
    expect(keyRules).toContain("- Adjacent sentences copied as one continuous passage are allowed: that is not joining separate passages. Never join sentences or passages that are not next to each other in the policy text.");
  });

  it("6 + 9. never paraphrases, rewrites or invents a quotation; keeps the original wording and conditions", () => {
    expect(keyRules).toContain("- Never paraphrase, rewrite, shorten or invent a source quotation. Copy the policy's original wording exactly, keeping its conditions and exceptions.");
  });

  it("7. the excerpt must still contain the evidence for the rule", () => {
    expect(keyRules).toContain("- The excerpt must still contain the words that state the rule: it is the evidence for the rule, not unrelated text added to reach the minimum length.");
  });

  it("keeps every earlier key-rule instruction (wording, fidelity, selection, examples, shared guidance)", () => {
    expect(keyRules).toContain(KEY_RULE_WORDING_RULE);
    for (const block of [SOURCE_FIDELITY_RULES, KEY_RULE_SELECTION_RULES, KEY_RULE_FIDELITY_EXAMPLES]) expect(keyRules).toContain(block.join("\n"));
    expect(keyRules).toContain(buildSourceReferenceGuidance(DOC));
    expect(keyRules).toContain(LIST_PROMPT_EXAMPLE_EXCERPT);
  });

  it("keeps the policy text out of the trusted instructions", () => {
    const prompt = buildKeyRulePrompt(TITLE, "UNIQUE-POLICY-TEXT-9b2f must stay untrusted input.", DOC);
    expect(String(prompt.instructions)).not.toContain("UNIQUE-POLICY-TEXT-9b2f");
  });
});

describe("A. the other seven prompts receive no key-rule citation rules; grounding keeps its 1.9 rules", () => {
  const TEXT = "1. Scope\nSynthetic policy text.";
  const others = {
    analysis: String(buildPolicyAnalysisPrompt(TITLE, TEXT).instructions),
    summary: String(buildSummaryPrompt(TITLE, TEXT).instructions),
    lessons: String(buildLessonPrompt(TITLE, TEXT, DOC).instructions),
    quiz: String(buildQuizPrompt(TITLE, TEXT, DOC).instructions),
    scenarios: String(buildScenarioPrompt(TITLE, TEXT, DOC).instructions),
    flashcards: String(buildFlashcardPrompt(TITLE, TEXT, DOC).instructions),
    grounding: String(buildGroundingPrompt(TITLE, TEXT, "{}", DOC).instructions),
  };

  it("none of them contains the key-rule citation block", () => {
    for (const prompt of Object.values(others)) {
      expect(prompt.startsWith("PROMPT_VERSION=1.11\n")).toBe(true);
      expect(prompt).not.toContain(KEY_RULE_CITATION_RULES[0]);
      for (const line of KEY_RULE_CITATION_RULES.slice(1)) expect(prompt).not.toContain(line);
    }
  });

  it("the grounding prompt still has its 1.9 citation rules and no topical example", () => {
    expect(others.grounding).toContain(GROUNDING_CITATION_RULES);
    expect(others.grounding).not.toContain(LIST_PROMPT_EXAMPLE_EXCERPT);
  });
});

// ---------------------------------------------------------------------------------------------
// The excerpt validator (unchanged): the behaviour the prompt describes
// ---------------------------------------------------------------------------------------------

const SOURCE = [
  "1. Storage",
  "Flammable liquids must be stored in the approved cabinet when they are not in use.",
  "Cabinet doors must be kept closed except while items are being added or removed.",
  "Never smoke near the store — use the shelter.",
  "",
  "2. Key rules summary",
  "Keep cabinet doors closed. Store flammable liquids in the cabinet. Report leaks at once.",
  "",
  "3. Visitors",
  "Sign in at reception.",
].join("\n");

const check = (excerpt: string, source = SOURCE) => findSourceExcerptFailures([{ excerpt }], source).failures[0]?.reason ?? "accepted";

describe("the excerpt validator (unchanged by 1.10)", () => {
  it("accepts exactly eight verbatim words", () => {
    const excerpt = "liquids must be stored in the approved cabinet";
    expect(countExcerptWords(excerpt)).toBe(8);
    expect(check(excerpt)).toBe("accepted");
  });

  it("rejects seven verbatim words as too short", () => {
    const excerpt = "liquids must be stored in the approved";
    expect(countExcerptWords(excerpt)).toBe(7);
    expect(check(excerpt)).toBe("excerpt_too_short");
  });

  it("accepts a longer verbatim citation", () => {
    expect(check("Cabinet doors must be kept closed except while items are being added or removed.")).toBe("accepted");
  });

  it("rejects a paraphrase", () => {
    expect(check("Flammable liquids need to be kept in the approved cabinet whenever they are unused.")).toBe("excerpt_not_found");
  });

  it("rejects a citation with a condition omitted from the middle (not a continuous passage)", () => {
    expect(check("Cabinet doors must be kept closed while items are being added or removed.")).toBe("excerpt_not_found");
  });

  it("rejects non-adjacent summary sentences joined together", () => {
    expect(check("Keep cabinet doors closed. Report leaks at once.")).toBe("excerpt_not_found");
  });

  it("accepts two adjacent summary sentences that together are verbatim and at least eight words", () => {
    const excerpt = "Keep cabinet doors closed. Store flammable liquids in the cabinet.";
    expect(countExcerptWords(excerpt)).toBe(10);
    expect(check(excerpt)).toBe("accepted");
    // Each of them alone is too short.
    expect(check("Keep cabinet doors closed.")).toBe("excerpt_too_short");
    expect(check("Store flammable liquids in the cabinet.")).toBe("excerpt_too_short");
  });

  it("does not count a standalone dash as a word", () => {
    const excerpt = "smoke near the store — use the shelter";
    expect(excerpt.split(/\s+/)).toHaveLength(8);
    expect(countExcerptWords(excerpt)).toBe(7);
    expect(check(excerpt)).toBe("excerpt_too_short");
    expect(countExcerptWords("one - two – three — four")).toBe(4);
  });

  it("counts a hyphenated word as one word, consistently", () => {
    expect(countExcerptWords("check the fire-safety devices")).toBe(4);
    expect(countExcerptWords("check the fire - safety devices")).toBe(5);
  });

  it("treats whitespace and line breaks consistently", () => {
    const spaced = "liquids\tmust  be stored\nin the approved   cabinet";
    expect(countExcerptWords(spaced)).toBe(8);
    expect(check(spaced)).toBe("accepted");
    // A passage that crosses a line break in the source matches with ordinary spaces.
    expect(check("in use. Cabinet doors must be kept closed except while")).toBe("accepted");
  });
});

// ---------------------------------------------------------------------------------------------
// C. Item citation failure diagnostics
// ---------------------------------------------------------------------------------------------

type Item = { section: string; index: number; excerpt: string | undefined };
function diagnose(items: Item[], source = SOURCE) {
  const result = findSourceExcerptFailures(items, source);
  return { result, diagnostics: buildItemCitationDiagnostics({ items, failures: result.failures, sourceText: source }) };
}
const keyRule = (index: number, excerpt: string | undefined): Item => ({ section: "keyRules", index, excerpt });
const LONG_OK = "Flammable liquids must be stored in the approved cabinet when they are not in use.";

describe("C. sentence blocks", () => {
  it("splits headings and blank lines into their own blocks, so a heading never joins the next sentence", () => {
    const blocks = sourceSentenceBlocks(SOURCE);
    expect(blocks.map((block) => block.length)).toEqual([1, 3, 1, 3, 1, 1]);
    expect(blocks.map((block) => block.map((sentence) => countExcerptWords(sentence)))).toEqual([[2], [15, 14, 8], [4], [4, 6, 4], [2], [4]]);
  });
});

describe("C. the diagnostics identify each condition", () => {
  it("a verbatim summary sentence that is too short, with an adjacent sentence that reaches the minimum", () => {
    const { result, diagnostics } = diagnose([keyRule(0, LONG_OK), keyRule(1, LONG_OK), keyRule(2, "Keep cabinet doors closed.")]);
    expect(result.failures).toEqual([{ index: 2, reason: "excerpt_too_short" }]);
    expect(diagnostics).toEqual({
      version: 1, failedCount: 1, truncated: false,
      entries: [{ section: "keyRules", index: 2, reason: "excerpt_too_short", wordCount: 4, verbatimInSource: true, containingSentenceWordCount: 4, adjacentSentenceReachesMinimum: true }],
    });
  });

  it("a part of a sentence: the containing sentence is counted, not the fragment", () => {
    const { diagnostics } = diagnose([keyRule(0, "approved cabinet when they are")]);
    expect(diagnostics!.entries[0]).toMatchObject({ reason: "excerpt_too_short", wordCount: 5, verbatimInSource: true, containingSentenceWordCount: 15, adjacentSentenceReachesMinimum: true });
  });

  it("a short sentence with no adjacent sentence in its block", () => {
    const { diagnostics } = diagnose([keyRule(4, "Sign in at reception.")]);
    expect(diagnostics!.entries[0]).toMatchObject({ index: 4, reason: "excerpt_too_short", wordCount: 4, verbatimInSource: true, containingSentenceWordCount: 4, adjacentSentenceReachesMinimum: false });
  });

  it("a paraphrase: not in the source, no sentence fields", () => {
    const { diagnostics } = diagnose([keyRule(0, "Flammable liquids need to be kept in the approved cabinet whenever they are unused.")]);
    expect(diagnostics!.entries[0]).toEqual({ section: "keyRules", index: 0, reason: "excerpt_not_found", wordCount: 14, verbatimInSource: false, containingSentenceWordCount: null, adjacentSentenceReachesMinimum: null });
  });

  it("non-adjacent sentences joined: not in the source", () => {
    const { diagnostics } = diagnose([keyRule(0, "Keep cabinet doors closed. Report leaks at once.")]);
    expect(diagnostics!.entries[0]).toMatchObject({ reason: "excerpt_not_found", wordCount: 8, verbatimInSource: false, containingSentenceWordCount: null, adjacentSentenceReachesMinimum: null });
  });

  it("a short verbatim passage across two sentences: in the source, but no single containing sentence", () => {
    const { diagnostics } = diagnose([keyRule(0, "closed. Store flammable")]);
    expect(diagnostics!.entries[0]).toMatchObject({ verbatimInSource: true, containingSentenceWordCount: null, adjacentSentenceReachesMinimum: null });
  });

  it("a standalone dash: counted as the validator counts it", () => {
    const { diagnostics } = diagnose([keyRule(0, "smoke near the store — use the shelter")]);
    expect(diagnostics!.entries[0]).toMatchObject({ reason: "excerpt_too_short", wordCount: 7, verbatimInSource: true, containingSentenceWordCount: 8 });
  });

  it("records the section and the item's own index for every list section", () => {
    const items: Item[] = ["lessons", "quizQuestions", "scenarios", "flashcards", "keyRules"].map((section, i) => ({ section, index: i + 3, excerpt: "Report leaks at once." }));
    const { diagnostics } = diagnose(items);
    expect(diagnostics!.entries.map((entry) => [entry.section, entry.index])).toEqual([["lessons", 3], ["quizQuestions", 4], ["scenarios", 5], ["flashcards", 6], ["keyRules", 7]]);
  });

  it("records the empty and omission-marker reasons unchanged", () => {
    const { diagnostics } = diagnose([keyRule(0, ""), keyRule(1, `${LEGACY_OMISSION_MARKER} and more words to pass the minimum length`)]);
    expect(diagnostics!.entries.map((entry) => entry.reason)).toEqual(["excerpt_empty", "excerpt_omission_marker"]);
    expect(diagnostics!.entries[0]).toMatchObject({ wordCount: 0, verbatimInSource: false, containingSentenceWordCount: null, adjacentSentenceReachesMinimum: null });
  });

  it("never changes the validator's result", () => {
    const items = [keyRule(0, LONG_OK), keyRule(1, "Keep cabinet doors closed."), keyRule(2, "Keep cabinet doors closed. Store flammable liquids in the cabinet.")];
    const before = findSourceExcerptFailures(items, SOURCE);
    buildItemCitationDiagnostics({ items: Object.freeze([...items]), failures: before.failures, sourceText: SOURCE });
    expect(findSourceExcerptFailures(items, SOURCE)).toEqual(before);
    expect(before.failures).toEqual([{ index: 1, reason: "excerpt_too_short" }]);
  });
});

describe("C. privacy: no source or citation text, and no substring of either", () => {
  const ITEMS: Item[] = [
    keyRule(0, "Keep cabinet doors closed."), keyRule(1, "Sign in at reception."), keyRule(2, "approved cabinet when they are"),
    keyRule(3, "Flammable liquids need to be kept in the approved cabinet whenever they are unused."),
    keyRule(4, "smoke near the store — use the shelter"),
  ];
  const strings = (value: unknown): string[] => {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.flatMap(strings);
    if (value && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)]);
    return [];
  };
  const ALLOWED = new Set<string>([
    "version", "failedCount", "entries", "truncated", "section", "index", "reason", "wordCount", "verbatimInSource",
    "containingSentenceWordCount", "adjacentSentenceReachesMinimum", "lessons", "quizQuestions", "scenarios", "flashcards", "keyRules",
    ...EXCERPT_FAILURE_REASONS,
  ]);

  it("holds only allowlisted keys, section names and reason codes, booleans, bounded integers and null", () => {
    const { diagnostics } = diagnose(ITEMS);
    expect(diagnostics!.entries).toHaveLength(5);
    for (const value of strings(diagnostics)) expect(ALLOWED.has(value)).toBe(true);
  });

  it("contains no 12-character piece of any citation or of the source", () => {
    const json = JSON.stringify(diagnose(ITEMS).diagnostics);
    for (const text of [SOURCE, ...ITEMS.map((item) => item.excerpt ?? "")]) {
      for (let i = 0; i + 12 <= text.length; i += 4) expect(json).not.toContain(text.slice(i, i + 12));
    }
  });
});

describe("C. bounds", () => {
  it("describes at most 10 citations, keeps the full count and sets truncated", () => {
    const items = Array.from({ length: 25 }, (_, i) => keyRule(i, "Report leaks at once."));
    const { diagnostics } = diagnose(items);
    expect(diagnostics!.entries).toHaveLength(MAX_ITEM_CITATION_ENTRIES);
    expect(diagnostics!.failedCount).toBe(25);
    expect(diagnostics!.truncated).toBe(true);
    expect(JSON.stringify(diagnostics).length).toBeLessThan(MAX_ITEM_CITATION_JSON_LENGTH);
  });

  it("caps the word counts and the failed count", () => {
    const long = Array.from({ length: 5_000 }, (_, i) => `word${i}`).join(" ");
    const failures = Array.from({ length: 5_000 }, () => ({ index: 0, reason: "excerpt_not_found" as const }));
    const diagnostics = buildItemCitationDiagnostics({ items: [keyRule(0, long)], failures, sourceText: `${long}.` })!;
    expect(diagnostics.failedCount).toBe(MAX_ITEM_CITATION_FAILED_COUNT);
    expect(diagnostics.entries[0].wordCount).toBe(MAX_ITEM_CITATION_WORD_COUNT);
    expect(diagnostics.entries[0].containingSentenceWordCount).toBe(MAX_ITEM_CITATION_WORD_COUNT);
  });
});

describe("C. malformed input fails safely", () => {
  it.each([
    ["no failures", { items: [keyRule(0, "x")], failures: [], sourceText: SOURCE }],
    ["failures not an array", { items: [keyRule(0, "x")], failures: "excerpt_too_short", sourceText: SOURCE }],
    ["items not an array", { items: null, failures: [{ index: 0, reason: "excerpt_too_short" }], sourceText: SOURCE }],
    ["empty source", { items: [keyRule(0, "x")], failures: [{ index: 0, reason: "excerpt_too_short" }], sourceText: " " }],
    ["source not a string", { items: [keyRule(0, "x")], failures: [{ index: 0, reason: "excerpt_too_short" }], sourceText: 7 }],
  ])("returns null for %s", (_name, input) => {
    expect(buildItemCitationDiagnostics(input as never)).toBeNull();
  });

  it("skips failures that point nowhere, at an unknown section, with a bad index or an unknown reason", () => {
    const diagnostics = buildItemCitationDiagnostics({
      items: [keyRule(0, "Report leaks at once."), { section: "grounding", index: 0, excerpt: "x" }, { section: "keyRules", index: -1, excerpt: "x" }],
      failures: [
        { index: 0, reason: "excerpt_too_short" }, { index: 1, reason: "excerpt_too_short" }, { index: 2, reason: "excerpt_too_short" },
        { index: 9, reason: "excerpt_too_short" }, { index: 0, reason: "made_up" as never }, null as never,
      ],
      sourceText: SOURCE,
    })!;
    expect(diagnostics.entries).toHaveLength(1);
    expect(diagnostics.failedCount).toBe(6);
    expect(diagnostics.truncated).toBe(true);
  });
});

describe("C. sanitizeItemCitationDiagnostics", () => {
  const valid = () => diagnose([keyRule(0, "Keep cabinet doors closed."), keyRule(1, "Report leaks to the safety team promptly please now.")]).diagnostics as ItemCitationDiagnostics;

  it("returns an identical copy of a valid diagnostic", () => {
    const diagnostics = valid();
    expect(diagnostics.entries).toHaveLength(2);
    expect(sanitizeItemCitationDiagnostics(diagnostics)).toEqual(diagnostics);
    expect(sanitizeItemCitationDiagnostics(JSON.parse(JSON.stringify(diagnostics)))).toEqual(diagnostics);
    expect(diagnostics.version).toBe(ITEM_CITATION_DIAGNOSTICS_VERSION);
  });

  it("rejects unexpected top-level and entry fields", () => {
    const diagnostics = valid();
    expect(sanitizeItemCitationDiagnostics({ ...diagnostics, excerpt: "Keep cabinet doors closed." })).toBeNull();
    expect(sanitizeItemCitationDiagnostics({ ...diagnostics, entries: [{ ...diagnostics.entries[0], excerpt: "Keep cabinet doors closed." }] })).toBeNull();
    expect(sanitizeItemCitationDiagnostics({ ...diagnostics, entries: [{ ...diagnostics.entries[0], sentence: "x" }] })).toBeNull();
  });

  it.each([
    ["null", null], ["an array", []], ["a string", "excerpt_too_short"],
    ["a wrong version", { version: 2, failedCount: 0, entries: [], truncated: false }],
    ["a missing truncated flag", { version: 1, failedCount: 0, entries: [] }],
    ["a negative count", { version: 1, failedCount: -1, entries: [], truncated: false }],
    ["too many entries", { version: 1, failedCount: 11, entries: Array.from({ length: 11 }, () => ({})), truncated: false }],
  ])("rejects %s", (_name, value) => {
    expect(sanitizeItemCitationDiagnostics(value)).toBeNull();
  });

  it.each([
    ["an unknown section", { section: "grounding" }],
    ["a text section", { section: "Keep cabinet doors closed." }],
    ["a negative index", { index: -1 }],
    ["an unknown reason", { reason: "made_up" }],
    ["a fractional word count", { wordCount: 2.5 }],
    ["a string boolean", { verbatimInSource: "true" }],
    ["a string sentence count", { containingSentenceWordCount: "4" }],
    ["only one sentence field", { adjacentSentenceReachesMinimum: null }],
    ["sentence fields without a verbatim citation", { verbatimInSource: false }],
    ["a null entry", null],
  ])("rejects an entry with %s", (_name, patch) => {
    const diagnostics = valid();
    const entry = patch === null ? null : { ...diagnostics.entries[0], ...patch };
    expect(sanitizeItemCitationDiagnostics({ ...diagnostics, entries: [entry] })).toBeNull();
  });

  it("caps oversized counts instead of storing them", () => {
    const diagnostics = valid();
    const sanitized = sanitizeItemCitationDiagnostics({ ...diagnostics, failedCount: 9_999_999, entries: [{ ...diagnostics.entries[0], wordCount: 9_999_999, containingSentenceWordCount: 9_999_999 }] })!;
    expect(sanitized.failedCount).toBe(MAX_ITEM_CITATION_FAILED_COUNT);
    expect(sanitized.entries[0]).toMatchObject({ wordCount: MAX_ITEM_CITATION_WORD_COUNT, containingSentenceWordCount: MAX_ITEM_CITATION_WORD_COUNT });
  });
});
