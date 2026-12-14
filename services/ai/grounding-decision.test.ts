import { describe, expect, it } from "@jest/globals";
import { GROUNDING_CONFIDENCE_THRESHOLD } from "@/services/ai/content-validation.service";
import type { ContentGroundingResult } from "@/services/ai/ai-schemas";
import {
  GROUNDING_DECISION_REASONS,
  evaluateGroundingDecision,
  groundingDecisionSummary,
} from "@/services/ai/grounding-decision";

/** Stage R9.5: the pure, structured grounding decision. */

const DOC = "doc-001";
const options = { threshold: GROUNDING_CONFIDENCE_THRESHOLD, trustedDocumentId: DOC };
const ISSUE_TEXT = "Lesson 3 states a rule the policy does not contain";
const reference = (sourceDocumentId = DOC) => ({
  sourceDocumentId,
  sourceSection: "1. Purpose and Scope",
  sourcePage: null,
  sourceExcerpt: "This policy applies to every employee working on the warehouse floor.",
  sourceReference: "Policy - 1. Purpose and Scope",
});
const result = (patch: Partial<ContentGroundingResult> = {}): ContentGroundingResult => ({
  grounded: true,
  confidence: 0.95,
  issues: [],
  sourceReferences: [reference()],
  ...patch,
});
const warning = (n: number) => ({ message: `${ISSUE_TEXT} (warning ${n})`, severity: "warning" as const });
const error = (n: number) => ({ message: `${ISSUE_TEXT} (error ${n})`, severity: "error" as const });
const evaluate = (r: ContentGroundingResult) => evaluateGroundingDecision(r, options);

