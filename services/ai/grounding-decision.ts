import { contentGroundingResultSchema, groundingIssueSchema, type ContentGroundingResult } from "@/services/ai/ai-schemas";

/**
 * Phase 8 Stage R9.5: the deterministic, server-side grounding decision.
 *
 * The grounding model's own verdict (`grounded`), its self-reported confidence and its issue
 * severities are evaluated together; every applicable reason is returned, so a blocked result
 * explains all of its causes. Any reason blocks. `grounded: true` alone never guarantees passage.
 *
 * This is a pure function: no database, network, logging or environment access, and it never
 * mutates its input. It checks evidence INTEGRITY signals only (verdict, confidence, severities,
 * reference presence). It does not decide whether generated claims are supported by the policy;
 * reference excerpts are verified verbatim by the worker afterwards (validateSourceExcerpts).
 *
 * Confidence is the model's self-assessment: uncalibrated and not evidence. It stays a hard gate
 * (confidence >= threshold passes) so the existing protection is not weakened.
 */

/** Stable reason codes, in the fixed order they are reported. */
export const GROUNDING_DECISION_REASONS = [
  "NOT_GROUNDED",
  "CONFIDENCE_BELOW_THRESHOLD",
  "ERROR_ISSUES_PRESENT",
  "NO_REFERENCES",
  /** A field the decision depends on is missing or malformed (e.g. an unknown severity): fail closed. */
  "INVALID_GROUNDING_RESULT",
] as const;

export type GroundingDecisionReason = (typeof GROUNDING_DECISION_REASONS)[number];
export type GroundingDecisionOutcome = "eligible" | "blocked";

/** The decision and its inputs: counts and codes only, never model-generated text. */
export type GroundingDecision = Readonly<{
  outcome: GroundingDecisionOutcome;
  reasons: readonly GroundingDecisionReason[];
  /** The reported confidence, or null when it is missing or malformed. */
  confidence: number | null;
  threshold: number;
  errorIssueCount: number;
  warningIssueCount: number;
  referenceCount: number;
  /**
   * Diagnostic only (not a blocking rule in R9.5): references whose model-supplied document id
   * differs from the trusted source document id. The worker always persists the trusted id.
   */
  documentIdMismatchCount: number;
}>;

export type GroundingDecisionOptions = Readonly<{
  /** The confidence threshold; pass GROUNDING_CONFIDENCE_THRESHOLD. */
  threshold: number;
  /** The id of the source document the job was pinned to (never a model-supplied value). */
  trustedDocumentId: string;
}>;

const groundedField = contentGroundingResultSchema.shape.grounded;
const confidenceField = contentGroundingResultSchema.shape.confidence;
const severityField = groundingIssueSchema.shape.severity;

/**
 * Evaluates a grounding result. The provider has already validated it against the received
 * schema; the decision fields are re-checked here with the same schema pieces so that a result
 * from any provider (including the mock) fails closed rather than being read loosely.
 */
export function evaluateGroundingDecision(result: ContentGroundingResult, options: GroundingDecisionOptions): GroundingDecision {
  const { threshold, trustedDocumentId } = options;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new RangeError("evaluateGroundingDecision: threshold must be a number between 0 and 1.");
  }

  // Read defensively: the declared type is what the schema guarantees, but nothing here trusts it.
  const value = (result ?? {}) as { grounded?: unknown; confidence?: unknown; issues?: unknown; sourceReferences?: unknown };
  const reasons = new Set<GroundingDecisionReason>();

  const grounded = groundedField.safeParse(value.grounded);
  if (!grounded.success) reasons.add("INVALID_GROUNDING_RESULT");
  else if (!grounded.data) reasons.add("NOT_GROUNDED");

  const confidence = confidenceField.safeParse(value.confidence);
  if (!confidence.success) reasons.add("INVALID_GROUNDING_RESULT");
  else if (confidence.data < threshold) reasons.add("CONFIDENCE_BELOW_THRESHOLD");

  let errorIssueCount = 0;
  let warningIssueCount = 0;
  if (!Array.isArray(value.issues)) {
    reasons.add("INVALID_GROUNDING_RESULT");
  } else {
    for (const issue of value.issues as unknown[]) {
      const severity = severityField.safeParse((issue as { severity?: unknown } | null)?.severity);
      // An unknown, missing or malformed severity is never read as a warning.
      if (!severity.success) reasons.add("INVALID_GROUNDING_RESULT");
      else if (severity.data === "error") errorIssueCount += 1;
      else warningIssueCount += 1;
    }
  }
  if (errorIssueCount > 0) reasons.add("ERROR_ISSUES_PRESENT");

  let referenceCount = 0;
  let documentIdMismatchCount = 0;
  if (!Array.isArray(value.sourceReferences)) {
    reasons.add("INVALID_GROUNDING_RESULT");
  } else {
    referenceCount = value.sourceReferences.length;
    if (referenceCount === 0) reasons.add("NO_REFERENCES");
    for (const reference of value.sourceReferences as unknown[]) {
      const id = (reference as { sourceDocumentId?: unknown } | null)?.sourceDocumentId;
      if (typeof id === "string" && id !== trustedDocumentId) documentIdMismatchCount += 1;
    }
  }

  const ordered = GROUNDING_DECISION_REASONS.filter((reason) => reasons.has(reason));
  return Object.freeze({
    outcome: ordered.length === 0 ? "eligible" : "blocked",
    reasons: Object.freeze(ordered),
    confidence: confidence.success ? confidence.data : null,
    threshold,
    errorIssueCount,
    warningIssueCount,
    referenceCount,
    documentIdMismatchCount,
  });
}

/** The decision as plain metadata for the audit log and diagnostics (codes and counts only). */
export function groundingDecisionSummary(decision: GroundingDecision) {
  return {
    outcome: decision.outcome,
    reasons: [...decision.reasons],
    confidence: decision.confidence,
    threshold: decision.threshold,
    errorIssueCount: decision.errorIssueCount,
    warningIssueCount: decision.warningIssueCount,
    referenceCount: decision.referenceCount,
    documentIdMismatchCount: decision.documentIdMismatchCount,
  };
}
