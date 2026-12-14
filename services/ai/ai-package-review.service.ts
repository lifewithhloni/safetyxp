import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { normaliseUuid, readAiPackage, type AiPackageView } from "@/services/ai/ai-package-read.service";
import { approvablePackageBlock, reviewablePackageBlock } from "@/services/ai/package-review-actions";

/**
 * Phase 8 Stage R10.2-3: the trusted package review service behind
 * POST /api/ai/packages/[jobId]/approve and POST /api/ai/packages/[jobId]/reject.
 *
 * One decision approves or rejects all nine rows of one AI generation job through the migration 038
 * function public.review_ai_generation_package, which owns every write (nine content_reviews rows,
 * the nine-row status transition, the derived job status and one append-only audit event) and
 * re-checks everything under lock. This service never writes a table and never calls the legacy
 * per-row function (migration 037) or the internal digest helper.
 *
 * Before the call, the package is read through the accepted R10.1B read service (readAiPackage),
 * whose accepted R10.1A evaluator runs the shared R9.5 evaluateGroundingDecision with the configured
 * GROUNDING_CONFIDENCE_THRESHOLD. Approval requires that exact decision to be eligible with no reason
 * at all; the database only re-checks necessary conditions and does not know the threshold.
 *
 * The reviewer (actor id, company id, role) comes only from the route's verified profile. The client
 * supplies the request UUID (the idempotency key, never replaced here), the package digest it
 * reviewed, the grounding acknowledgement (approval) or the reason (rejection).
 *
 * Errors carry fixed codes and messages only. No database message, source text, storage path, pin
 * hash, content id or audit metadata reaches a result, an error or an error report.
 */

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** The fixed codes raised by review_ai_generation_package (migration 038, SQLSTATE P0001). */
export const AI_PACKAGE_REVIEW_DATABASE_CODES = Object.freeze([
  "invalid_request",
  "invalid_action",
  "invalid_package_digest",
  "invalid_grounding_acknowledgement",
  "rejection_reason_not_allowed",
  "grounding_acknowledgement_not_allowed",
  "invalid_rejection_reason",
  "forbidden",
  "not_found",
  "request_id_conflict",
  "package_not_reviewable",
  "package_invalid",
  "content_changed",
  "package_changed",
  "policy_unavailable",
  "policy_not_approvable",
  "source_pin_missing",
  "source_unavailable",
  "source_pin_mismatch",
  "source_not_ready",
  "provenance_mismatch",
  "grounding_blocked",
  "grounding_acknowledgement_required",
  "grounding_acknowledgement_unexpected",
  "grounding_acknowledgement_mismatch",
  "transition_failed",
  "package_review_failed",
] as const);

export type AiPackageReviewDatabaseCode = (typeof AI_PACKAGE_REVIEW_DATABASE_CODES)[number];

/**
 * Application-only codes: the package could not be read (lookup_failed); the database refused for
 * a transient reason and rolled back (review_retry); no database answer was received, so the decision
 * may or may not have committed (state_unknown). The last two are retried with the SAME request id.
 */
export type AiPackageReviewErrorCode = AiPackageReviewDatabaseCode | "lookup_failed" | "review_retry" | "state_unknown";