describe("evaluateGroundingDecision", () => {
  it("1. grounded, confidence 0.95, no issues: eligible with no reasons", () => {
    expect(evaluate(result())).toEqual({
      outcome: "eligible", reasons: [], confidence: 0.95, threshold: 0.70,
      errorIssueCount: 0, warningIssueCount: 0, referenceCount: 1, documentIdMismatchCount: 0,
    });
  });

  it("uses the shared threshold constant, which is still 0.70", () => {
    expect(GROUNDING_CONFIDENCE_THRESHOLD).toBe(0.70);
    expect(evaluate(result()).threshold).toBe(GROUNDING_CONFIDENCE_THRESHOLD);
  });

  it("2. confidence exactly 0.70 passes (confidence >= threshold)", () => {
    const d = evaluate(result({ confidence: 0.70 }));
    expect(d.outcome).toBe("eligible");
    expect(d.reasons).toEqual([]);
  });

  it("3. confidence 0.69 is blocked with CONFIDENCE_BELOW_THRESHOLD", () => {
    const d = evaluate(result({ confidence: 0.69 }));
    expect(d.outcome).toBe("blocked");
    expect(d.reasons).toEqual(["CONFIDENCE_BELOW_THRESHOLD"]);
    expect(d.confidence).toBe(0.69);
  });

  it("4. not grounded at confidence 0.95 is blocked with NOT_GROUNDED", () => {
    const d = evaluate(result({ grounded: false }));
    expect(d.outcome).toBe("blocked");
    expect(d.reasons).toEqual(["NOT_GROUNDED"]);
  });

  it("5. one error-severity issue blocks with ERROR_ISSUES_PRESENT", () => {
    const d = evaluate(result({ issues: [error(1)] }));
    expect(d.outcome).toBe("blocked");
    expect(d.reasons).toEqual(["ERROR_ISSUES_PRESENT"]);
    expect(d.errorIssueCount).toBe(1);
    expect(d.warningIssueCount).toBe(0);
  });

  it("6. several error-severity issues block, and every one is counted", () => {
    const d = evaluate(result({ issues: [error(1), error(2), error(3)] }));
    expect(d.outcome).toBe("blocked");
    expect(d.reasons).toEqual(["ERROR_ISSUES_PRESENT"]);
    expect(d.errorIssueCount).toBe(3);
  });

  it("7. warning-only issues stay eligible, and are counted", () => {
    const d = evaluate(result({ issues: [warning(1), warning(2)] }));
    expect(d.outcome).toBe("eligible");
    expect(d.reasons).toEqual([]);
    expect(d.warningIssueCount).toBe(2);
    expect(d.errorIssueCount).toBe(0);
  });

  it("8. mixed warnings and errors block; both kinds are counted (an error is never read as a warning)", () => {
    const d = evaluate(result({ issues: [warning(1), error(1), warning(2)] }));
    expect(d.outcome).toBe("blocked");
    expect(d.reasons).toEqual(["ERROR_ISSUES_PRESENT"]);
    expect(d.errorIssueCount).toBe(1);
    expect(d.warningIssueCount).toBe(2);
  });

  it("9. no references blocks with NO_REFERENCES", () => {
    const d = evaluate(result({ sourceReferences: [] }));
    expect(d.outcome).toBe("blocked");
    expect(d.reasons).toEqual(["NO_REFERENCES"]);
    expect(d.referenceCount).toBe(0);
  });

  it("10/11. several blocking conditions at once: every applicable reason, in the fixed order", () => {
    const d = evaluate(result({ grounded: false, confidence: 0.2, issues: [error(1), warning(1)], sourceReferences: [] }));
    expect(d.outcome).toBe("blocked");
    expect(d.reasons).toEqual(["NOT_GROUNDED", "CONFIDENCE_BELOW_THRESHOLD", "ERROR_ISSUES_PRESENT", "NO_REFERENCES"]);
    expect(d.reasons).toEqual(GROUNDING_DECISION_REASONS.filter((r) => d.reasons.includes(r)));
  });

  it("12. never mutates its input, and its result is frozen", () => {
    const input = result({ issues: [error(1), warning(1)], sourceReferences: [reference(), reference("model-id")] });
    const before = structuredClone(input);
    const d = evaluate(input);
    expect(input).toEqual(before);
    expect(Object.isFrozen(d)).toBe(true);
    expect(Object.isFrozen(d.reasons)).toBe(true);
  });

  describe("13. fails closed on malformed decision fields (never read as a warning or as valid)", () => {
    const malformed = (patch: Record<string, unknown>) => ({ ...result(), ...patch }) as unknown as ContentGroundingResult;
    it.each([
      ["an unknown severity", { issues: [{ message: "x", severity: "critical" }] }],
      ["a missing severity", { issues: [{ message: "x" }] }],
      ["a non-string severity", { issues: [{ message: "x", severity: 2 }] }],
      ["a null issue", { issues: [null] }],
      ["issues that are not an array", { issues: "none" }],
      ["grounded as a string", { grounded: "true" }],
      ["a missing confidence", { confidence: undefined }],
      ["confidence above 1", { confidence: 1.2 }],
      ["a NaN confidence", { confidence: Number.NaN }],
      ["references that are not an array", { sourceReferences: null }],
    ])("blocks %s with INVALID_GROUNDING_RESULT", (_label, patch) => {
      const d = evaluate(malformed(patch));
      expect(d.outcome).toBe("blocked");
      expect(d.reasons).toContain("INVALID_GROUNDING_RESULT");
    });

    it("does not count an unknown severity as a warning", () => {
      const d = evaluate(malformed({ issues: [{ message: "x", severity: "critical" }, { message: "y", severity: "warning" }] }));
      expect(d.warningIssueCount).toBe(1);
      expect(d.errorIssueCount).toBe(0);
      expect(d.outcome).toBe("blocked");
    });

    it("reports a null confidence when it is malformed", () => {
      expect(evaluate(malformed({ confidence: "high" })).confidence).toBeNull();
    });

    it("blocks a null or undefined result outright", () => {
      expect(evaluate(null as unknown as ContentGroundingResult).outcome).toBe("blocked");
      expect(evaluate(undefined as unknown as ContentGroundingResult).reasons).toContain("INVALID_GROUNDING_RESULT");
    });
  });

  it("refuses an invalid threshold (a programming error, not a pass)", () => {
    for (const threshold of [Number.NaN, -0.1, 1.1, Number.POSITIVE_INFINITY]) {
      expect(() => evaluateGroundingDecision(result(), { threshold, trustedDocumentId: DOC })).toThrow(RangeError);
    }
  });

  describe("wrong document id: a diagnostic count, never a blocking rule in R9.5", () => {
    it("counts references whose model-supplied id differs from the trusted id, and stays eligible", () => {
      const d = evaluate(result({ sourceReferences: [reference(), reference("other-doc"), reference("doc-002")] }));
      expect(d.documentIdMismatchCount).toBe(2);
      expect(d.outcome).toBe("eligible");
      expect(d.reasons).toEqual([]);
    });
  });

  it("the summary holds codes and counts only, never issue text", () => {
    const summary = groundingDecisionSummary(evaluate(result({ issues: [error(1), warning(1)] })));
    expect(summary).toEqual({
      outcome: "blocked", reasons: ["ERROR_ISSUES_PRESENT"], confidence: 0.95, threshold: 0.70,
      errorIssueCount: 1, warningIssueCount: 1, referenceCount: 1, documentIdMismatchCount: 0,
    });
    expect(JSON.stringify(summary)).not.toContain(ISSUE_TEXT);
  });
});
