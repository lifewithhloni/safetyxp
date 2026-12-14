/**
 * Phase 10 Stage R10.3-2B.2: the single, strict reading of a migration 038 package decision event, shared
 * by the package list (latest decision) and the package history. Pure: no I/O.
 *
 * Migration 038 writes exactly one audit_logs row per decided package (entity_type 'ai_generation_package',
 * entity_id = the job id) with, among other keys, this allowlisted subset of metadata:
 *   decision           'approved' | 'rejected'
 *   fromStatus         'UNDER_REVIEW'
 *   toStatus, jobStatus 'APPROVED' | 'REJECTED' (both equal the action's status)
 *   contentCount       9
 *   approval:  groundingWarningCount an integer >= 0; groundingAcknowledged exactly (count > 0);
 *              rejectionReason null
 *   rejection: groundingWarningCount null (only computed for approvals); groundingAcknowledged false;
 *              rejectionReason trimmed, 10-2000 characters
 * The values arrive through PostgREST JSON paths (metadata->>key), so JSON booleans and numbers are text
 * ("true", "9") and a missing key or JSON null is null. Anything that deviates is not a decision: it is
 * never repaired or coerced, only rejected.
 *
 * The audit log is evidence for display, never authority: approval and rejection are enforced by the
 * review service and migration 038 alone.
 */

export const PACKAGE_REVIEW_AUDIT_ENTITY_TYPE = "ai_generation_package";

/** The decision actions migration 038 writes, with the decision and status each one records. */
export const PACKAGE_DECISION_EVENTS = Object.freeze({
  "AI Generation Package Approved": Object.freeze({ decision: "approved", toStatus: "APPROVED" }),
  "AI Generation Package Rejected": Object.freeze({ decision: "rejected", toStatus: "REJECTED" }),
} as const);
export const PACKAGE_DECISION_ACTIONS: readonly string[] = Object.freeze(Object.keys(PACKAGE_DECISION_EVENTS));

/** The only audit_logs columns and metadata keys ever selected for package decisions. */
export const PACKAGE_DECISION_EVENT_COLUMNS = [
  "id",
  "entity_type",
  "entity_id",
  "company_id",
  "user_id",
  "action",
  "created_at",
  "decision:metadata->>decision",
  "fromStatus:metadata->>fromStatus",
  "toStatus:metadata->>toStatus",
  "jobStatus:metadata->>jobStatus",
  "contentCount:metadata->>contentCount",
  "rejectionReason:metadata->>rejectionReason",
  "groundingAcknowledged:metadata->>groundingAcknowledged",
  "groundingWarningCount:metadata->>groundingWarningCount",
].join(", ");

export type PackageDecision = "approved" | "rejected";

export type ValidPackageDecisionEvent = Readonly<{
  decision: PackageDecision;
  fromStatus: "UNDER_REVIEW";
  toStatus: "APPROVED" | "REJECTED";
  decidedAt: string;
  /** The reviewer's profile id, for a name lookup only; never part of a response. */
  reviewerId: string | null;
  /** Trimmed reason for a rejection; null for an approval. */
  rejectionReason: string | null;
  groundingAcknowledged: boolean;
  /** Grounding warnings of an approval; null for a rejection (038 records none). */
  groundingWarningCount: number | null;
}>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** PostgREST's timestamptz rendering, e.g. 2026-11-16T08:00:00.123456+00:00. */
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const WARNING_COUNT_PATTERN = /^(0|[1-9]\d{0,5})$/;
const MIN_REJECTION_REASON = 10;
const MAX_REJECTION_REASON = 2000;

const isUuid = (value: unknown): value is string => typeof value === "string" && UUID_PATTERN.test(value);
const isTimestamp = (value: unknown): value is string =>
  typeof value === "string" && TIMESTAMP_PATTERN.test(value) && Number.isFinite(Date.parse(value));
const absent = (value: unknown) => value === null || value === undefined;

/**
 * The event as a decision, or null when any field deviates from migration 038's contract or the event
 * does not belong to exactly this job of exactly this company.
 */
