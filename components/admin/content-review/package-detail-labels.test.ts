import { describe, expect, it } from "@jest/globals";
import {
  EMPLOYEE_FACING_CONTENT_TYPES,
  INTERNAL_CONTENT_TYPES,
  PACKAGE_CLASSIFICATIONS,
  PACKAGE_CONTENT_TYPES,
  PACKAGE_ELIGIBILITY_REASONS,
} from "@/services/ai/package-review-eligibility";
import {
  CLASSIFICATION_LABELS,
  CONTENT_TYPE_LABELS,
  ELIGIBILITY_REASON_LABELS,
  EMPLOYEE_CONTENT_ORDER,
  INTERNAL_CONTENT_ORDER,
  LABELLED_CONTENT_STATUSES,
  contentStatusLabel,
  detailJobStatusDisplay,
  percentLabel,
} from "./package-detail-labels";

const sorted = (values: readonly string[]) => [...values].sort();

describe("package detail labels match the backend", () => {
  it("labels every content type, classification and eligibility reason", () => {
    expect(sorted(Object.keys(CONTENT_TYPE_LABELS))).toEqual(sorted(PACKAGE_CONTENT_TYPES));
    expect(sorted(Object.keys(CLASSIFICATION_LABELS))).toEqual(sorted(PACKAGE_CLASSIFICATIONS));
    expect(sorted(Object.keys(ELIGIBILITY_REASON_LABELS))).toEqual(sorted(Object.keys(PACKAGE_ELIGIBILITY_REASONS)));
  });

  it("splits the content types exactly as the backend's audience map does", () => {
    expect(sorted(EMPLOYEE_CONTENT_ORDER)).toEqual(sorted(EMPLOYEE_FACING_CONTENT_TYPES));
    expect(sorted(INTERNAL_CONTENT_ORDER)).toEqual(sorted(INTERNAL_CONTENT_TYPES));
  });

  it("labels the content row statuses the worker and the review write", () => {
    expect(sorted(LABELLED_CONTENT_STATUSES)).toEqual(sorted(["AI_GENERATED", "VALIDATING", "UNDER_REVIEW", "NEEDS_REVIEW", "APPROVED", "REJECTED", "PUBLISHED"]));
    expect(contentStatusLabel("UNDER_REVIEW")).toBe("Under review");
    expect(contentStatusLabel("hasOwnProperty")).toBe("Status unknown");
  });
});

describe("display helpers", () => {
  it("adds Cancelled to the list's job status labels", () => {
    expect(detailJobStatusDisplay("CANCELLED").label).toBe("Cancelled");
    expect(detailJobStatusDisplay("READY_FOR_REVIEW").label).toBe("Ready for review");
    expect(detailJobStatusDisplay("<b>").label).toBe("Status unknown");
  });

  it("formats 0-1 fractions as percentages and refuses anything else", () => {
    expect(percentLabel(0.7)).toBe("70%");
    expect(percentLabel(0.855)).toBe("86%");
    expect(percentLabel(0)).toBe("0%");
    expect(percentLabel(null)).toBeNull();
    expect(percentLabel(1.2)).toBeNull();
    expect(percentLabel(Number.NaN)).toBeNull();
  });
});