const MESSAGES: Readonly<Record<AiPackageReviewErrorCode, string>> = Object.freeze({
  invalid_request: "The request is invalid.",
  invalid_action: "The review action is invalid.",
  invalid_package_digest: "A valid package digest is required.",
  invalid_grounding_acknowledgement: "The grounding acknowledgement is invalid.",
  rejection_reason_not_allowed: "Approval does not accept a rejection reason.",
  grounding_acknowledgement_not_allowed: "Rejection does not accept a grounding acknowledgement.",
  invalid_rejection_reason: "A rejection reason of 10 to 2,000 characters is required.",
  forbidden: "Forbidden.",
  not_found: "Not found.",
  request_id_conflict: "This request ID was already used for a different decision. Start a new review action.",
  package_not_reviewable: "This package is not awaiting review.",
  package_invalid: "This package is incomplete or inconsistent and cannot be reviewed.",
  content_changed: "The package content could not be verified. Refresh the package.",
  package_changed: "The package has changed since it was opened. Refresh the package and review it again.",
  policy_unavailable: "The policy for this package is unavailable.",
  policy_not_approvable: "The policy for this package is archived, so the package cannot be approved.",
  source_pin_missing: "The source of this package cannot be verified, so it cannot be approved.",
  source_unavailable: "The source document is unavailable, so the package cannot be approved.",
  source_pin_mismatch: "The source document has changed since the package was generated, so it cannot be approved.",
  source_not_ready: "The source document is not ready, so the package cannot be approved.",
  provenance_mismatch: "The package provenance does not match its source, so it cannot be approved.",
  grounding_blocked: "The grounding check blocks approval of this package.",
  grounding_acknowledgement_required: "The grounding warnings must be acknowledged before approval.",
  grounding_acknowledgement_unexpected: "This package has no grounding warnings to acknowledge.",
  grounding_acknowledgement_mismatch: "The grounding acknowledgement does not match the package. Refresh the package.",
  transition_failed: "The decision could not be completed. Nothing was changed.",
  package_review_failed: "The decision could not be completed. Nothing was changed.",
  lookup_failed: "The package could not be loaded.",
  review_retry: "The decision could not be completed because of concurrent activity. Nothing was changed. Retry with the same request ID.",
  state_unknown: "The outcome of the decision could not be confirmed. Retry with the same request ID; it will not be applied twice.",
});

/** HTTP status per code, following the project's 400/403/404/409/500/503 conventions. */
export const AI_PACKAGE_REVIEW_HTTP_STATUS: Readonly<Record<AiPackageReviewErrorCode, number>> = Object.freeze({
  invalid_request: 400,
  invalid_action: 400,
  invalid_package_digest: 400,
  invalid_grounding_acknowledgement: 400,
  rejection_reason_not_allowed: 400,
  grounding_acknowledgement_not_allowed: 400,
  invalid_rejection_reason: 400,
  forbidden: 403,
  not_found: 404,
  request_id_conflict: 409,
  package_not_reviewable: 409,
  package_invalid: 409,
  content_changed: 409,
  package_changed: 409,
  policy_unavailable: 409,
  policy_not_approvable: 409,
  source_pin_missing: 409,
  source_unavailable: 409,
  source_pin_mismatch: 409,
  source_not_ready: 409,
  provenance_mismatch: 409,
  grounding_blocked: 409,
  grounding_acknowledgement_required: 409,
  grounding_acknowledgement_unexpected: 409,
  grounding_acknowledgement_mismatch: 409,
  transition_failed: 500,
  package_review_failed: 500,
  lookup_failed: 500,
  review_retry: 503,
  state_unknown: 503,
});

/** Database codes this service should already have prevented; seeing one is reported. */
const UNEXPECTED_DATABASE_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_action",
  "invalid_package_digest",
  "invalid_grounding_acknowledgement",
  "rejection_reason_not_allowed",
  "grounding_acknowledgement_not_allowed",
  "invalid_rejection_reason",
  "content_changed",
  "grounding_acknowledgement_required",
  "grounding_acknowledgement_unexpected",
  "transition_failed",
  "package_review_failed",
]);

/** The message is fixed per code. No underlying error is attached, not even as a cause. */
export class AiPackageReviewError extends Error {
  readonly code: AiPackageReviewErrorCode;
  /** For review_retry and state_unknown only: the request id to retry with, unchanged. */
  readonly requestId: string | null;

  constructor(code: AiPackageReviewErrorCode, requestId: string | null = null) {
    super(MESSAGES[code]);
    this.name = "AiPackageReviewError";
    this.code = code;
    this.requestId = code === "review_retry" || code === "state_unknown" ? requestId : null;
  }
}

