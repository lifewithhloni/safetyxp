import { describe, expect, it } from "@jest/globals";

/**
 * PROMPT_VERSION 1.11: exact copying of key rule citations (punctuation, quotation marks and dash
 * characters kept; never across or around a page header or footer). Key-rule prompt only. Offline: prompt
 * text and the real excerpt validator on synthetic text; no provider, network, database or environment.
 * findSourceExcerptFailures stays the only authority; these tests show the validator already enforces what
 * the new instructions describe, and record what remains prompt-only.
 */

import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { findSourceExcerptFailures, MIN_SOURCE_EXCERPT_WORDS } from "@/services/ai/content-validation.service";
import { buildFlashcardPrompt } from "@/services/ai/prompts/flashcard.prompt";
import { buildGroundingPrompt, GROUNDING_CITATION_RULES } from "@/services/ai/prompts/grounding.prompt";
import { buildKeyRulePrompt, KEY_RULE_CITATION_RULES, KEY_RULE_EXACT_COPY_RULES, KEY_RULE_WORDING_RULE } from "@/services/ai/prompts/key-rule.prompt";
import { buildLessonPrompt } from "@/services/ai/prompts/lesson.prompt";
import { buildPolicyAnalysisPrompt } from "@/services/ai/prompts/policy-analysis.prompt";
import { buildQuizPrompt } from "@/services/ai/prompts/quiz.prompt";
import { buildScenarioPrompt } from "@/services/ai/prompts/scenario.prompt";
import { KEY_RULE_FIDELITY_EXAMPLES, KEY_RULE_SELECTION_RULES, SOURCE_FIDELITY_RULES } from "@/services/ai/prompts/source-fidelity.guidance";
import { buildSourceReferenceGuidance } from "@/services/ai/prompts/source-reference.guidance";
import { buildSummaryPrompt } from "@/services/ai/prompts/summary.prompt";

const DOC = "doc-v111-001";
const TITLE = "Synthetic Storage Policy";
const TEXT = "1. Scope\nSynthetic policy text.";

describe("1.11 key-rule exact-copy rules", () => {
  const keyRules = String(buildKeyRulePrompt(TITLE, TEXT, DOC).instructions);

  it("is version 1.11", () => {
    expect(PROMPT_VERSION).toBe("1.11");
    expect(keyRules.startsWith("PROMPT_VERSION=1.11\n")).toBe(true);
  });

  it("keeps punctuation, quotation marks and dash characters exactly", () => {
    expect(keyRules).toContain("- Copy every character of the passage exactly as it appears in the policy text: the same punctuation, quotation marks and dash characters. Do not change curly quotation marks to straight ones or straight to curly, and do not change one dash character into another (for example an en dash or em dash into a hyphen).");
  });

  it("never cites across, or removes, a page header or footer", () => {
    expect(keyRules).toContain("- Never cite across a page header or footer (a line such as a repeated document title, page number or notice that interrupts the policy text). Do not remove a header or footer from the middle of an excerpt: cite a continuous passage before or after it instead, provided that passage has at least 8 words on its own.");
    expect(MIN_SOURCE_EXCERPT_WORDS).toBe(8);
  });

  it("states the block once, directly after the 1.10 citation rules, as the last instructions", () => {
    const block = `${KEY_RULE_CITATION_RULES.join("\n")}\n${KEY_RULE_EXACT_COPY_RULES.join("\n")}`;
    expect(keyRules.split(block)).toHaveLength(2);
    expect(keyRules.trimEnd().endsWith(KEY_RULE_EXACT_COPY_RULES[KEY_RULE_EXACT_COPY_RULES.length - 1])).toBe(true);
  });

  it("keeps every earlier key-rule instruction", () => {
    expect(keyRules).toContain(KEY_RULE_WORDING_RULE);
    for (const block of [SOURCE_FIDELITY_RULES, KEY_RULE_SELECTION_RULES, KEY_RULE_FIDELITY_EXAMPLES, KEY_RULE_CITATION_RULES]) expect(keyRules).toContain(block.join("\n"));
    expect(keyRules).toContain(buildSourceReferenceGuidance(DOC));
  });

  it("asks for the same two things the grounding citation rules have required since 1.9", () => {
    expect(GROUNDING_CITATION_RULES).toContain("Do not change curly quotation marks to straight ones or straight to curly, and do not change one dash character into another.");
    expect(GROUNDING_CITATION_RULES).toContain("Never cite across a page header or footer.");
    expect(KEY_RULE_EXACT_COPY_RULES[0]).toContain("Do not change curly quotation marks to straight ones or straight to curly, and do not change one dash character into another");
    expect(KEY_RULE_EXACT_COPY_RULES[1]).toContain("Never cite across a page header or footer");
  });
});