export function validatePackageDecisionEvent(
  event: Readonly<Record<string, unknown>>,
  expected: Readonly<{ jobId: string; companyId: string }>
): ValidPackageDecisionEvent | null {
  if (!event || typeof event !== "object") return null;
  const action = typeof event.action === "string" && Object.hasOwn(PACKAGE_DECISION_EVENTS, event.action)
    ? PACKAGE_DECISION_EVENTS[event.action as keyof typeof PACKAGE_DECISION_EVENTS]
    : null;
  if (!action) return null;
  if (!isUuid(event.id) || event.entity_type !== PACKAGE_REVIEW_AUDIT_ENTITY_TYPE) return null;
  if (!isUuid(expected.jobId) || !isUuid(expected.companyId)) return null;
  if (event.entity_id !== expected.jobId || event.company_id !== expected.companyId) return null;
  if (!isTimestamp(event.created_at)) return null;
  if (!absent(event.user_id) && !isUuid(event.user_id)) return null;

  if (event.decision !== action.decision || event.fromStatus !== "UNDER_REVIEW") return null;
  if (event.toStatus !== action.toStatus || event.jobStatus !== action.toStatus) return null;
  if (event.contentCount !== "9") return null;

  let rejectionReason: string | null = null;
  let groundingWarningCount: number | null = null;
  let groundingAcknowledged: boolean;
  if (action.decision === "approved") {
    if (!absent(event.rejectionReason)) return null;
    if (typeof event.groundingWarningCount !== "string" || !WARNING_COUNT_PATTERN.test(event.groundingWarningCount)) return null;
    groundingWarningCount = Number(event.groundingWarningCount);
    const expectedAck = groundingWarningCount > 0 ? "true" : "false";
    if (event.groundingAcknowledged !== expectedAck) return null;
    groundingAcknowledged = groundingWarningCount > 0;
  } else {
    if (!absent(event.groundingWarningCount)) return null;
    if (event.groundingAcknowledged !== "false") return null;
    groundingAcknowledged = false;
    if (typeof event.rejectionReason !== "string") return null;
    rejectionReason = event.rejectionReason.trim();
    // Code points, as PostgreSQL's char_length counts them.
    const length = [...rejectionReason].length;
    if (length < MIN_REJECTION_REASON || length > MAX_REJECTION_REASON) return null;
  }

  return Object.freeze({
    decision: action.decision,
    fromStatus: "UNDER_REVIEW",
    toStatus: action.toStatus,
    decidedAt: event.created_at,
    reviewerId: isUuid(event.user_id) ? event.user_id : null,
    rejectionReason,
    groundingAcknowledged,
    groundingWarningCount,
  });
}

/**
 * The only final decision a job in this status can carry: APPROVED and PUBLISHED (016: published only
 * after approval) were approved, REJECTED was rejected; every other status (READY_FOR_REVIEW, FAILED,
 * CANCELLED, QUEUED, ANALYZING, GENERATING, VALIDATING, or anything unknown) carries none.
 */
export function decisionForJobStatus(status: unknown): PackageDecision | null {
  if (status === "APPROVED" || status === "PUBLISHED") return "approved";
  if (status === "REJECTED") return "rejected";
  return null;
}

/**
 * The latest decision of one job for display. `eventsNewestFirst` must be that job's candidate events
 * ordered (created_at DESC, id DESC). Malformed events are skipped; the newest VALID event is the
 * candidate, and it is returned only if it agrees with the job's authoritative status. A valid newest
 * event that contradicts the status (an inconsistent audit trail) yields null rather than an older event.
 */
export function selectLatestDecision(
  eventsNewestFirst: ReadonlyArray<Readonly<Record<string, unknown>>>,
  job: Readonly<{ jobId: string; companyId: string; status: unknown }>
): ValidPackageDecisionEvent | null {
  const allowed = decisionForJobStatus(job.status);
  if (!allowed) return null;
  for (const event of eventsNewestFirst) {
    const valid = validatePackageDecisionEvent(event, job);
    if (valid) return valid.decision === allowed ? valid : null;
  }
  return null;
}
