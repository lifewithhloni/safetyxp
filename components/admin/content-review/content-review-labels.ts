/**
 * Phase 10 Stage R10.3-2C.1: display labels for the admin AI Content Review list.
 *
 * Client-safe on purpose: this module imports types only, never a service, so it can never pull the
 * Supabase server or service-role clients into a browser bundle. The code lists it labels are the
 * backend's own (ai-package-list.service.ts, ai-failed-jobs.service.ts, grounding-decision.ts); tests
 * check that every backend value has a label here. An unknown value falls back to a neutral label and
 * is never echoed raw.
 */

/** The four list views: three package views (GET /api/ai/packages) plus the failed-jobs list. */
export const CONTENT_REVIEW_VIEWS = Object.freeze(["review", "in_progress", "decided", "failed"] as const);
export type ContentReviewView = (typeof CONTENT_REVIEW_VIEWS)[number];
export const CONTENT_REVIEW_DEFAULT_VIEW: ContentReviewView = "review";

export const CONTENT_REVIEW_BASE_PATH = "/admin/content-studio";

export const CONTENT_REVIEW_VIEW_LABELS: Readonly<Record<ContentReviewView, { label: string; description: string }>> = Object.freeze({
  review: { label: "Needs Review", description: "Complete packages waiting for an administrator to approve or reject them." },
  in_progress: { label: "In Progress", description: "Generation jobs that are queued, analysing, generating or validating." },
  decided: { label: "Decided", description: "Packages that have been approved, rejected or published." },
  failed: { label: "Failed", description: "Generation jobs that ended without producing a package." },
});

export const CONTENT_REVIEW_EMPTY_STATES: Readonly<Record<ContentReviewView, { title: string; description: string }>> = Object.freeze({
  review: { title: "No packages need review", description: "Packages appear here when generation finishes and they are ready for review." },
  in_progress: { title: "No packages in progress", description: "No generation jobs are queued or running for your company." },
  decided: { title: "No decided packages", description: "Approved, rejected and published packages will appear here." },
  failed: { title: "No failed generation jobs", description: "Generation jobs that fail will appear here with a short explanation." },
});

/** Job statuses the list views can return (PACKAGE_LIST_VIEWS) plus FAILED (the failed-jobs list). */
const JOB_STATUS: Readonly<Record<string, { label: string; className: string }>> = Object.freeze({
  READY_FOR_REVIEW: { label: "Ready for review", className: "bg-sky-50 text-sky-800" },
  QUEUED: { label: "Queued", className: "bg-slate-100 text-slate-700" },
  ANALYZING: { label: "Analysing", className: "bg-indigo-50 text-indigo-700" },
  GENERATING: { label: "Generating", className: "bg-indigo-50 text-indigo-700" },
  VALIDATING: { label: "Validating", className: "bg-indigo-50 text-indigo-700" },
  APPROVED: { label: "Approved", className: "bg-emerald-50 text-emerald-700" },
  REJECTED: { label: "Rejected", className: "bg-rose-50 text-rose-700" },
  PUBLISHED: { label: "Published", className: "bg-emerald-50 text-emerald-800" },
  FAILED: { label: "Failed", className: "bg-rose-50 text-rose-700" },
});
const UNKNOWN_STATUS = { label: "Status unknown", className: "bg-slate-100 text-slate-700" };

export const LABELLED_JOB_STATUSES: readonly string[] = Object.freeze(Object.keys(JOB_STATUS));

export function jobStatusDisplay(status: string): { label: string; className: string } {
  return Object.hasOwn(JOB_STATUS, status) ? JOB_STATUS[status] : UNKNOWN_STATUS;
}

/** QUEUED jobs only: held until an administrator requests generation, then requested. */
export const QUEUE_STATE_LABELS: Readonly<Record<"held" | "requested", string>> = Object.freeze({
  held: "Awaiting a generation request",
  requested: "Generation requested",
});

export const DECISION_LABELS: Readonly<Record<"approved" | "rejected", string>> = Object.freeze({
  approved: "Approved",
  rejected: "Rejected",
});

/** The nine canonical package content types (PACKAGE_CONTENT_TYPES). */
export const PACKAGE_CONTENT_TYPE_COUNT = 9;

/** "7/9 content types", from the list's canonicalTypeCount (0-9, clamped for display). */
export function completenessLabel(canonicalTypeCount: number): string {
  const count = Number.isInteger(canonicalTypeCount) ? Math.min(Math.max(canonicalTypeCount, 0), PACKAGE_CONTENT_TYPE_COUNT) : 0;
  return `${count}/${PACKAGE_CONTENT_TYPE_COUNT} content types`;
}

// ---------------------------------------------------------------------------
// Failed-job diagnostics (ai-failed-jobs.service.ts allowlists)
// ---------------------------------------------------------------------------

/** FAILURE_STAGES */
export const FAILURE_STAGE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  setup: "while preparing the job",
  analysis: "while analysing the policy",
  generation: "while generating training content",
  grounding: "while checking the content against the policy",
  validation: "while validating the generated content",
  persistence: "while saving the generated content",
});

