import { describe, expect, it } from "@jest/globals";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
/**
 * PROMPT_VERSION 1.8: source fidelity in the generation prompts and the overstatement / illustrative
 * scope definitions in the grounding prompt. Offline only: prompt text and pure functions, no provider,
 * worker, database or network. These tests prove what the prompts SAY; they cannot prove how a live
 * model will behave. All policy wording here is synthetic.
 */
import { contentGroundingResultSchema, groundingProviderOutputSchema, GROUNDING_ISSUE_CATEGORIES, PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { GENERATED_ITEM_COUNT_RANGES, GROUNDING_CONFIDENCE_THRESHOLD } from "@/services/ai/content-validation.service";
import { evaluateGroundingDecision } from "@/services/ai/grounding-decision";
import { buildFlashcardPrompt } from "@/services/ai/prompts/flashcard.prompt";
import {
  buildGroundingPrompt,
  GROUNDING_DEFINITIONS,
  GROUNDING_ILLUSTRATIVE_SCOPE_RULE,
  GROUNDING_OVERSTATEMENT_RULE,
} from "@/services/ai/prompts/grounding.prompt";
import { buildKeyRulePrompt, KEY_RULE_WORDING_RULE } from "@/services/ai/prompts/key-rule.prompt";
import { buildLessonPrompt } from "@/services/ai/prompts/lesson.prompt";
import { ANALYSIS_FIELD_RULES, buildPolicyAnalysisPrompt } from "@/services/ai/prompts/policy-analysis.prompt";
import { buildQuizPrompt } from "@/services/ai/prompts/quiz.prompt";
import { buildScenarioPrompt } from "@/services/ai/prompts/scenario.prompt";
import {
  CONFLICTING_SOURCE_RULE,
  FLASHCARD_FIDELITY_RULES,
  KEY_RULE_FIDELITY_EXAMPLES,
  KEY_RULE_SELECTION_RULES,
  LESSON_FIDELITY_RULES,
  QUIZ_FIDELITY_RULES,
  SOURCE_FIDELITY_RULES,
  SUMMARY_FIDELITY_RULES,
  WARNING_FIDELITY_RULES,
} from "@/services/ai/prompts/source-fidelity.guidance";
import { buildSummaryPrompt } from "@/services/ai/prompts/summary.prompt";

/** I4: grounding-decision.ts, hashed after CRLF -> LF normalisation so a Windows checkout does not fail. */
const DECISION_ENGINE_PATH = join(process.cwd(), "services/ai/grounding-decision.ts");
const DECISION_ENGINE_LF_SHA256 = "c4cdb647008e27fbf1794444f89b96b5cdb0a430f23122b12165f94f6451801d";
const normalisedSha256 = (text: string) => createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf8").digest("hex");

const TITLE = "Synthetic Workshop Policy";
const TEXT = "Synthetic workshop policy text. Staff should tidy their bench at the end of the shift.";
const DOC = "doc-synthetic-001";

const keyRule = String(buildKeyRulePrompt(TITLE, TEXT, DOC).instructions);
const analysis = String(buildPolicyAnalysisPrompt(TITLE, TEXT).instructions);
const summary = String(buildSummaryPrompt(TITLE, TEXT).instructions);
const grounding = String(buildGroundingPrompt(TITLE, TEXT, "{}", DOC).instructions);
const others: Array<[string, string]> = [
  ["lessons", String(buildLessonPrompt(TITLE, TEXT, DOC).instructions)],
  ["quiz", String(buildQuizPrompt(TITLE, TEXT, DOC).instructions)],
  ["scenarios", String(buildScenarioPrompt(TITLE, TEXT, DOC).instructions)],
  ["flashcards", String(buildFlashcardPrompt(TITLE, TEXT, DOC).instructions)],
];

describe("9. PROMPT_VERSION 1.10 is pinned consistently", () => {
  it("is 1.10 and every one of the eight prompts starts with it", () => {
    expect(PROMPT_VERSION).toBe("1.11");
    for (const instructions of [keyRule, analysis, summary, grounding, ...others.map(([, text]) => text)]) {
      expect(instructions.startsWith("PROMPT_VERSION=1.11\n")).toBe(true);
      expect(instructions).not.toContain("PROMPT_VERSION=1.7");
    }
  });
});

describe("1-3. key-rule prompt (E1, O4)", () => {
  it("1. preserves conditions, qualifications and exceptions", () => {
    expect(keyRule).toContain(SOURCE_FIDELITY_RULES.join("\n"));
    expect(keyRule).toContain("Preserve every condition and qualification the policy states");
    expect(keyRule).toContain("Preserve every exception the policy states");
  });

  it("2. makes the must / should / may distinction explicit and forbids hardening it", () => {
    expect(keyRule).toContain("Preserve the policy's distinction between must, should and may.");
    expect(keyRule).toContain("\"should\" is a recommendation; \"may\" is a permission. Never turn a recommendation or a permission into a mandatory requirement.");
  });

  it("3. forbids unsupported absolutes, deadlines, frequencies, responsibilities, consequences and procedures", () => {
    expect(keyRule).toContain("Never add an absolute such as \"always\", \"never\", \"immediately\", \"at all times\" or \"every\" unless the policy itself states it.");
    expect(keyRule).toContain("Never invent a deadline, time limit, frequency, number, responsibility, role, consequence or procedure that the policy does not state.");
  });

  it("allows imperative wording only for mandatory instructions (the old 'imperative where possible' is gone)", () => {
    expect(keyRule).not.toContain("imperative where possible");
    expect(keyRule).toContain(KEY_RULE_WORDING_RULE);
    expect(KEY_RULE_WORDING_RULE).toContain("Use imperative wording only when the policy states a mandatory instruction");
  });

  it("prefers the policy's own rule list, never merges conflicting passages, and prefers fewer faithful rules (O4)", () => {
    expect(keyRule).toContain(KEY_RULE_SELECTION_RULES.join("\n"));
    expect(keyRule).toContain("If the policy contains its own list or summary of key rules, base your rules on that list first");
    expect(keyRule).toContain("do not combine them into a new rule and do not choose between them: leave that rule out.");
    expect(keyRule).toContain("Prefer fewer accurate, well-supported rules over additional, weaker ones.");
  });

  it("O4 changes no count: the key-rule range is still 8-15 and the prompt still states it", () => {
    expect(GENERATED_ITEM_COUNT_RANGES.keyRules).toEqual({ min: 8, max: 15 });
    expect(keyRule).toContain("Return between 8 and 15 key rules (inclusive).");
  });

  it("includes generic valid/invalid examples for a condition, an exception and should versus must", () => {
    expect(keyRule).toContain(KEY_RULE_FIDELITY_EXAMPLES.join("\n"));
    const examples = KEY_RULE_FIDELITY_EXAMPLES.join("\n");
    for (const label of ["- Condition.", "- Exception.", "- Should versus must."]) expect(examples).toContain(label);
    expect(examples.match(/Valid rule:/g)).toHaveLength(3);
    expect(examples.match(/Invalid rule:/g)).toHaveLength(3);
    expect(examples).toContain("(drops the condition)");
    expect(examples).toContain("(drops the exception)");
    expect(examples).toContain("(turns should into must");
  });

  it("uses only invented example wording, not the synthetic fire-safety test policy's phrases", () => {
    const guidance = [
      SOURCE_FIDELITY_RULES, KEY_RULE_SELECTION_RULES, KEY_RULE_FIDELITY_EXAMPLES, WARNING_FIDELITY_RULES, SUMMARY_FIDELITY_RULES,
      LESSON_FIDELITY_RULES, QUIZ_FIDELITY_RULES, FLASHCARD_FIDELITY_RULES, [CONFLICTING_SOURCE_RULE],
    ].flat().join("\n");
    for (const phrase of ["if it is safe to do so", "except in an emergency", "assembly point", "fire door", "lifts", "re-enter", "extinguisher"]) {
      expect(guidance.toLowerCase()).not.toContain(phrase);
    }
  });

  it("keeps every existing key-rule and source-reference instruction", () => {
    expect(keyRule).toContain("Only include rules the policy actually states. If the policy text does not support a rule, leave it out.");
    expect(keyRule).toContain("rule and sourceReference.sourceExcerpt are different fields");
    expect(keyRule).toContain(`sourceDocumentId must be "${DOC}"`);
    expect(keyRule).toContain("sourceExcerpt must contain at least 8 words.");
  });
});

describe("4 and 6. policy analysis prompt (E2)", () => {
  it("4. warnings are limited to what the policy states and may not add consequences or disciplinary outcomes", () => {
    expect(analysis).toContain(ANALYSIS_FIELD_RULES.join("\n"));
    expect(analysis).toContain("importantWarnings lists only the warnings and prohibitions the policy explicitly states, with their conditions and exceptions");
    expect(analysis).toContain(WARNING_FIDELITY_RULES.join("\n"));
    expect(analysis).toContain("Never add a consequence, injury, penalty, outcome or disciplinary action that the policy does not explicitly state, and never infer disciplinary consequences.");
    expect(analysis).not.toContain("- importantWarnings lists the policy's warnings and prohibitions.");
  });

  it("analysis keyRules follow the source fidelity rules", () => {
    expect(analysis).toContain("- keyRules lists only rules the policy actually states, following the source fidelity rules below.");
    expect(analysis).toContain(SOURCE_FIDELITY_RULES.join("\n"));
  });

  it("6. conflicting or unclear passages are neither merged nor resolved by invention, and their tension goes to ambiguities (O-b)", () => {
    expect(analysis).toContain(CONFLICTING_SOURCE_RULE);
    expect(CONFLICTING_SOURCE_RULE).toContain("do not merge them and do not resolve the conflict by inventing a rule or a warning");
    expect(CONFLICTING_SOURCE_RULE).toContain("Restate each passage only as written, where it can be represented faithfully on its own; otherwise leave the disputed combined rule or warning out.");
    expect(CONFLICTING_SOURCE_RULE).toContain("In both cases record the tension in ambiguities.");
    // A clear, separately stated prohibition is never suppressed because another passage is unclear.
    expect(CONFLICTING_SOURCE_RULE).toContain("Never leave out a separately stated, clearly supported prohibition only because another passage is unclear.");
    expect(CONFLICTING_SOURCE_RULE).not.toContain("leave it out of keyRules and importantWarnings");
    expect(analysis).toContain("If information is ambiguous, add it to ambiguities.");
    expect(analysis).toContain("{ title, summary, topics[], learningObjectives[], keyRules[], riskAreas[], importantWarnings[], sections[], ambiguities[] }");
  });

  it("keeps its existing instructions", () => {
    expect(analysis).toContain("You are a safety compliance content assistant.");
    expect(analysis).toContain("Do not invent company-specific rules or procedures.");
    expect(analysis).toContain("riskAreas lists the workplace hazards the policy identifies. Do not repeat the warnings there.");
  });
});

describe("5. summary prompt (E3)", () => {
  it("prohibits unsupported obligations, examples, consequences, statistics and procedures and keeps qualifications", () => {
    expect(summary).toContain(SUMMARY_FIDELITY_RULES.join("\n"));
    expect(summary).toContain("Summarise only information the policy supports. Do not introduce new obligations, examples, consequences, statistics or procedures.");
    // I3: every limiting qualification, not only "important" ones; otherwise the requirement is left out.
    expect(summary).toContain("Whenever the summary restates a requirement, keep every condition, qualification and exception that limits when, where or to whom it applies. Otherwise leave that requirement out of the summary.");
    expect(summary).not.toContain("important qualifications");
  });

  it("applies the same strict warning rules as the analysis to its own importantWarnings", () => {
    expect(summary).toContain(WARNING_FIDELITY_RULES.join("\n"));
    expect(summary).toContain(SOURCE_FIDELITY_RULES.join("\n"));
    expect(summary).toContain("{ shortSummary, keyTakeaways[], importantWarnings[] }");
    expect(summary).toContain("Generate employee-friendly safety policy summary content grounded only in the provided text.");
  });
});

describe("7-8. grounding definitions (E4)", () => {
  it("7. classify every overstatement pattern as an unsupported_claim error", () => {
    expect(GROUNDING_DEFINITIONS).toContain(GROUNDING_OVERSTATEMENT_RULE);
    expect(grounding).toContain(GROUNDING_OVERSTATEMENT_RULE);
    expect(GROUNDING_OVERSTATEMENT_RULE).toContain("Overstatement (always severity \"error\", category \"unsupported_claim\")");
    expect(GROUNDING_OVERSTATEMENT_RULE).toContain("even when its source excerpt is quoted accurately");
    for (const pattern of [
      "dropping a condition or qualification the policy states;",
      "dropping an exception the policy states;",
      "turning \"should\" into \"must\"",
      "turning \"may\" into \"must\"",
      "adding a deadline, time limit or frequency the policy does not state;",
      "adding a consequence, injury, penalty or outcome the policy does not state;",
      "adding a role, responsibility or procedure the policy does not state;",
      "presenting an illustrative example as an actual policy requirement.",
    ]) expect(GROUNDING_OVERSTATEMENT_RULE).toContain(pattern);
  });

  it("place the overstatement rule directly after the error severity definition", () => {
    const lines = GROUNDING_DEFINITIONS.split("\n");
    const error = lines.findIndex((line) => line.startsWith("- Severity \"error\""));
    expect(lines[error + 1]).toBe(GROUNDING_OVERSTATEMENT_RULE.split("\n")[0]);
  });

  it("8. restrict illustrative_content to genuinely illustrative material", () => {
    expect(GROUNDING_DEFINITIONS).toContain(GROUNDING_ILLUSTRATIVE_SCOPE_RULE);
    expect(GROUNDING_ILLUSTRATIVE_SCOPE_RULE).toContain("applies only to illustrative workplace examples, hypothetical scenarios, and scenario options and their consequences");
    expect(GROUNDING_ILLUSTRATIVE_SCOPE_RULE).toContain("(a summary, analysis, warning, key rule, learning objective, lesson content, quiz answer or flashcard) is never illustrative content merely because it uses general wording");
    expect(GROUNDING_ILLUSTRATIVE_SCOPE_RULE).toContain("report an \"unsupported_claim\" error");
  });

  it("keep the existing standard, category list, severities, verdict rule and illustrative allowance word for word", () => {
    expect(grounding).toContain("Claims must be supported by, or consistent with, the supplied source policy.");
    expect(grounding).toContain('Severity "error" (each of these is always an error): any contradiction of the policy; any invented obligation or unsupported safety instruction; any unsupported factual claim that materially changes the policy\'s meaning.');
    expect(grounding).toContain('Severity "warning": limitations, ambiguity, illustrative content or wording that a human reviewer should check but that does not break the standard. Warnings alone must not justify a false verdict.');
    expect(grounding).toContain("If grounded is false, at least one issue with severity 'error' must identify the specific reason. If there are no error issues, grounded must be true.");
    expect(grounding).toContain("An unsupported safety instruction is never acceptable as illustration.");
    expect(GROUNDING_ISSUE_CATEGORIES).toEqual(["contradiction", "unsupported_claim", "ambiguity", "illustrative_content", "unverifiable_metadata"]);
    expect(grounding).toContain("{ issues:[{message,severity,category,location:{section,itemId,field}}], sourceReferences[], grounded, confidence }");
  });

  it("add no new output field: the provider output schema still has exactly the 1.7 issue keys", () => {
    const issue = { message: "m", severity: "error", category: "unsupported_claim", location: { section: "keyRules", itemId: "rule-1", field: "rule" } };
    const output = { issues: [issue], sourceReferences: [], grounded: false, confidence: 0.9 };
    expect(groundingProviderOutputSchema.safeParse(output).success).toBe(true);
    expect(groundingProviderOutputSchema.safeParse({ ...output, issues: [{ ...issue, reasonCode: "condition_dropped" }] }).success).toBe(true);
    const parsed = groundingProviderOutputSchema.parse({ ...output, issues: [{ ...issue, reasonCode: "condition_dropped" }] });
    expect(Object.keys(parsed.issues[0]).sort()).toEqual(["category", "location", "message", "severity"]);
  });
});

describe("11. the grounding gate is unchanged", () => {
  const reference = { sourceDocumentId: DOC, sourceSection: "Housekeeping", sourcePage: null, sourceExcerpt: "Staff should tidy their bench at the end of the shift.", sourceReference: `${TITLE} - Housekeeping` };
  const decide = (result: unknown) => evaluateGroundingDecision(contentGroundingResultSchema.parse(result), { threshold: GROUNDING_CONFIDENCE_THRESHOLD, trustedDocumentId: DOC });

  it("grounding-decision.ts is unchanged since before 1.8 (content hash with line endings normalised to LF)", () => {
    expect(existsSync(DECISION_ENGINE_PATH)).toBe(true);
    expect(normalisedSha256(readFileSync(DECISION_ENGINE_PATH, "utf8"))).toBe(DECISION_ENGINE_LF_SHA256);
  });

  it("I4: the hash check is Windows-safe: a CRLF checkout of the same content hashes the same, a real edit does not", () => {
    const lf = readFileSync(DECISION_ENGINE_PATH, "utf8").replace(/\r\n/g, "\n");
    const crlf = lf.replace(/\n/g, "\r\n");
    expect(crlf).not.toBe(lf);
    expect(normalisedSha256(crlf)).toBe(DECISION_ENGINE_LF_SHA256);
    expect(normalisedSha256(lf)).toBe(DECISION_ENGINE_LF_SHA256);
    expect(normalisedSha256(lf.replace("0.70", "0.65") + "\n// edited")).not.toBe(DECISION_ENGINE_LF_SHA256);
  });

  it("still uses the 0.70 threshold", () => {
    expect(GROUNDING_CONFIDENCE_THRESHOLD).toBe(0.7);
  });

  it("an unsupported_claim error (an overstatement) still blocks, even with grounded true and high confidence", () => {
    const decision = decide({ issues: [{ message: "Turns should into must.", severity: "error", category: "unsupported_claim" }], sourceReferences: [reference], grounded: true, confidence: 0.95 });
    expect(decision.outcome).toBe("blocked");
    expect(decision.reasons).toContain("ERROR_ISSUES_PRESENT");
  });

  it("a grounded result below 0.70 is still blocked, and at 0.70 with no errors it is eligible", () => {
    expect(decide({ issues: [], sourceReferences: [reference], grounded: true, confidence: 0.69 }).outcome).toBe("blocked");
    expect(decide({ issues: [], sourceReferences: [reference], grounded: true, confidence: 0.7 }).outcome).toBe("eligible");
  });

  it("an illustrative_content warning alone is still eligible", () => {
    expect(decide({ issues: [{ message: "Example.", severity: "warning", category: "illustrative_content" }], sourceReferences: [reference], grounded: true, confidence: 0.9 }).outcome).toBe("eligible");
  });
});

describe("12. historical packages remain readable", () => {
  it("grounding results stored by 1.5/1.6 (no category, no location) and by 1.7 (location stripped) still parse", () => {
    const base = { sourceReferences: [], grounded: true, confidence: 0.9 };
    expect(contentGroundingResultSchema.safeParse({ ...base, issues: [{ message: "Stored by 1.5.", severity: "warning" }] }).success).toBe(true);
    expect(contentGroundingResultSchema.safeParse({ ...base, issues: [{ message: "Stored by 1.7.", severity: "warning", category: "illustrative_content" }] }).success).toBe(true);
  });

  it("no package reader compares a stored prompt_version with the current PROMPT_VERSION", () => {
    for (const file of ["services/ai/ai-package-read.service.ts", "services/ai/package-review-eligibility.ts", "services/ai/ai-package-review.service.ts"]) {
      const path = join(process.cwd(), file);
      // O-e 6: a missing or renamed reader fails the test instead of being skipped silently.
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).not.toMatch(/\bPROMPT_VERSION\b/);
    }
  });
});

