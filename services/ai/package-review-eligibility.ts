import { GROUNDING_CONFIDENCE_THRESHOLD } from "@/services/ai/content-validation.service";
import type { ContentGroundingResult } from "@/services/ai/ai-schemas";
import { evaluateGroundingDecision, groundingDecisionSummary } from "@/services/ai/grounding-decision";
import { findCampaignCopyIssues } from "@/services/ai/generated-package-rules";
import {
  provenanceFromJobPin,
  readGeneratedContentProvenance,
  type JobSourcePin,
} from "@/services/ai/generated-content-provenance";
import {
  checkGenerationSourceReadiness,
  type GenerationSourceDocument,
  type GenerationSourceNotReadyCode,
} from "@/services/ai/generation-source-readiness.service";

/**
 * Phase 8 Stage R10.1A: the pure package-completeness and review-eligibility evaluator.
 *
 * One AI generation job is one training package of nine generated content rows. Given data a
 * caller has ALREADY loaded (the job with its immutable source pin, the rows found by job id and
 * company id, and the current source document), this decides whether the package can be offered
 * for administrator review, and explains every detectable reason when it cannot.
 *
 * Pure and deterministic: no database, network, filesystem, environment or provider access, and the
 * input is never mutated. The result holds validation codes and metadata only: never extracted
 * text, storage paths, content data, grounding issue text, source excerpts or exception messages.
 *
 * Nothing here approves or publishes anything. READY_FOR_REVIEW only means a human may review the
 * package; a passing grounding decision is not proof of factual accuracy.
 *
 * Reused, not re-implemented: readGeneratedContentProvenance / provenanceFromJobPin (Stage 2E.4),
 * checkGenerationSourceReadiness (Stage 2E.2), evaluateGroundingDecision / groundingDecisionSummary
 * with the shared GROUNDING_CONFIDENCE_THRESHOLD (Stage R9.5).
 */

// ---------------------------------------------------------------------------
// Canonical content types and audiences
// ---------------------------------------------------------------------------

/**
 * The nine content types of one package, in the order buildGeneratedContentEntries writes them
 * (services/ai/ai-job.service.ts) and complete_ai_generation_job accepts them (migrations 014/034).
 */
export const PACKAGE_CONTENT_TYPES = Object.freeze([
  "summary",
  "analysis",
  "learning_objectives",
  "lessons",
  "quiz_questions",
  "scenarios",
  "flashcards",
  "key_rules",
  "grounding",
] as const);

export type PackageContentType = (typeof PACKAGE_CONTENT_TYPES)[number];
export type PackageContentAudience = "employee" | "internal";

/**
 * Response metadata for future package APIs: which types employees will eventually see once a
 * package is published. It does not change RLS, publication or any stored status.
 */
export const PACKAGE_CONTENT_AUDIENCE: Readonly<Record<PackageContentType, PackageContentAudience>> = Object.freeze({
  summary: "internal",
  analysis: "internal",
  learning_objectives: "internal",
  lessons: "employee",
  quiz_questions: "employee",
  scenarios: "employee",
  flashcards: "employee",
  key_rules: "internal",
  grounding: "internal",
});

export const EMPLOYEE_FACING_CONTENT_TYPES = Object.freeze(
  PACKAGE_CONTENT_TYPES.filter((type) => PACKAGE_CONTENT_AUDIENCE[type] === "employee"),
);
export const INTERNAL_CONTENT_TYPES = Object.freeze(
  PACKAGE_CONTENT_TYPES.filter((type) => PACKAGE_CONTENT_AUDIENCE[type] === "internal"),
);