describe("1.11 changes no other prompt", () => {
  const others = {
    analysis: String(buildPolicyAnalysisPrompt(TITLE, TEXT).instructions),
    summary: String(buildSummaryPrompt(TITLE, TEXT).instructions),
    lessons: String(buildLessonPrompt(TITLE, TEXT, DOC).instructions),
    quiz: String(buildQuizPrompt(TITLE, TEXT, DOC).instructions),
    scenarios: String(buildScenarioPrompt(TITLE, TEXT, DOC).instructions),
    flashcards: String(buildFlashcardPrompt(TITLE, TEXT, DOC).instructions),
    grounding: String(buildGroundingPrompt(TITLE, TEXT, "{}", DOC).instructions),
  };

  it("none of the other seven prompts contains the key-rule exact-copy rules", () => {
    for (const prompt of Object.values(others)) {
      expect(prompt.startsWith("PROMPT_VERSION=1.11\n")).toBe(true);
      for (const line of KEY_RULE_EXACT_COPY_RULES) expect(prompt).not.toContain(line);
    }
  });

  it("the grounding prompt keeps its own 1.9 citation rules", () => {
    expect(others.grounding).toContain(GROUNDING_CITATION_RULES);
  });
});

// Synthetic source: curly quotes, an en dash, an em dash, and a page header that interrupts a sentence.
const HEADER = "SYNTHETIC STORAGE POLICY — NOT FOR OPERATIONAL USE Page 3";
const SOURCE = [
  "4. Storage",
  "Label every cabinet “FLAMMABLE – KEEP CLOSED” before any liquid is stored inside it.",
  "Stock must be kept clear of sprinkler heads — leave at least half a metre below every head.",
  "Hot work in the store is allowed only after the safety officer has signed the permit and the",
  HEADER,
  "fire watch has been briefed by the shift supervisor on duty.",
].join("\n");
const check = (excerpt: string) => findSourceExcerptFailures([{ excerpt }], SOURCE).failures[0]?.reason ?? "accepted";

describe("the validator (unchanged) already enforces what the 1.11 rules describe", () => {
  it("accepts curly quotes, en dashes and em dashes copied exactly", () => {
    expect(check("Label every cabinet “FLAMMABLE – KEEP CLOSED” before any liquid is stored inside it.")).toBe("accepted");
    expect(check("Stock must be kept clear of sprinkler heads — leave at least half a metre below every head.")).toBe("accepted");
  });

  it("rejects straightened quotation marks", () => {
    expect(check("Label every cabinet \"FLAMMABLE – KEEP CLOSED\" before any liquid is stored inside it.")).toBe("excerpt_not_found");
  });

  it("rejects an en dash or em dash changed into a hyphen", () => {
    expect(check("Label every cabinet “FLAMMABLE - KEEP CLOSED” before any liquid is stored inside it.")).toBe("excerpt_not_found");
    expect(check("Stock must be kept clear of sprinkler heads - leave at least half a metre below every head.")).toBe("excerpt_not_found");
  });

  it("rejects a sentence cited across a page header with the header removed", () => {
    expect(check("Hot work in the store is allowed only after the safety officer has signed the permit and the fire watch has been briefed")).toBe("excerpt_not_found");
  });

  it("accepts a continuous passage before or after the header that has at least eight words on its own", () => {
    expect(check("Hot work in the store is allowed only after the safety officer has signed the permit and the")).toBe("accepted");
    expect(check("fire watch has been briefed by the shift supervisor on duty.")).toBe("accepted");
  });

  it("prompt-only: a citation that keeps the header text verbatim is still accepted by the validator", () => {
    // The 1.11 instruction forbids this, but the exact-quote check cannot tell a header from policy text.
    expect(check(`signed the permit and the ${HEADER} fire watch has been briefed`)).toBe("accepted");
  });
});