/** Parses one example line into its policy sentence and valid rule (the invented example wording). */
function parseExample(line: string) {
  const match = /^- ([^.]+(?: versus [^.]+)?)\. Policy: "([^"]+)" Valid rule: "([^"]+)" Invalid rule: (.+)$/.exec(line);
  expect(match).not.toBeNull();
  return { label: match![1], policy: match![2], valid: match![3], invalid: match![4] };
}

/** The modality a sentence expresses: must not / must / should / may (first match, strongest first). */
function modality(sentence: string): "must not" | "must" | "should" | "may" | "imperative-prohibition" | "none" {
  const text = sentence.toLowerCase();
  if (/\bmust not\b/.test(text)) return "must not";
  if (/\bmust\b/.test(text)) return "must";
  if (/\bshould\b/.test(text)) return "should";
  if (/\bmay\b/.test(text)) return "may";
  if (/^(do not|never)\b/.test(text)) return "imperative-prohibition";
  return "none";
}

describe("O-e 1-2. the valid examples are consistent with the rules they teach", () => {
  const examples = KEY_RULE_FIDELITY_EXAMPLES.slice(1).map(parseExample);

  it("there is exactly one condition, one exception and one should-versus-must example", () => {
    expect(examples.map((example) => example.label)).toEqual(["Condition", "Exception", "Should versus must"]);
  });

  it("1. every valid rule keeps its policy's must / should / may modality (a must-not may be written Do not / Never)", () => {
    for (const { policy, valid } of examples) {
      const source = modality(policy);
      const rule = modality(valid);
      if (source === "must not") expect(["must not", "imperative-prohibition"]).toContain(rule);
      else expect(rule).toBe(source);
    }
  });

  it("I1: the permission example stays a permission", () => {
    const condition = examples[0];
    expect(modality(condition.policy)).toBe("may");
    expect(condition.valid).toBe("You may enter a racking aisle only when the lift truck is parked and its key has been removed.");
    // Its invalid examples are kept.
    expect(condition.invalid).toContain("\"Never enter a racking aisle.\" (drops the condition)");
    expect(condition.invalid).toContain("\"Enter a racking aisle once the lift truck is parked.\" (drops part of the condition)");
  });

  it("2. the condition and exception examples keep their qualifiers in the valid rule and lose them in the invalid one", () => {
    const [condition, exception] = examples;
    for (const qualifier of ["only when", "the lift truck is parked", "its key has been removed"]) {
      expect(condition.policy).toContain(qualifier);
      expect(condition.valid).toContain(qualifier);
    }
    const quotedRules = (invalid: string) => [...invalid.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    for (const rule of quotedRules(condition.invalid)) expect(rule).not.toContain("its key has been removed");
    expect(exception.policy).toContain("except");
    expect(exception.valid).toContain("except site-issued hearing protection with a built-in radio");
    expect(quotedRules(exception.invalid)).toEqual(["Never wear headphones on the production floor."]);
    for (const rule of quotedRules(exception.invalid)) expect(rule).not.toContain("except");
  });

  it("the should example keeps should, its scope and its timing, and the invalid one hardens it", () => {
    const shouldExample = examples[2];
    expect(shouldExample.valid).toContain("should report minor spills");
    expect(shouldExample.valid).toContain("before the end of the shift");
    const [hardened] = [...shouldExample.invalid.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(hardened).toBe("You must report every spill to your team leader immediately.");
    expect(modality(hardened)).toBe("must");
  });
});

describe("I2, O-d. rule selection and prohibition wording", () => {
  it("I2: body-text conditions are kept when the policy's summary list states the same rule", () => {
    expect(keyRule).toContain("When the list and the body text state the same rule, keep every condition, qualification and exception given in the body text; never assume the list contains every limiting condition.");
    // The count range and its rule are unchanged.
    expect(GENERATED_ITEM_COUNT_RANGES.keyRules).toEqual({ min: 8, max: 15 });
  });

  it("O-d: a must-not prohibition may be written Do not / Never, keeping its scope, conditions and exceptions, and no other absolute is allowed", () => {
    expect(SOURCE_FIDELITY_RULES).toContain("- A prohibition the policy states with \"must not\" may be written as \"Do not …\" or \"Never …\", provided its scope, conditions and exceptions are kept. This is only a wording choice for a stated prohibition, not permission to add an absolute anywhere else.");
    expect(SOURCE_FIDELITY_RULES).toContain("- Never add an absolute such as \"always\", \"never\", \"immediately\", \"at all times\" or \"every\" unless the policy itself states it.");
  });
});

describe("O-a, O-e 3-5. which prompts carry the source fidelity guidance", () => {
  const lessons = others.find(([name]) => name === "lessons")![1];
  const quiz = others.find(([name]) => name === "quiz")![1];
  const scenarios = others.find(([name]) => name === "scenarios")![1];
  const flashcards = others.find(([name]) => name === "flashcards")![1];

  it("3. the key-rule, analysis, summary, lesson, quiz and flashcard prompts all include the shared fidelity block", () => {
    for (const instructions of [keyRule, analysis, summary, lessons, quiz, flashcards]) {
      expect(instructions).toContain(SOURCE_FIDELITY_RULES.join("\n"));
    }
    expect(lessons).toContain(LESSON_FIDELITY_RULES.join("\n"));
    expect(quiz).toContain(QUIZ_FIDELITY_RULES.join("\n"));
    expect(flashcards).toContain(FLASHCARD_FIDELITY_RULES.join("\n"));
  });

  it("quiz and flashcard rules keep conditions, exceptions and modality, add nothing, and require supported answers", () => {
    expect(quiz).toContain("keep the conditions, exceptions and must/should/may wording of the requirement being tested, and add no consequence, obligation or procedure the policy does not state.");
    expect(quiz).toContain("- correctAnswer must be supported by the policy text.");
    expect(flashcards).toContain("A concise back must still keep the conditions, exceptions and must/should/may wording of the requirement it states, and add no consequence, obligation or procedure the policy does not state.");
    expect(flashcards).toContain("- back must be supported by the policy text.");
  });

  it("4. lesson workplace examples remain explicitly required and permitted, clearly presented as examples, never as requirements", () => {
    expect(lessons).toContain("workplaceExamples are still required and allowed: they are illustrative examples of everyday work, not policy text.");
    expect(lessons).toContain("never present an example as an actual policy requirement.");
    expect(lessons).toContain("Policy requirements and factual claims in title, description, content, learningObjectives and keyTakeaways must stay within the policy text");
    // The existing lesson instructions, including the example field itself, are unchanged.
    expect(lessons).toContain("- workplaceExamples has 1 to 3 short, realistic examples that show the lesson in everyday work.");
    expect(lessons).toContain("{ id, title, description, content, estimatedMinutes, learningObjectives[], order, sourceReferences[], status, workplaceExamples[], keyTakeaways[] }");
  });

  it("5. the scenario prompt has not received any of the general fidelity guidance", () => {
    for (const block of [SOURCE_FIDELITY_RULES, KEY_RULE_SELECTION_RULES, KEY_RULE_FIDELITY_EXAMPLES, WARNING_FIDELITY_RULES, SUMMARY_FIDELITY_RULES, LESSON_FIDELITY_RULES, QUIZ_FIDELITY_RULES, FLASHCARD_FIDELITY_RULES]) {
      expect(scenarios).not.toContain(block[0]);
    }
    expect(scenarios).not.toContain(CONFLICTING_SOURCE_RULE);
    // Its own illustrative-consequence guidance is still there.
    expect(scenarios).toContain("consequence says, in one sentence, what could happen if the employee chose it. Keep it plausible and general: never invent penalties, statistics, injuries to named people or company procedures.");
  });

  it("6. every expected prompt module exists (a missing file fails instead of being skipped)", () => {
    for (const file of [
      "flashcard.prompt.ts", "grounding.prompt.ts", "key-rule.prompt.ts", "lesson.prompt.ts", "policy-analysis.prompt.ts",
      "quiz.prompt.ts", "scenario.prompt.ts", "summary.prompt.ts", "source-fidelity.guidance.ts", "source-reference.guidance.ts",
    ]) {
      expect(existsSync(join(process.cwd(), "services/ai/prompts", file))).toBe(true);
    }
  });
});
