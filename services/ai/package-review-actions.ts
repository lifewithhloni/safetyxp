import { GROUNDING_CONFIDENCE_THRESHOLD } from "@/services/ai/content-validation.service";
import type { AiPackageView } from "@/services/ai/ai-package-read.service";
import { PACKAGE_ELIGIBILITY_REASONS, type PackageEligibilityReason } from "@/services/ai/package-review-eligibility";

/**
 * Phase 10 Stage R10.3-2B: the package review rules that depend only on the package as read
 * (readAiPackage), shared by the review service (enforcement) and the read view (advisory
 * `actions`). Extracted unchanged from ai-package-review.service.ts (requireReviewablePackage and the
 * view-only part of requireApprovable): the same checks, in the same order, with the same codes.
 *
 * The review service stays the final authority: it re-reads the package, re-runs these checks, then
 * applies the request-dependent checks (digest, acknowledgement) and the migration 038 transaction,
 * which re-checks everything under lock. An `available` action here is advice, never permission.
 */

/** The view the checks read; `actions` itself is computed from it. */
export type PackageReviewView = Omit<AiPackageView, "actions">;

/** Codes these checks can produce (a subset of the review service's AiPackageReviewErrorCode). */
export type PackageReviewBlockCode =
  | "package_not_reviewable"
  | "package_invalid"
  | "package_changed"
  | "policy_unavailable"
  | "policy_not_approvable"
  | "source_pin_missing"
  | "provenance_mismatch"
  | "source_unavailable"
  | "source_not_ready"
  | "source_pin_mismatch"
  | "grounding_blocked";

export type PackageReviewAction = Readonly<{ available: boolean; code: "available" | PackageReviewBlockCode }>;
export type PackageReviewActions = Readonly<{ approve: PackageReviewAction; reject: PackageReviewAction }>;

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Reasons that block rejection too: the database refuses these packages as structurally invalid. */
const STRUCTURAL_REASONS: ReadonlySet<PackageEligibilityReason> = new Set<PackageEligibilityReason>([
  "ROW_JOB_MISMATCH",
  "ROW_COMPANY_MISMATCH",
  "MISSING_CONTENT_TYPE",
  "DUPLICATE_CONTENT_TYPE",
  "UNEXPECTED_CONTENT_TYPE",
  "ROW_POLICY_MISMATCH",
  "ROW_SOURCE_DOCUMENT_MISMATCH",
]);

/** For approval: the first matching reason (in report order) decides the refusal code. */
const APPROVAL_REASON_CODES: Readonly<Partial<Record<PackageEligibilityReason, PackageReviewBlockCode>>> = Object.freeze({
  // Blocks approval only: the package can still be rejected, which lets the document be generated again.
  CONTENT_NOT_COPYABLE: "package_invalid",
  JOB_PIN_INVALID: "source_pin_missing",
  ROW_PROVENANCE_NOT_RECORDED: "provenance_mismatch",
  ROW_PROVENANCE_INVALID: "provenance_mismatch",
  ROW_PROVENANCE_HASH_MISMATCH: "provenance_mismatch",
  ROW_PROVENANCE_VERSION_MISMATCH: "provenance_mismatch",
  SOURCE_DOCUMENT_ID_MISMATCH: "source_unavailable",
  SOURCE_MISSING: "source_unavailable",
  SOURCE_OWNERSHIP_MISMATCH: "source_unavailable",
  SOURCE_NOT_READY: "source_not_ready",
  SOURCE_TEXT_HASH_MISMATCH: "source_pin_mismatch",
  SOURCE_PIN_HASH_MISMATCH: "source_pin_mismatch",
  SOURCE_PIN_VERSION_MISMATCH: "source_pin_mismatch",
  GROUNDING_BLOCKED: "grounding_blocked",
});

/**
 * Null unless the package is a complete, reviewable nine-row package of the verified company, all
 * rows UNDER_REVIEW and its policy readable. When `packageDigest` is given (the reviewer's request),
 * it must equal the package digest; it is checked at exactly the position the review service always
 * checked it. Applies to approval and rejection alike.
 */
export function reviewablePackageBlock(view: PackageReviewView, packageDigest?: string): PackageReviewBlockCode | null {
  const reasons = view.eligibility.reasons;
  if (view.package.state !== "generated" || view.package.jobStatus !== "READY_FOR_REVIEW"
    || reasons.some((reason) => PACKAGE_ELIGIBILITY_REASONS[reason] === "NOT_REVIEWABLE")) {
    return "package_not_reviewable";
  }
  if (reasons.some((reason) => STRUCTURAL_REASONS.has(reason)) || !view.completeness.complete || view.content === null
    || view.packageDigest === null || !SHA256_HEX.test(view.packageDigest)) {
    return "package_invalid";
  }
  const entries = Object.values(view.content);
  if (entries.length !== 9 || !entries.every((entry) => entry.state === "present" && entry.status === "UNDER_REVIEW")) {
    return "package_not_reviewable";
  }
  if (packageDigest !== undefined && view.packageDigest !== packageDigest) return "package_changed";
  if (view.package.policy === null) return "policy_unavailable";
  return null;
}

/**
 * Null unless every approval rule that depends only on the package holds: the policy lifecycle, every
 * eligibility reason, an unchanged source, the shared R9.5 decision (evaluated by readAiPackage with
 * the configured threshold) eligible with no reason, and warnings only where acknowledgement is
 * required. The acknowledgement itself is the request's and is checked by the review service.
 */
export function approvablePackageBlock(view: PackageReviewView): PackageReviewBlockCode | null {
  if (!view.approvalConstraints.policyAllowsApproval) return "policy_not_approvable";

  for (const reason of view.eligibility.reasons) {
    const code = APPROVAL_REASON_CODES[reason];
    if (code) return code;
  }
  // Fail closed on anything the mapping above does not name.
  if (!view.eligibility.eligible || view.eligibility.reasons.length > 0 || view.eligibility.classification !== "READY_FOR_REVIEW") {
    return "package_not_reviewable";
  }
  if (view.source.status !== "unchanged") return "source_pin_mismatch";

  const decision = view.grounding.status === "evaluated" ? view.grounding.decision : null;
  if (!decision || decision.threshold !== GROUNDING_CONFIDENCE_THRESHOLD
    || decision.outcome !== "eligible" || decision.reasons.length > 0) {
    return "grounding_blocked";
  }
  if (view.groundingAcknowledgement.warningCount !== decision.warningIssueCount) return "grounding_blocked";
  if (!view.groundingAcknowledgement.required && decision.warningIssueCount > 0) return "grounding_blocked";
  return null;
}

/**
 * The advisory review actions for the read view. Approval is available when the package is reviewable
 * and approvable (an acknowledgement may still be required: see groundingAcknowledgement); rejection
 * when it is reviewable (the reason is the request's). Decided packages offer neither action.
 */
export function evaluatePackageReviewActions(view: PackageReviewView): PackageReviewActions {
  const reviewable = reviewablePackageBlock(view);
  const approvable = reviewable ?? approvablePackageBlock(view);
  return Object.freeze({
    approve: Object.freeze({ available: approvable === null, code: approvable ?? "available" }),
    reject: Object.freeze({ available: reviewable === null, code: reviewable ?? "available" }),
  });
}