/** FAILURE_CODES (provider output and provenance codes) */
export const FAILURE_CODE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  max_output_tokens: "The AI response was too long and was cut off.",
  content_filter: "The AI provider declined to produce this content.",
  unknown_incomplete_reason: "The AI response was incomplete.",
  empty_output: "The AI provider returned an empty response.",
  invalid_json: "The AI response was not in the expected format.",
  schema_validation_failed: "The AI response did not match the required content structure.",
  provenance_missing: "The generated content was not linked to its source document.",
  provenance_invalid_hash: "The generated content's link to its source document was invalid.",
  provenance_unsupported_version: "The generated content used an unsupported source version.",
  provenance_mismatch: "The generated content did not match the current source document.",
  // CP6 diagnostics: the six post-grounding validation checks.
  package_schema_invalid: "The generated package did not match the required structure.",
  content_validation_failed: "The generated content failed the content checks (missing, duplicate or out-of-range items).",
  package_rules_invalid: "The generated package broke a packaging rule (for example a repeated or invalid answer option).",
  source_excerpt_invalid: "A source excerpt in the generated content could not be verified against the policy.",
  key_rule_relevance_failed: "A key rule's source excerpt did not support the rule.",
  grounding_reference_invalid: "A grounding reference could not be verified against the policy.",
});

/** FAILURE_REASONS */
export const FAILURE_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  source_not_ready: "The policy document was not ready for generation.",
  source_pin_missing: "The job was not tied to the document's extracted text.",
  source_pin_mismatch: "The document's extracted text changed after the job was created.",
  source_text_too_large: "The document is too long for AI generation.",
  paused_after_provider_requests_attempts_exhausted: "The AI provider could not be reached after several attempts.",
});

/** SOURCE_CHECK_CODES (the generation source-readiness gate) */
export const SOURCE_CHECK_LABELS: Readonly<Record<string, string>> = Object.freeze({
  source_ownership_mismatch: "The document does not belong to this policy.",
  source_not_extracted: "The document's text has not been extracted.",
  source_legacy_extraction: "The document was extracted with an older method and must be processed again.",
  source_unsupported_extraction_version: "The document was extracted with an unsupported method.",
  source_hash_missing: "The document's extracted text could not be verified.",
  source_hash_malformed: "The document's extracted text could not be verified.",
  source_text_missing: "The document has no extracted text.",
  source_text_too_short: "The document's extracted text is too short to generate training content.",
  source_hash_mismatch: "The document's extracted text no longer matches its verification record.",
});

/** GROUNDING_DECISION_REASONS */
export const GROUNDING_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  NOT_GROUNDED: "content not supported by the policy",
  CONFIDENCE_BELOW_THRESHOLD: "confidence below the required level",
  ERROR_ISSUES_PRESENT: "errors found",
  NO_REFERENCES: "no source references",
  INVALID_GROUNDING_RESULT: "invalid grounding result",
});

export type FailedJobDiagnosticsInput = Readonly<{
  recorded: boolean;
  failureStage: string | null;
  failureCode: string | null;
  reason: string | null;
  sourceCheck: string | null;
  groundingDecision: Readonly<{ outcome: "eligible" | "blocked"; reasons: readonly string[] }> | null;
}>;

const label = (map: Readonly<Record<string, string>>, value: string | null) =>
  value !== null && Object.hasOwn(map, value) ? map[value] : null;

/**
 * Short, safe explanation lines for a failed job, built only from the service's allowlisted codes.
 * Never includes free text from the failure event.
 */
export function failedJobExplanation(diagnostics: FailedJobDiagnosticsInput): string[] {
  if (!diagnostics.recorded) return ["No failure details were recorded for this job."];
  const lines: string[] = [];
  const reason = label(FAILURE_REASON_LABELS, diagnostics.reason);
  if (reason) lines.push(reason);
  const sourceCheck = label(SOURCE_CHECK_LABELS, diagnostics.sourceCheck);
  if (sourceCheck) lines.push(sourceCheck);
  const code = label(FAILURE_CODE_LABELS, diagnostics.failureCode);
  if (code) lines.push(code);
  const decision = diagnostics.groundingDecision;
  if (decision && decision.outcome === "blocked") {
    const reasons = decision.reasons.map((value) => label(GROUNDING_REASON_LABELS, value)).filter((value): value is string => value !== null);
    lines.push(reasons.length > 0 ? `The grounding check blocked the package: ${reasons.join("; ")}.` : "The grounding check blocked the package.");
  }
  const stage = label(FAILURE_STAGE_LABELS, diagnostics.failureStage);
  if (stage) lines.push(`The job stopped ${stage}.`);
  return lines.length > 0 ? lines : ["The failure details could not be shown."];
}

// ---------------------------------------------------------------------------
// Dates and links
// ---------------------------------------------------------------------------

const dateFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const dateTimeFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC",
});

export function formatReviewDate(value: string): string {
  const time = Date.parse(value);
  return Number.isFinite(time) ? dateFormat.format(new Date(time)) : "Date unavailable";
}

export function formatReviewDateTime(value: string): string {
  const time = Date.parse(value);
  return Number.isFinite(time) ? `${dateTimeFormat.format(new Date(time))} UTC` : "Date unavailable";
}

/** A list URL for a view, optionally at a cursor. The cursor is URL-encoded; the default view is implicit. */
export function contentReviewListHref(view: ContentReviewView, cursor?: string | null): string {
  const params = new URLSearchParams();
  if (view !== CONTENT_REVIEW_DEFAULT_VIEW) params.set("view", view);
  if (cursor) params.set("cursor", cursor);
  const query = params.toString();
  return query ? `${CONTENT_REVIEW_BASE_PATH}?${query}` : CONTENT_REVIEW_BASE_PATH;
}

/** The package detail route (R10.3-2C.2). */
export function contentReviewPackageHref(jobId: string): string {
  return `${CONTENT_REVIEW_BASE_PATH}/${encodeURIComponent(jobId)}`;
}