export function isPackageContentType(value: unknown): value is PackageContentType {
  return typeof value === "string" && (PACKAGE_CONTENT_TYPES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Input contract
// ---------------------------------------------------------------------------

/** The job columns the evaluator needs, including the immutable pin (migration 034). */
export type PackageJob = Readonly<
  {
    id: string;
    company_id: string;
    policy_id: string;
    policy_document_id: string;
    status: string;
  } & JobSourcePin
>;

/** One generated_content row as loaded by the future read service (query: job_id AND company_id). */
export type PackageContentRow = Readonly<{
  id: string;
  job_id: string | null;
  company_id: string;
  policy_id: string | null;
  source_document_id: string | null;
  content_type: string;
  status: string;
  /** The stored envelope { version, generated_at, prompt_version, source_*, data }. */
  content: unknown;
  content_sha256?: string | null;
}>;

export type PackageEligibilityInput = Readonly<{
  /** The company id from the authenticated administrator's verified profile. Never a request value. */
  verifiedCompanyId: string;
  job: PackageJob;
  rows: readonly PackageContentRow[];
  /**
   * The job's current source document with the readiness columns, or null when it could not be
   * loaded. extracted_text is used in memory by the readiness check only and is never returned.
   */
  sourceDocument: GenerationSourceDocument | null;
}>;

// ---------------------------------------------------------------------------
// Result contract
// ---------------------------------------------------------------------------

/** Computed response classifications. Not database statuses. */
export const PACKAGE_CLASSIFICATIONS = [
  "READY_FOR_REVIEW",
  "INCOMPLETE",
  "SOURCE_CHANGED",
  "SOURCE_UNAVAILABLE",
  "INVALID_PROVENANCE",
  "GROUNDING_BLOCKED",
  "NOT_REVIEWABLE",
] as const;
export type PackageClassification = (typeof PACKAGE_CLASSIFICATIONS)[number];

/**
 * Primary-classification precedence (first match wins); READY_FOR_REVIEW only when no reason applies.
 * Every applicable reason is still reported in `reasons`.
 */
export const PACKAGE_CLASSIFICATION_PRECEDENCE = Object.freeze([
  "NOT_REVIEWABLE",
  "INCOMPLETE",
  "INVALID_PROVENANCE",
  "SOURCE_UNAVAILABLE",
  "SOURCE_CHANGED",
  "GROUNDING_BLOCKED",
] as const satisfies readonly PackageClassification[]);

/** Stable reason codes, mapped to the classification they imply, in their fixed report order. */
export const PACKAGE_ELIGIBILITY_REASONS = Object.freeze({
  // NOT_REVIEWABLE
  JOB_COMPANY_MISMATCH: "NOT_REVIEWABLE",
  JOB_NOT_READY_FOR_REVIEW: "NOT_REVIEWABLE",
  ROW_NOT_UNDER_REVIEW: "NOT_REVIEWABLE",
  // INCOMPLETE
  ROW_JOB_MISMATCH: "INCOMPLETE",
  ROW_COMPANY_MISMATCH: "INCOMPLETE",
  MISSING_CONTENT_TYPE: "INCOMPLETE",
  DUPLICATE_CONTENT_TYPE: "INCOMPLETE",
  UNEXPECTED_CONTENT_TYPE: "INCOMPLETE",
  /** Phase 8 Task 2: migration 042 would refuse to copy this content into a campaign. */
  CONTENT_NOT_COPYABLE: "INCOMPLETE",
  // INVALID_PROVENANCE
  JOB_PIN_INVALID: "INVALID_PROVENANCE",
  ROW_PROVENANCE_NOT_RECORDED: "INVALID_PROVENANCE",
  ROW_PROVENANCE_INVALID: "INVALID_PROVENANCE",
  ROW_PROVENANCE_HASH_MISMATCH: "INVALID_PROVENANCE",
  ROW_PROVENANCE_VERSION_MISMATCH: "INVALID_PROVENANCE",
  ROW_POLICY_MISMATCH: "INVALID_PROVENANCE",
  ROW_SOURCE_DOCUMENT_MISMATCH: "INVALID_PROVENANCE",
  SOURCE_DOCUMENT_ID_MISMATCH: "INVALID_PROVENANCE",
  // SOURCE_UNAVAILABLE
  SOURCE_MISSING: "SOURCE_UNAVAILABLE",
  SOURCE_OWNERSHIP_MISMATCH: "SOURCE_UNAVAILABLE",
  SOURCE_NOT_READY: "SOURCE_UNAVAILABLE",
  // SOURCE_CHANGED
  SOURCE_TEXT_HASH_MISMATCH: "SOURCE_CHANGED",
  SOURCE_PIN_HASH_MISMATCH: "SOURCE_CHANGED",
  SOURCE_PIN_VERSION_MISMATCH: "SOURCE_CHANGED",
  // GROUNDING_BLOCKED
  GROUNDING_BLOCKED: "GROUNDING_BLOCKED",
} as const satisfies Record<string, Exclude<PackageClassification, "READY_FOR_REVIEW">>);

export type PackageEligibilityReason = keyof typeof PACKAGE_ELIGIBILITY_REASONS;

export type RowProvenanceStatus =
  | "matches_pin"
  | "hash_mismatch"
  | "version_mismatch"
  | "not_recorded"
  | "invalid"
  /** Recorded and well-formed, but the job has no valid pin to compare it with. */
  | "pin_unavailable";

export type PackageRowSummary = Readonly<{
  contentId: string;
  contentType: string;
  /** Null for a type outside the nine canonical types. */
  audience: PackageContentAudience | null;
  status: string;
  /** The stored, database-computed hash when well-formed; otherwise null. */
  contentSha256: string | null;
  /** The row belongs to the job and to the verified company (package membership). */
  member: boolean;
  jobMatches: boolean;
  companyMatches: boolean;
  policyMatches: boolean;
  sourceDocumentMatches: boolean;
  provenance: RowProvenanceStatus;
  underReview: boolean;
  /** True when this row's content must not be offered for review (ambiguous, foreign or unexpected). */
  withheld: boolean;
}>;

export type SourceIntegrityStatus =
  | "unchanged"
  | "changed"
  | "unavailable"
  | "relationship_invalid"
  /** The document is ready, but the job has no valid pin to compare it with. */
  | "unverified";

export type PackageEligibilityResult = Readonly<{
  classification: PackageClassification;
  eligible: boolean;
  reasons: readonly PackageEligibilityReason[];
  jobStatus: string;
  missingTypes: readonly PackageContentType[];
  duplicateTypes: readonly PackageContentType[];
  unexpectedTypes: readonly string[];
  contentTypes: readonly Readonly<{ type: PackageContentType; audience: PackageContentAudience; count: number }>[];
  rows: readonly PackageRowSummary[];
  jobPin: "valid" | "invalid";
  source: Readonly<{ status: SourceIntegrityStatus; readinessCode: GenerationSourceNotReadyCode | null }>;
  grounding: Readonly<{
    status: "evaluated" | "not_evaluated";
    contentId: string | null;
    decision: ReturnType<typeof groundingDecisionSummary> | null;
  }>;
}>;

// ---------------------------------------------------------------------------
// Evaluator
// ---------------------------------------------------------------------------

const SHA256_HEX = /^[0-9a-f]{64}$/;
const REVIEWABLE_JOB_STATUS = "READY_FOR_REVIEW";
const REVIEWABLE_ROW_STATUS = "UNDER_REVIEW";
const REASON_ORDER = Object.keys(PACKAGE_ELIGIBILITY_REASONS) as PackageEligibilityReason[];

function canonicalIndex(type: string): number {
  const index = (PACKAGE_CONTENT_TYPES as readonly string[]).indexOf(type);
  return index === -1 ? PACKAGE_CONTENT_TYPES.length : index;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

/** The persisted content is the envelope's `data`; anything else is read as missing. */
function groundingDataOf(content: unknown): unknown {
  if (!content || typeof content !== "object" || Array.isArray(content)) return undefined;
  return (content as { data?: unknown }).data;
}

/**
 * Evaluates one package. Deterministic for the same input; never mutates it; never throws for
 * malformed rows or documents (they fail closed with reason codes).
 */
export function evaluatePackageReviewEligibility(input: PackageEligibilityInput): PackageEligibilityResult {
  const reasons = new Set<PackageEligibilityReason>();
  const { job, verifiedCompanyId } = input;
  const rows: readonly PackageContentRow[] = Array.isArray(input.rows) ? input.rows : [];

  // A. Job ownership and status. The job must belong to the verified company; only a job awaiting
  // review is newly reviewable (APPROVED, PUBLISHED, REJECTED and in-progress jobs are not).
  const companyIsVerified = typeof verifiedCompanyId === "string" && verifiedCompanyId.length > 0;
  if (!companyIsVerified || job.company_id !== verifiedCompanyId) reasons.add("JOB_COMPANY_MISMATCH");
  if (job.status !== REVIEWABLE_JOB_STATUS) reasons.add("JOB_NOT_READY_FOR_REVIEW");

  // D (job). The immutable source pin, through the existing helper.
  const pin = provenanceFromJobPin(job);
  if (!pin) reasons.add("JOB_PIN_INVALID");

  // B + C. Membership is decided by job id and company only, never by provenance fields, so
  // regenerated copies (job_id NULL, copied envelope) can never count as package content.
  const memberCounts = new Map<string, number>();
  const isMember = (row: PackageContentRow) =>
    row.job_id === job.id && companyIsVerified && row.company_id === verifiedCompanyId && row.company_id === job.company_id;
  for (const row of rows) {
    if (!isMember(row)) continue;
    const type = String(row.content_type);
    memberCounts.set(type, (memberCounts.get(type) ?? 0) + 1);
  }

  const missingTypes = PACKAGE_CONTENT_TYPES.filter((type) => (memberCounts.get(type) ?? 0) === 0);
  const duplicateTypes = PACKAGE_CONTENT_TYPES.filter((type) => (memberCounts.get(type) ?? 0) > 1);
  const unexpectedTypes = [...new Set(
    rows.map((row) => String(row.content_type)).filter((type) => !isPackageContentType(type)),
  )].sort();
  if (missingTypes.length > 0) reasons.add("MISSING_CONTENT_TYPE");
  if (duplicateTypes.length > 0) reasons.add("DUPLICATE_CONTENT_TYPE");
  if (unexpectedTypes.length > 0) reasons.add("UNEXPECTED_CONTENT_TYPE");

  // Per-row checks: ownership, relationships, provenance against the pin, review status.
  const rowSummaries: PackageRowSummary[] = rows.map((row) => {
    const type = String(row.content_type);
    const jobMatches = row.job_id === job.id;
    const companyMatches = companyIsVerified && row.company_id === verifiedCompanyId && row.company_id === job.company_id;
    const policyMatches = row.policy_id === job.policy_id;
    const sourceDocumentMatches = row.source_document_id === job.policy_document_id;
    const member = jobMatches && companyMatches;
    const underReview = row.status === REVIEWABLE_ROW_STATUS;

    if (!jobMatches) reasons.add("ROW_JOB_MISMATCH");
    if (!companyMatches) reasons.add("ROW_COMPANY_MISMATCH");
    if (!policyMatches) reasons.add("ROW_POLICY_MISMATCH");
    if (!sourceDocumentMatches) reasons.add("ROW_SOURCE_DOCUMENT_MISMATCH");
    if (!underReview) reasons.add("ROW_NOT_UNDER_REVIEW");

    let provenance: RowProvenanceStatus;
    const reading = readGeneratedContentProvenance(row.content);
    if (reading.kind === "not_recorded") {
      provenance = "not_recorded";
      reasons.add("ROW_PROVENANCE_NOT_RECORDED");
    } else if (reading.kind === "invalid") {
      provenance = "invalid";
      reasons.add("ROW_PROVENANCE_INVALID");
    } else if (!pin) {
      provenance = "pin_unavailable";
    } else if (reading.provenance.source_text_sha256 !== pin.source_text_sha256) {
      provenance = "hash_mismatch";
      reasons.add("ROW_PROVENANCE_HASH_MISMATCH");
    } else if (reading.provenance.source_extraction_version !== pin.source_extraction_version) {
      provenance = "version_mismatch";
      reasons.add("ROW_PROVENANCE_VERSION_MISMATCH");
    } else {
      provenance = "matches_pin";
    }

    const canonical = isPackageContentType(type);
    const ambiguous = canonical && (memberCounts.get(type) ?? 0) > 1;
    return {
      contentId: String(row.id),
      contentType: type,
      audience: canonical ? PACKAGE_CONTENT_AUDIENCE[type] : null,
      status: String(row.status),
      contentSha256: typeof row.content_sha256 === "string" && SHA256_HEX.test(row.content_sha256) ? row.content_sha256 : null,
      member,
      jobMatches,
      companyMatches,
      policyMatches,
      sourceDocumentMatches,
      provenance,
      underReview,
      withheld: !member || !canonical || ambiguous,
    };
  });
  rowSummaries.sort((a, b) =>
    canonicalIndex(a.contentType) - canonicalIndex(b.contentType)
    || a.contentType.localeCompare(b.contentType)
    || a.contentId.localeCompare(b.contentId),
  );

  // E. Source integrity, through the existing readiness gate (ownership, ready, extraction v2,
  // hash format, minimum length, recomputed hash), then against the job's immutable pin.
  const source = evaluateSource(input, pin, reasons);

  // F. Grounding: the unique member grounding row only. A missing or duplicated row is already
  // INCOMPLETE and is not evaluated (no row is chosen arbitrarily).
  const groundingRows = rows.filter((row) => isMember(row) && row.content_type === "grounding");
  let grounding: PackageEligibilityResult["grounding"] = { status: "not_evaluated", contentId: null, decision: null };
  if (groundingRows.length === 1) {
    const decision = evaluateGroundingDecision(groundingDataOf(groundingRows[0].content) as ContentGroundingResult, {
      threshold: GROUNDING_CONFIDENCE_THRESHOLD,
      trustedDocumentId: job.policy_document_id,
    });
    if (decision.outcome !== "eligible") reasons.add("GROUNDING_BLOCKED");
    grounding = { status: "evaluated", contentId: String(groundingRows[0].id), decision: groundingDecisionSummary(decision) };
  }

  // G. Phase 8 Task 2: an approved package must be copyable into a campaign. Evaluated only when each
  // employee-facing type has exactly one member row; otherwise the package is already INCOMPLETE.
  const dataOfType = (type: PackageContentType) => rows.filter((row) => isMember(row) && row.content_type === type).map((row) => groundingDataOf(row.content));
  const [lessons, quizQuestions, scenarios, flashcards] = EMPLOYEE_FACING_CONTENT_TYPES.map(dataOfType);
  if ([lessons, quizQuestions, scenarios, flashcards].every((entries) => entries.length === 1)
    && findCampaignCopyIssues({ lessons: lessons[0], quizQuestions: quizQuestions[0], scenarios: scenarios[0], flashcards: flashcards[0] }).length > 0) {
    reasons.add("CONTENT_NOT_COPYABLE");
  }

  const orderedReasons = REASON_ORDER.filter((reason) => reasons.has(reason));
  const classification: PackageClassification =
    PACKAGE_CLASSIFICATION_PRECEDENCE.find((candidate) =>
      orderedReasons.some((reason) => PACKAGE_ELIGIBILITY_REASONS[reason] === candidate),
    ) ?? "READY_FOR_REVIEW";

  return deepFreeze({
    classification,
    eligible: classification === "READY_FOR_REVIEW",
    reasons: orderedReasons,
    jobStatus: String(job.status),
    missingTypes,
    duplicateTypes,
    unexpectedTypes,
    contentTypes: PACKAGE_CONTENT_TYPES.map((type) => ({ type, audience: PACKAGE_CONTENT_AUDIENCE[type], count: memberCounts.get(type) ?? 0 })),
    rows: rowSummaries,
    jobPin: pin ? "valid" : "invalid",
    source,
    grounding,
  });
}

/**
 * Source status precedence mirrors the classification precedence: relationship_invalid >
 * unavailable > changed > unverified > unchanged.
 */
function evaluateSource(
  input: PackageEligibilityInput,
  pin: ReturnType<typeof provenanceFromJobPin>,
  reasons: Set<PackageEligibilityReason>,
): PackageEligibilityResult["source"] {
  const { job, sourceDocument: document } = input;

  if (!document || typeof document !== "object") {
    reasons.add("SOURCE_MISSING");
    return { status: "unavailable", readinessCode: null };
  }
  // A different document than the job's: no hash comparison is meaningful.
  if (document.id !== job.policy_document_id) {
    reasons.add("SOURCE_DOCUMENT_ID_MISMATCH");
    return { status: "relationship_invalid", readinessCode: null };
  }

  const readiness = checkGenerationSourceReadiness(document, { companyId: input.verifiedCompanyId, policyId: job.policy_id });
  const readinessCode = readiness.ready ? null : readiness.code;
  if (readinessCode === "source_ownership_mismatch") {
    reasons.add("SOURCE_OWNERSHIP_MISMATCH");
    return { status: "relationship_invalid", readinessCode };
  }

  let unavailable = false;
  let changed = false;
  if (readinessCode === "source_hash_mismatch") {
    // The stored text no longer matches its recorded hash.
    reasons.add("SOURCE_TEXT_HASH_MISMATCH");
    changed = true;
  } else if (readinessCode !== null) {
    reasons.add("SOURCE_NOT_READY");
    unavailable = true;
  }

  // Compared on the stored columns even when the gate refused, so every confirmed difference from
  // the pin is reported (a ready document's hash and version are exactly these columns).
  if (pin) {
    if (typeof document.text_sha256 === "string" && document.text_sha256 !== pin.source_text_sha256) {
      reasons.add("SOURCE_PIN_HASH_MISMATCH");
      changed = true;
    }
    if (document.extraction_version !== null && document.extraction_version !== undefined
      && document.extraction_version !== pin.source_extraction_version) {
      reasons.add("SOURCE_PIN_VERSION_MISMATCH");
      changed = true;
    }
  }

  if (unavailable) return { status: "unavailable", readinessCode };
  if (changed) return { status: "changed", readinessCode };
  if (!pin) return { status: "unverified", readinessCode };
  return { status: "unchanged", readinessCode };
}
