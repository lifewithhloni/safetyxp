import type {
  PackageClassification,
  PackageContentType,
  PackageEligibilityReason,
  RowProvenanceStatus,
  SourceIntegrityStatus,
} from "@/services/ai/package-review-eligibility";
import { jobStatusDisplay } from "@/components/admin/content-review/content-review-labels";

/**
 * Phase 10 Stage R10.3-2C.2: display labels for the admin package detail page.
 *
 * Client-safe: type imports only. Each map is typed as a Record over the backend's own union, so a
 * new backend value fails the type check until it gets a label; tests also compare the keys with the
 * backend's runtime lists. Labels describe the server's decisions; they never decide anything.
 */

export const CONTENT_TYPE_LABELS: Readonly<Record<PackageContentType, string>> = Object.freeze({
  summary: "AI Summary",
  analysis: "AI Analysis",
  learning_objectives: "Learning Objectives",
  lessons: "Lessons",
  quiz_questions: "Quiz Questions",
  scenarios: "Scenarios",
  flashcards: "Flashcards",
  key_rules: "Key Rules",
  grounding: "Grounding Information",
});

/** Display order of the four employee-facing types and the five internal types. */
export const EMPLOYEE_CONTENT_ORDER = Object.freeze(["lessons", "quiz_questions", "scenarios", "flashcards"] as const);
export const INTERNAL_CONTENT_ORDER = Object.freeze(["summary", "analysis", "learning_objectives", "key_rules", "grounding"] as const);

export const CLASSIFICATION_LABELS: Readonly<Record<PackageClassification, string>> = Object.freeze({
  READY_FOR_REVIEW: "Ready for review",
  INCOMPLETE: "Incomplete package",
  SOURCE_CHANGED: "Source document changed",
  SOURCE_UNAVAILABLE: "Source document unavailable",
  INVALID_PROVENANCE: "Source link could not be verified",
  GROUNDING_BLOCKED: "Blocked by the grounding check",
  NOT_REVIEWABLE: "Not awaiting review",
});

export const ELIGIBILITY_REASON_LABELS: Readonly<Record<PackageEligibilityReason, string>> = Object.freeze({
  JOB_COMPANY_MISMATCH: "The package does not belong to your company.",
  JOB_NOT_READY_FOR_REVIEW: "The generation job is not awaiting review.",
  ROW_NOT_UNDER_REVIEW: "Some content is not awaiting review.",
  ROW_JOB_MISMATCH: "Some content belongs to a different generation job.",
  ROW_COMPANY_MISMATCH: "Some content belongs to a different company.",
  MISSING_CONTENT_TYPE: "One or more content types are missing.",
  DUPLICATE_CONTENT_TYPE: "One or more content types appear more than once.",
  UNEXPECTED_CONTENT_TYPE: "The package contains an unexpected content type.",
  CONTENT_NOT_COPYABLE: "Some content could not be added to a campaign. Reject this package and generate it again.",
  JOB_PIN_INVALID: "The job is not tied to a verified version of the source document.",
  ROW_PROVENANCE_NOT_RECORDED: "Some content does not record which source text it was generated from.",
  ROW_PROVENANCE_INVALID: "Some content has an invalid source record.",
  ROW_PROVENANCE_HASH_MISMATCH: "Some content was generated from different source text.",
  ROW_PROVENANCE_VERSION_MISMATCH: "Some content was generated from a different extraction of the source.",
  ROW_POLICY_MISMATCH: "Some content belongs to a different policy.",
  ROW_SOURCE_DOCUMENT_MISMATCH: "Some content belongs to a different source document.",
  SOURCE_DOCUMENT_ID_MISMATCH: "The source document does not match the generation job.",
  SOURCE_MISSING: "The source document could not be found.",
  SOURCE_OWNERSHIP_MISMATCH: "The source document does not belong to this policy and company.",
  SOURCE_NOT_READY: "The source document is not ready.",
  SOURCE_TEXT_HASH_MISMATCH: "The source document's text no longer matches its verification record.",
  SOURCE_PIN_HASH_MISMATCH: "The source document's text changed after the package was generated.",
  SOURCE_PIN_VERSION_MISMATCH: "The source document was extracted again after the package was generated.",
  GROUNDING_BLOCKED: "The automated grounding check blocked this package.",
});

export const SOURCE_INTEGRITY_LABELS: Readonly<Record<SourceIntegrityStatus, { label: string; tone: Tone }>> = Object.freeze({
  unchanged: { label: "Unchanged since generation", tone: "success" },
  changed: { label: "Changed since generation", tone: "danger" },
  unavailable: { label: "Unavailable", tone: "danger" },
  relationship_invalid: { label: "Does not match this package", tone: "danger" },
  unverified: { label: "Cannot be verified", tone: "warning" },
});

export const PROVENANCE_LABELS: Readonly<Record<RowProvenanceStatus, string>> = Object.freeze({
  matches_pin: "Generated from the verified source text",
  hash_mismatch: "Generated from different source text",
  version_mismatch: "Generated from a different extraction",
  not_recorded: "Source text not recorded",
  invalid: "Invalid source record",
  pin_unavailable: "Source text cannot be verified",
});

/** generated_content.status values (ai-schemas.ts plus the review statuses). */
const CONTENT_STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  AI_GENERATED: "Generated",
  VALIDATING: "Validating",
  UNDER_REVIEW: "Under review",
  NEEDS_REVIEW: "Needs review",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  PUBLISHED: "Published",
});
export const LABELLED_CONTENT_STATUSES: readonly string[] = Object.freeze(Object.keys(CONTENT_STATUS_LABELS));

export function contentStatusLabel(status: string): string {
  return Object.hasOwn(CONTENT_STATUS_LABELS, status) ? CONTENT_STATUS_LABELS[status] : "Status unknown";
}

/** The list's status labels, plus CANCELLED (legacy interrupted jobs, which the detail page can open). */
export function detailJobStatusDisplay(status: string): { label: string; className: string } {
  if (status === "CANCELLED") return { label: "Cancelled", className: "bg-slate-100 text-slate-700" };
  return jobStatusDisplay(status);
}

/** Statuses whose package has already been decided (reviewing is over). */
export const DECIDED_JOB_STATUSES: readonly string[] = Object.freeze(["APPROVED", "REJECTED", "PUBLISHED"]);

export type Tone = "success" | "warning" | "danger" | "neutral";

export const TONE_CLASSES: Readonly<Record<Tone, string>> = Object.freeze({
  success: "bg-emerald-50 text-emerald-700",
  warning: "bg-amber-50 text-amber-800",
  danger: "bg-rose-50 text-rose-700",
  neutral: "bg-slate-100 text-slate-700",
});

/** A 0-1 fraction as a whole percentage, or null when it is not a finite 0-1 number. */
export function percentLabel(value: number | null): string | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? `${Math.round(value * 100)}%` : null;
}
