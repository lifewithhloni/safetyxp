import { describe, expect, it } from "@jest/globals";
import { PACKAGE_LIST_VIEWS } from "@/services/ai/ai-package-list.service";
import {
  FAILURE_CODES,
  FAILURE_REASONS,
  FAILURE_STAGES,
  SOURCE_CHECK_CODES,
} from "@/services/ai/ai-failed-jobs.service";
import { GROUNDING_DECISION_REASONS } from "@/services/ai/grounding-decision";
import { PACKAGE_CONTENT_TYPES } from "@/services/ai/package-review-eligibility";
import {
  CONTENT_REVIEW_VIEWS,
  FAILURE_CODE_LABELS,
  FAILURE_REASON_LABELS,
  FAILURE_STAGE_LABELS,
  GROUNDING_REASON_LABELS,
  LABELLED_JOB_STATUSES,
  PACKAGE_CONTENT_TYPE_COUNT,
  SOURCE_CHECK_LABELS,
  completenessLabel,
  contentReviewListHref,
  contentReviewPackageHref,
  failedJobExplanation,
  formatReviewDate,
  formatReviewDateTime,
  jobStatusDisplay,
} from "./content-review-labels";

const keys = (record: Readonly<Record<string, string>>) => Object.keys(record).sort();

describe("content review labels match the backend's own values", () => {
  it("has exactly the three package views plus failed", () => {
    expect([...CONTENT_REVIEW_VIEWS]).toEqual([...Object.keys(PACKAGE_LIST_VIEWS), "failed"]);
  });

  it("labels every status the list views can return, plus FAILED", () => {
    const listed = Object.values(PACKAGE_LIST_VIEWS).flat();
    expect([...LABELLED_JOB_STATUSES].sort()).toEqual([...listed, "FAILED"].sort());
    for (const status of LABELLED_JOB_STATUSES) expect(jobStatusDisplay(status).label).not.toBe("Status unknown");
  });

  it("labels every allowlisted failure diagnostic code, and nothing else", () => {
    expect(keys(FAILURE_STAGE_LABELS)).toEqual([...FAILURE_STAGES].sort());
    expect(keys(FAILURE_CODE_LABELS)).toEqual([...FAILURE_CODES].sort());
    expect(keys(FAILURE_REASON_LABELS)).toEqual([...FAILURE_REASONS].sort());
    expect(keys(SOURCE_CHECK_LABELS)).toEqual([...SOURCE_CHECK_CODES].sort());
    expect(keys(GROUNDING_REASON_LABELS)).toEqual([...GROUNDING_DECISION_REASONS].sort());
  });

  it("uses the canonical package size", () => {
    expect(PACKAGE_CONTENT_TYPE_COUNT).toBe(PACKAGE_CONTENT_TYPES.length);
  });
});

describe("display helpers", () => {
  it("shows an unknown status neutrally, never raw", () => {
    expect(jobStatusDisplay("<script>")).toEqual({ label: "Status unknown", className: "bg-slate-100 text-slate-700" });
    expect(jobStatusDisplay("toString").label).toBe("Status unknown");
  });

  it("formats completeness as n/9 and clamps out-of-range values", () => {
    expect(completenessLabel(7)).toBe("7/9 content types");
    expect(completenessLabel(9)).toBe("9/9 content types");
    expect(completenessLabel(12)).toBe("9/9 content types");
    expect(completenessLabel(-1)).toBe("0/9 content types");
    expect(completenessLabel(Number.NaN)).toBe("0/9 content types");
  });

  it("formats dates in UTC and tolerates an unparseable value", () => {
    expect(formatReviewDate("2026-11-21T06:00:04.123456+00:00")).toBe("21 Nov 2026");
    expect(formatReviewDateTime("2026-11-21T21:12:36.120164+00:00")).toBe("21 Nov 2026, 21:12 UTC");
    expect(formatReviewDate("not a date")).toBe("Date unavailable");
  });

  it("builds list links that keep the view and URL-encode the cursor", () => {
    expect(contentReviewListHref("review")).toBe("/admin/content-studio");
    expect(contentReviewListHref("decided")).toBe("/admin/content-studio?view=decided");
    expect(contentReviewListHref("failed", "abc_-123")).toBe("/admin/content-studio?view=failed&cursor=abc_-123");
    expect(contentReviewListHref("review", "a&b=c#d")).toBe("/admin/content-studio?cursor=a%26b%3Dc%23d");
    expect(contentReviewListHref("in_progress", null)).toBe("/admin/content-studio?view=in_progress");
  });

  it("builds the package detail link from the job id", () => {
    expect(contentReviewPackageHref("8d401d69-68cc-4f76-8840-5fbc84ba8494")).toBe("/admin/content-studio/8d401d69-68cc-4f76-8840-5fbc84ba8494");
    expect(contentReviewPackageHref("a/b?c")).toBe("/admin/content-studio/a%2Fb%3Fc");
  });
});

describe("failedJobExplanation", () => {
  const base = { recorded: true, failureStage: null, failureCode: null, reason: null, sourceCheck: null, groundingDecision: null };

  it("says when nothing was recorded", () => {
    expect(failedJobExplanation({ ...base, recorded: false })).toEqual(["No failure details were recorded for this job."]);
  });

  it("explains each allowlisted code in a fixed order", () => {
    expect(failedJobExplanation({
      ...base,
      reason: "source_not_ready",
      sourceCheck: "source_text_too_short",
      failureCode: "invalid_json",
      failureStage: "generation",
      groundingDecision: { outcome: "blocked", reasons: ["NOT_GROUNDED", "NO_REFERENCES"] },
    })).toEqual([
      "The policy document was not ready for generation.",
      "The document's extracted text is too short to generate training content.",
      "The AI response was not in the expected format.",
      "The grounding check blocked the package: content not supported by the policy; no source references.",
      "The job stopped while generating training content.",
    ]);
  });

  it("ignores an eligible grounding decision", () => {
    expect(failedJobExplanation({ ...base, failureStage: "persistence", groundingDecision: { outcome: "eligible", reasons: [] } }))
      .toEqual(["The job stopped while saving the generated content."]);
  });

  it("never echoes a value outside the allowlists", () => {
    const hostile = "Error: connect ECONNREFUSED sk-live-secret at db.internal:5432";
    const lines = failedJobExplanation({
      ...base,
      reason: hostile,
      sourceCheck: hostile,
      failureCode: hostile,
      failureStage: hostile,
      groundingDecision: { outcome: "blocked", reasons: [hostile] },
    });
    expect(lines).toEqual(["The grounding check blocked the package."]);
    expect(lines.join(" ")).not.toContain("ECONNREFUSED");
    expect(failedJobExplanation({ ...base, reason: "constructor" })).toEqual(["The failure details could not be shown."]);
  });
});