/** The response both routes send for a refused or failed decision. */
export function aiPackageReviewErrorResponseBody(error: AiPackageReviewError) {
  return {
    status: AI_PACKAGE_REVIEW_HTTP_STATUS[error.code],
    body: {
      success: false as const,
      outcome: error.code,
      error: error.message,
      ...(error.requestId ? { requestId: error.requestId, retryWithSameRequestId: true } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Input contract
// ---------------------------------------------------------------------------

/** Derived by the route from the authenticated, verified profile. Never from the request. */
export type VerifiedReviewer = Readonly<{ actorId: string; companyId: string; role: string }>;

/** R10.2-1's groundingAcknowledgement contract, confirmed by the reviewer. */
export type GroundingAcknowledgementInput = Readonly<{
  acknowledged: true;
  groundingContentSha256: string;
  warningCount: number;
}>;

export type ApproveAiPackageInput = Readonly<{
  reviewer: VerifiedReviewer;
  jobId: string;
  requestId: string;
  packageDigest: string;
  groundingAcknowledgement: GroundingAcknowledgementInput | null;
}>;

export type RejectAiPackageInput = Readonly<{
  reviewer: VerifiedReviewer;
  jobId: string;
  requestId: string;
  packageDigest: string;
  reason: string;
}>;

export type AiPackageDecisionOutcome = Readonly<{
  jobId: string;
  requestId: string;
  decision: "approved" | "rejected";
  /** The status this decision gave all nine rows (for a replay: the original decision's). */
  status: "APPROVED" | "REJECTED";
  jobStatus: string;
  packageDigest: string;
  /** True when the database returned the original outcome of this request id. */
  replayed: boolean;
}>;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const REVIEWER_ROLES: readonly string[] = Object.freeze(["admin", "super_admin"]);
const MAX_ACKNOWLEDGED_WARNINGS = 10_000;

export const REJECTION_REASON_MIN_CHARACTERS = 10;
export const REJECTION_REASON_MAX_CHARACTERS = 2000;
/** The database refuses a raw reason above this many characters before trimming. */
const REJECTION_REASON_MAX_RAW_CHARACTERS = 10_000;

/**
 * The database trims '^[[:space:]]+|[[:space:]]+$', whose meaning beyond ASCII depends on the
 * database locale (in PGlite's C.UTF-8 it trims U+0085 but not U+00A0, U+1680, U+2007, U+202F or
 * U+FEFF; JavaScript's trim() does the opposite for each of those). Only ASCII whitespace is trimmed
 * identically everywhere, so exactly that is trimmed here, and a reason that would still start or
 * end with any other whitespace, zero-width or byte-order-mark character is refused: for every
 * accepted reason, the trimmed text and its length are the same here and in the database.
 */
const ASCII_SPACE_EDGES = /^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g;
const AMBIGUOUS_EDGE_CHARACTER = /[\s\u0085\u180e\u200b\u200c\u200d\u2060\ufeff]/u;

/**
 * The rejection reason exactly as the database will store it, or null when it is not acceptable:
 * not a string, NUL characters (PostgreSQL text cannot hold them), longer than the database's raw
 * limit, an ambiguous edge character, or a trimmed length outside 10-2000 characters (code points,
 * as char_length counts them).
 */
export function normaliseRejectionReason(value: unknown): string | null {
  if (typeof value !== "string" || value.includes("\u0000")) return null;
  if (Array.from(value).length > REJECTION_REASON_MAX_RAW_CHARACTERS) return null;
  const trimmed = value.replace(ASCII_SPACE_EDGES, "");
  const characters = Array.from(trimmed);
  if (characters.length < REJECTION_REASON_MIN_CHARACTERS || characters.length > REJECTION_REASON_MAX_CHARACTERS) return null;
  if (AMBIGUOUS_EDGE_CHARACTER.test(characters[0]) || AMBIGUOUS_EDGE_CHARACTER.test(characters[characters.length - 1])) return null;
  return trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAcknowledgement(value: unknown): GroundingAcknowledgementInput | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) throw new AiPackageReviewError("invalid_grounding_acknowledgement");
  const keys = Object.keys(value);
  const expected = ["acknowledged", "groundingContentSha256", "warningCount"];
  if (keys.length !== expected.length || !expected.every((key) => keys.includes(key))) {
    throw new AiPackageReviewError("invalid_grounding_acknowledgement");
  }
  const { acknowledged, groundingContentSha256, warningCount } = value;
  if (acknowledged !== true
    || typeof groundingContentSha256 !== "string" || !SHA256_HEX.test(groundingContentSha256)
    || typeof warningCount !== "number" || !Number.isInteger(warningCount) || warningCount < 1 || warningCount > MAX_ACKNOWLEDGED_WARNINGS) {
    throw new AiPackageReviewError("invalid_grounding_acknowledgement");
  }
  return { acknowledged: true, groundingContentSha256, warningCount };
}

function parseCommonFields(body: Record<string, unknown>) {
  const requestId = normaliseUuid(body.requestId);
  if (!requestId) throw new AiPackageReviewError("invalid_request");
  const packageDigest = body.packageDigest;
  if (typeof packageDigest !== "string" || !SHA256_HEX.test(packageDigest)) throw new AiPackageReviewError("invalid_package_digest");
  return { requestId, packageDigest };
}

/**
 * Strict body of POST .../approve: { requestId, packageDigest, groundingAcknowledgement? }. Any other
 * field (a company id, an actor id, an eligibility flag, ...) is refused, never ignored.
 */
export function parseApprovePackageBody(body: unknown) {
  if (!isPlainObject(body)) throw new AiPackageReviewError("invalid_request");
  if (Object.hasOwn(body, "reason")) throw new AiPackageReviewError("rejection_reason_not_allowed");
  if (Object.keys(body).some((key) => !["requestId", "packageDigest", "groundingAcknowledgement"].includes(key))) {
    throw new AiPackageReviewError("invalid_request");
  }
  return { ...parseCommonFields(body), groundingAcknowledgement: parseAcknowledgement(body.groundingAcknowledgement) };
}

/** Strict body of POST .../reject: { requestId, packageDigest, reason }. */
export function parseRejectPackageBody(body: unknown) {
  if (!isPlainObject(body)) throw new AiPackageReviewError("invalid_request");
  if (Object.hasOwn(body, "groundingAcknowledgement")) throw new AiPackageReviewError("grounding_acknowledgement_not_allowed");
  if (Object.keys(body).some((key) => !["requestId", "packageDigest", "reason"].includes(key))) {
    throw new AiPackageReviewError("invalid_request");
  }
  const common = parseCommonFields(body);
  if (typeof body.reason !== "string") throw new AiPackageReviewError("invalid_rejection_reason");
  return { ...common, reason: body.reason };
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

type Action = "approve" | "reject";
const DECISIONS = Object.freeze({
  approve: { decision: "approved", status: "APPROVED" },
  reject: { decision: "rejected", status: "REJECTED" },
} as const);

/** Job statuses after a package (or a legacy per-row review) completed: only a replay can succeed. */
const DECIDED_JOB_STATUSES: readonly string[] = Object.freeze(["APPROVED", "REJECTED", "PUBLISHED"]);

function report(outcome: string, action: Action, jobId: string, errorCode?: string) {
  try {
    // A fresh error: nothing from the database or the request enters the report.
    reportServerError(new Error("AI package review issue."), {
      component: "ai",
      operation: "review_ai_generation_package",
      failure_scope: action,
      outcome,
      job_id: jobId,
      ...(errorCode ? { error_code: errorCode } : {}),
    });
  } catch {
    // Reporting must never replace the decision outcome.
  }
}

function verifyReviewer(reviewer: VerifiedReviewer) {
  const actorId = normaliseUuid(reviewer?.actorId);
  const companyId = normaliseUuid(reviewer?.companyId);
  if (!actorId || !companyId || !REVIEWER_ROLES.includes(reviewer.role)) throw new AiPackageReviewError("forbidden");
  return { actorId, companyId };
}

async function loadPackage(jobId: string, companyId: string, action: Action): Promise<AiPackageView> {
  let result;
  try {
    result = await readAiPackage({ jobId, verifiedCompanyId: companyId });
  } catch {
    report("lookup_failed", action, jobId);
    throw new AiPackageReviewError("lookup_failed");
  }
  if (result.kind !== "found" || result.view.package.jobId !== jobId) throw new AiPackageReviewError("not_found");
  return result.view;
}

/**
 * Refuses unless the package is a complete, reviewable nine-row package of the verified company, all
 * rows UNDER_REVIEW, with the digest the reviewer saw. Applies to both actions.
 */
function requireReviewablePackage(view: AiPackageView, packageDigest: string) {
  // The shared rules (package-review-actions.ts), with the request's digest checked in place.
  const code = reviewablePackageBlock(view, packageDigest);
  if (code) throw new AiPackageReviewError(code);
}

/** Approval: every eligibility rule, the policy lifecycle, the R9.5 decision and the acknowledgement. */
function requireApprovable(view: AiPackageView, acknowledgement: GroundingAcknowledgementInput | null) {
  // The shared view-only rules (policy, eligibility, source, the R9.5 decision evaluated by
  // readAiPackage with the configured threshold, unacknowledgeable warnings).
  const code = approvablePackageBlock(view);
  if (code) throw new AiPackageReviewError(code);

  // The request-dependent rules: the acknowledgement must match the package exactly.
  const expected = view.groundingAcknowledgement;
  if (!expected.required) {
    if (acknowledgement) throw new AiPackageReviewError("grounding_acknowledgement_unexpected");
    return { groundingSha256: null, warningCount: null };
  }
  if (!acknowledgement) throw new AiPackageReviewError("grounding_acknowledgement_required");
  if (expected.groundingContentSha256 === null
    || acknowledgement.groundingContentSha256 !== expected.groundingContentSha256
    || acknowledgement.warningCount !== expected.warningCount) {
    throw new AiPackageReviewError("grounding_acknowledgement_mismatch");
  }
  return { groundingSha256: expected.groundingContentSha256, warningCount: expected.warningCount };
}

type RpcArguments = Readonly<{
  p_job_id: string;
  p_actor_id: string;
  p_action: Action;
  p_package_digest: string;
  p_grounding_sha256: string | null;
  p_grounding_warning_count: number | null;
  p_rejection_reason: string | null;
  p_request_id: string;
}>;

function parseDatabaseOutcome(data: unknown, args: RpcArguments): AiPackageDecisionOutcome | null {
  if (!isPlainObject(data)) return null;
  const expected = DECISIONS[args.p_action];
  if (data.requestId !== args.p_request_id || data.jobId !== args.p_job_id
    || data.decision !== expected.decision || data.status !== expected.status
    || data.packageDigest !== args.p_package_digest
    || typeof data.jobStatus !== "string" || typeof data.replayed !== "boolean") {
    return null;
  }
  return {
    jobId: args.p_job_id,
    requestId: args.p_request_id,
    decision: expected.decision,
    status: expected.status,
    jobStatus: data.jobStatus,
    packageDigest: args.p_package_digest,
    replayed: data.replayed,
  };
}

/**
 * Exactly one call of public.review_ai_generation_package(p_job_id uuid, p_actor_id uuid,
 * p_action text, p_package_digest text, p_grounding_sha256 text, p_grounding_warning_count integer,
 * p_rejection_reason text, p_request_id uuid). Never retried here: the client retries with the same
 * request id, which the database answers with the original outcome.
 */
async function callReviewFunction(args: RpcArguments): Promise<AiPackageDecisionOutcome> {
  const unknownOutcome = (outcome: string) => {
    report(outcome, args.p_action, args.p_job_id);
    return new AiPackageReviewError("state_unknown", args.p_request_id);
  };

  let response: { data: unknown; error: { code?: string | null; message?: string | null } | null };
  try {
    response = await supabaseAdmin.rpc("review_ai_generation_package", args);
  } catch {
    throw unknownOutcome("transport_failure");
  }
  if (!response || typeof response !== "object") throw unknownOutcome("no_response");

  const { data, error } = response;
  if (error) {
    const sqlState = typeof error.code === "string" ? error.code : "";
    // Without a database error code there was no database answer; the decision may have committed.
    if (!sqlState) throw unknownOutcome("no_database_answer");

    const message = typeof error.message === "string" ? error.message : "";
    if (sqlState === "P0001" && (AI_PACKAGE_REVIEW_DATABASE_CODES as readonly string[]).includes(message)) {
      const code = message as AiPackageReviewDatabaseCode;
      if (UNEXPECTED_DATABASE_CODES.has(code)) report(code, args.p_action, args.p_job_id, sqlState);
      throw new AiPackageReviewError(code);
    }
    // Serialization failure, deadlock (class 40) and statement cancellation: rolled back, retryable.
    if (sqlState.startsWith("40") || sqlState === "57014") {
      report("review_retry", args.p_action, args.p_job_id, sqlState);
      throw new AiPackageReviewError("review_retry", args.p_request_id);
    }
    // Any other answered error (including PostgREST errors): nothing was committed.
    report("package_review_failed", args.p_action, args.p_job_id, sqlState);
    throw new AiPackageReviewError("package_review_failed");
  }

  const outcome = parseDatabaseOutcome(data, args);
  if (!outcome) throw unknownOutcome("unexpected_response");
  return outcome;
}

/**
 * Approves all nine rows of one package. Refuses before the database call unless the package is
 * reviewable, unchanged since the reviewer opened it (digest), its policy is draft or active, the
 * R9.5 decision is eligible with no reason, and any warnings are acknowledged by exact hash and count.
 */
export async function approveAiPackage(input: ApproveAiPackageInput): Promise<AiPackageDecisionOutcome> {
  const { actorId, companyId } = verifyReviewer(input.reviewer);
  const jobId = normaliseUuid(input.jobId);
  if (!jobId) throw new AiPackageReviewError("not_found");
  const { requestId, packageDigest, groundingAcknowledgement } = parseApprovePackageBody({
    requestId: input.requestId,
    packageDigest: input.packageDigest,
    ...(input.groundingAcknowledgement ? { groundingAcknowledgement: input.groundingAcknowledgement } : {}),
  });

  const view = await loadPackage(jobId, companyId, "approve");
  const replayOnly = DECIDED_JOB_STATUSES.includes(view.package.jobStatus);
  let grounding: { groundingSha256: string | null; warningCount: number | null };
  if (replayOnly) {
    // Already decided: the database returns this request's original outcome, or refuses. It cannot
    // decide again (no row is UNDER_REVIEW), so the identical client inputs are passed through.
    grounding = groundingAcknowledgement
      ? { groundingSha256: groundingAcknowledgement.groundingContentSha256, warningCount: groundingAcknowledgement.warningCount }
      : { groundingSha256: null, warningCount: null };
  } else {
    requireReviewablePackage(view, packageDigest);
    grounding = requireApprovable(view, groundingAcknowledgement);
  }

  return callReviewFunction({
    p_job_id: jobId,
    p_actor_id: actorId,
    p_action: "approve",
    p_package_digest: packageDigest,
    p_grounding_sha256: grounding.groundingSha256,
    p_grounding_warning_count: grounding.warningCount,
    p_rejection_reason: null,
    p_request_id: requestId,
  });
}

/**
 * Rejects all nine rows of one package. Requires a reviewable, unchanged (digest) nine-row package
 * and a valid reason; deliberately does not require an unchanged or ready source, valid provenance,
 * passing grounding or a non-archived policy, so an unusable package can always be closed.
 */
export async function rejectAiPackage(input: RejectAiPackageInput): Promise<AiPackageDecisionOutcome> {
  const { actorId, companyId } = verifyReviewer(input.reviewer);
  const jobId = normaliseUuid(input.jobId);
  if (!jobId) throw new AiPackageReviewError("not_found");
  const { requestId, packageDigest, reason } = parseRejectPackageBody({
    requestId: input.requestId,
    packageDigest: input.packageDigest,
    reason: input.reason,
  });
  const normalisedReason = normaliseRejectionReason(reason);
  if (normalisedReason === null) throw new AiPackageReviewError("invalid_rejection_reason");

  const view = await loadPackage(jobId, companyId, "reject");
  if (!DECIDED_JOB_STATUSES.includes(view.package.jobStatus)) {
    requireReviewablePackage(view, packageDigest);
  }

  return callReviewFunction({
    p_job_id: jobId,
    p_actor_id: actorId,
    p_action: "reject",
    p_package_digest: packageDigest,
    p_grounding_sha256: null,
    p_grounding_warning_count: null,
    p_rejection_reason: normalisedReason,
    p_request_id: requestId,
  });
}
