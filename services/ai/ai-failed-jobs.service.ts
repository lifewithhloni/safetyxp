import { createServerSupabaseClient } from "@/lib/supabase/server";
import type { AiProviderOutputFailureCode } from "@/types/ai-content";
import type { AiJobSourcePinCode } from "@/services/ai/ai-job.service";
import type { ContentProvenanceErrorCode } from "@/services/ai/generated-content-provenance";
import type { ValidationCheckCode } from "@/services/ai/validation-diagnostics";
import { GROUNDING_DECISION_REASONS, type GroundingDecisionReason } from "@/services/ai/grounding-decision";
import {
  SOURCE_NOT_READY_CODE,
  SOURCE_NOT_READY_MESSAGE,
  type GenerationSourceNotReadyCode,
} from "@/services/ai/generation-source-readiness.service";

/**
 * Phase 8 Stage R10.1C: the read-only failed-job list behind GET /api/ai/jobs.
 *
 * Lists the verified administrator's company's FAILED AI generation jobs (decision K3: FAILED only,
 * never CANCELLED or any other status), newest first, with keyset pagination on
 * (updated_at DESC, id DESC). Every read goes through the administrator's own RLS session and carries
 * an explicit company filter; the service role is never used, so protected job columns
 * (closed_reason, worker_token, the source pin, lease fields) are never read.
 *
 * Diagnostics come from the job's latest "AI Generation Failed" audit event (entity_type
 * "ai_generation", written by the worker's failJob / requeuePausedJobKeepingAttempt). Its metadata is
 * read into server memory and only allowlisted keys with known values are copied out; everything
 * else (usage and cost, character counts, and the raw `error` text that pre-Phase-8 code stored) is
 * discarded. last_message is returned only when it is one of the fixed messages a FAILED job can carry.
 *
 * Pagination is keyset over live data: a job that fails between two page reads appears on the page
 * it sorts into; there is no snapshot across pages. FAILED is terminal, so listed rows do not move.
 */

// ---------------------------------------------------------------------------
// Constants and allowlists
// ---------------------------------------------------------------------------

export const FAILED_JOBS_DEFAULT_LIMIT = 20;
export const FAILED_JOBS_MAX_LIMIT = 50;
/** The audit event the worker writes when a job ends FAILED (services/ai/ai-job.service.ts). */
export const AI_GENERATION_FAILED_AUDIT_ACTION = "AI Generation Failed";
export const AI_GENERATION_AUDIT_ENTITY_TYPE = "ai_generation";
/** Upper bound on audit events read for one page (normally one per FAILED job). */
const AUDIT_EVENTS_PER_JOB = 4;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** PostgREST's timestamptz rendering, e.g. 2026-11-16T08:00:00.123456+00:00 (microseconds kept). */
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
const CURSOR_VERSION = 1;

/** Exhaustiveness guard: compiles only when the list names every member of T. */
type Covers<T, L extends readonly T[]> = [Exclude<T, L[number]>] extends [never] ? true : false;
function exhaustive<T>() {
  return <const L extends readonly T[]>(list: L & (Covers<T, L> extends true ? unknown : never)) => Object.freeze([...list]) as readonly T[];
}

/** ai-job.service.ts AiJobFailureStage (not exported there); checked against the source in tests. */
export const FAILURE_STAGES = Object.freeze(["setup", "analysis", "generation", "grounding", "validation", "persistence"] as const);

const PROVIDER_OUTPUT_FAILURE_CODES = exhaustive<AiProviderOutputFailureCode>()([
  "max_output_tokens", "content_filter", "unknown_incomplete_reason", "empty_output", "invalid_json", "schema_validation_failed",
]);
const PROVENANCE_FAILURE_CODES = exhaustive<ContentProvenanceErrorCode>()([
  "provenance_missing", "provenance_invalid_hash", "provenance_unsupported_version", "provenance_mismatch",
]);
/** CP6 diagnostics: the six post-grounding validation checks (validation-diagnostics.ts). */
const VALIDATION_FAILURE_CODES = exhaustive<ValidationCheckCode>()([
  "package_schema_invalid", "content_validation_failed", "package_rules_invalid",
  "source_excerpt_invalid", "key_rule_relevance_failed", "grounding_reference_invalid",
]);
/** metadata.failureCode: a provider output code (Stage 2C), a provenance code (Stage 2E.4) or a validation check code (CP6). */
export const FAILURE_CODES: readonly string[] = Object.freeze([...PROVIDER_OUTPUT_FAILURE_CODES, ...PROVENANCE_FAILURE_CODES, ...VALIDATION_FAILURE_CODES]);

const SOURCE_PIN_REASONS = exhaustive<AiJobSourcePinCode>()(["source_pin_missing", "source_pin_mismatch", "source_not_ready"]);
/** metadata.reason values written by failJob and requeuePausedJobKeepingAttempt. */
export const FAILURE_REASONS: readonly string[] = Object.freeze([...new Set([
  SOURCE_NOT_READY_CODE,
  ...SOURCE_PIN_REASONS,
  "source_text_too_large",
  "paused_after_provider_requests_attempts_exhausted",
])]);

/** metadata.sourceCheck: the readiness gate's fixed codes. */
export const SOURCE_CHECK_CODES = exhaustive<GenerationSourceNotReadyCode>()([
  "source_ownership_mismatch", "source_not_extracted", "source_legacy_extraction", "source_unsupported_extraction_version",
  "source_hash_missing", "source_hash_malformed", "source_text_missing", "source_text_too_short", "source_hash_mismatch",
]);

/**
 * The fixed messages a FAILED job's last_message can hold (worker failJob, claim-time exhaustion in
 * migrations 014/017/035/036). Anything else is returned as null.
 */
export const FAILED_JOB_MESSAGES: readonly string[] = Object.freeze([
  "Generation failed. Please retry.",
  "Generation exceeded its time budget. The document may be too large to process.",
  "Generation timed out repeatedly. The document may be too large to process; please retry.",
  "The policy document was uploaded and its text was extracted successfully. It has not been changed or deleted. "
    + "AI generation is not yet available for documents longer than 80,000 characters, "
    + "so no training content was generated. Use a shorter eligible document until larger-document processing is available.",
  SOURCE_NOT_READY_MESSAGE,
  "This policy document's existing AI generation job is not tied to the document's current extracted text, so it cannot be used.",
]);

const JOB_COLUMNS = "id, company_id, status, policy_id, policy_document_id, attempt_count, last_message, created_at, updated_at";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type FailedJobsInputErrorCode = "invalid_limit" | "invalid_cursor" | "invalid_query";

/** The caller's pagination input is invalid (route: 400). Fixed message, no input echoed. */
export class FailedJobsInputError extends Error {
  constructor(readonly code: FailedJobsInputErrorCode) {
    super(code === "invalid_limit" ? "Invalid limit." : code === "invalid_cursor" ? "Invalid cursor." : "Invalid query parameters.");
    this.name = "FailedJobsInputError";
  }
}

export type FailedJobsReadErrorStage = "context" | "jobs" | "policies" | "documents" | "audit";

/** A read failed (route: 500). Fixed message; no underlying error is attached, not even as a cause. */
export class FailedJobsReadError extends Error {
  constructor(readonly stage: FailedJobsReadErrorStage) {
    super(`Failed AI jobs read failed (${stage}).`);
    this.name = "FailedJobsReadError";
  }
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

export type FailedJobsCursor = Readonly<{ updatedAt: string; id: string }>;

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && TIMESTAMP_PATTERN.test(value) && Number.isFinite(Date.parse(value));
}
function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/** The opaque cursor: base64url of {"v":1,"u":updated_at,"i":id}, with the timestamp kept verbatim. */
export function encodeFailedJobsCursor(cursor: FailedJobsCursor): string {
  return Buffer.from(JSON.stringify({ v: CURSOR_VERSION, u: cursor.updatedAt, i: cursor.id }), "utf8").toString("base64url");
}

/** Strictly decodes a cursor; anything malformed throws FailedJobsInputError("invalid_cursor"). */
export function decodeFailedJobsCursor(value: string): FailedJobsCursor {
  const invalid = () => new FailedJobsInputError("invalid_cursor");
  if (typeof value !== "string" || !CURSOR_PATTERN.test(value)) throw invalid();
  const bytes = Buffer.from(value, "base64url");
  // Canonical form only: rejects padding variants and characters Node would silently skip.
  if (bytes.toString("base64url") !== value) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw invalid();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid();
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 3 || keys[0] !== "i" || keys[1] !== "u" || keys[2] !== "v") throw invalid();
  if (record.v !== CURSOR_VERSION || !isTimestamp(record.u) || !isUuid(record.i)) throw invalid();
  return Object.freeze({ updatedAt: record.u, id: record.i });
}

// ---------------------------------------------------------------------------
// Query parsing (route input)
// ---------------------------------------------------------------------------

const ALLOWED_QUERY_PARAMETERS = new Set(["limit", "cursor"]);

/**
 * Parses the request's query string strictly: only `limit` and `cursor`, each at most once. Any other
 * parameter (for example a company id) is refused rather than ignored.
 */
export function parseFailedJobsQuery(params: URLSearchParams): { limit: number; cursor: string | null } {
  const names = [...params.keys()];
  if (names.some((name) => !ALLOWED_QUERY_PARAMETERS.has(name))) throw new FailedJobsInputError("invalid_query");
  if (params.getAll("limit").length > 1 || params.getAll("cursor").length > 1) throw new FailedJobsInputError("invalid_query");

  const rawLimit = params.get("limit");
  let limit = FAILED_JOBS_DEFAULT_LIMIT;
  if (rawLimit !== null) {
    if (!/^[1-9]\d{0,2}$/.test(rawLimit)) throw new FailedJobsInputError("invalid_limit");
    limit = Number(rawLimit);
  }
  const cursor = params.get("cursor");
  return { limit, cursor: cursor === null ? null : cursor };
}

// ---------------------------------------------------------------------------
// Response contract
// ---------------------------------------------------------------------------

export type FailedJobGroundingDecision = Readonly<{
  outcome: "eligible" | "blocked";
  reasons: readonly GroundingDecisionReason[];
  confidence: number | null;
  threshold: number;
  errorIssueCount: number;
  warningIssueCount: number;
  referenceCount: number;
  documentIdMismatchCount: number;
}>;

export type FailedJobDiagnostics = Readonly<{
  /** True when a failure audit event exists for the job (its values may still be unusable → null). */
  recorded: boolean;
  failureStage: string | null;
  failureCode: string | null;
  reason: string | null;
  sourceCheck: string | null;
  groundingDecision: FailedJobGroundingDecision | null;
}>;

export type FailedJobView = Readonly<{
  id: string;
  status: "FAILED";
  policyId: string | null;
  policyTitle: string | null;
  documentId: string | null;
  documentFileName: string | null;
  createdAt: string;
  updatedAt: string;
  attemptCount: number | null;
  lastMessage: string | null;
  diagnostics: FailedJobDiagnostics;
}>;

export type FailedJobsPage = Readonly<{
  jobs: readonly FailedJobView[];
  pagination: Readonly<{ limit: number; nextCursor: string | null }>;
}>;

// ---------------------------------------------------------------------------
// Diagnostic allowlisting
// ---------------------------------------------------------------------------

const NOT_RECORDED: FailedJobDiagnostics = Object.freeze({
  recorded: false, failureStage: null, failureCode: null, reason: null, sourceCheck: null, groundingDecision: null,
});

function oneOf(value: unknown, allowed: readonly string[]): string | null {
  return typeof value === "string" && allowed.includes(value) ? value : null;
}
function boundedCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 10_000 ? value : null;
}
function unitInterval(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

/** groundingDecisionSummary's shape (R9.5), validated field by field; anything off yields null. */
function groundingDecisionOf(value: unknown): FailedJobGroundingDecision | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.outcome !== "eligible" && record.outcome !== "blocked") return null;
  if (!Array.isArray(record.reasons) || record.reasons.length > GROUNDING_DECISION_REASONS.length) return null;
  const reasons = record.reasons.map((reason) => oneOf(reason, GROUNDING_DECISION_REASONS));
  if (reasons.some((reason) => reason === null) || new Set(reasons).size !== reasons.length) return null;
  const confidence = record.confidence === null ? null : unitInterval(record.confidence);
  if (record.confidence !== null && confidence === null) return null;
  const threshold = unitInterval(record.threshold);
  const counts = [record.errorIssueCount, record.warningIssueCount, record.referenceCount, record.documentIdMismatchCount].map(boundedCount);
  if (threshold === null || counts.some((count) => count === null)) return null;
  return {
    outcome: record.outcome,
    reasons: reasons as GroundingDecisionReason[],
    confidence,
    threshold,
    errorIssueCount: counts[0]!,
    warningIssueCount: counts[1]!,
    referenceCount: counts[2]!,
    documentIdMismatchCount: counts[3]!,
  };
}

/** Copies only allowlisted, validated keys from a failure event's metadata. Never throws. */
export function failureDiagnosticsFromMetadata(metadata: unknown): FailedJobDiagnostics {
  const record = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : {};
  return {
    recorded: true,
    failureStage: oneOf(record.failureStage, FAILURE_STAGES),
    failureCode: oneOf(record.failureCode, FAILURE_CODES),
    reason: oneOf(record.reason, FAILURE_REASONS),
    sourceCheck: oneOf(record.sourceCheck, SOURCE_CHECK_CODES),
    groundingDecision: groundingDecisionOf(record.groundingDecision),
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

type JobRow = {
  id: unknown; company_id: unknown; status: unknown; policy_id: unknown; policy_document_id: unknown;
  attempt_count: unknown; last_message: unknown; created_at: unknown; updated_at: unknown;
};
type NamedRow = { id: unknown; title?: unknown; file_name?: unknown; company_id?: unknown };
type AuditRow = { entity_id: unknown; metadata: unknown; created_at: unknown; company_id?: unknown };
type QueryResult<T> = { data: T[] | null; error: unknown };

async function settle<T>(stage: FailedJobsReadErrorStage, query: () => PromiseLike<QueryResult<T>>): Promise<T[]> {
  let result: QueryResult<T>;
  try {
    result = await query();
  } catch {
    throw new FailedJobsReadError(stage);
  }
  if (!result || result.error || !Array.isArray(result.data)) throw new FailedJobsReadError(stage);
  return result.data;
}

/**
 * One page of the verified company's FAILED jobs. `verifiedCompanyId` must come from the
 * authenticated profile. Throws FailedJobsInputError for bad pagination input and
 * FailedJobsReadError for read failures.
 */
export async function readFailedAiJobs(input: {
  verifiedCompanyId: string;
  limit?: number;
  cursor?: string | null;
}): Promise<FailedJobsPage> {
  const companyId = input.verifiedCompanyId;
  if (!isUuid(companyId)) throw new FailedJobsReadError("context");
  const limit = input.limit ?? FAILED_JOBS_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > FAILED_JOBS_MAX_LIMIT) throw new FailedJobsInputError("invalid_limit");
  // Decoded and validated before any query exists; only the validated values reach the filter.
  const cursor = input.cursor === undefined || input.cursor === null ? null : decodeFailedJobsCursor(input.cursor);

  let supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>;
  try {
    supabase = await createServerSupabaseClient();
  } catch {
    throw new FailedJobsReadError("context");
  }

  const jobRows = await settle<JobRow>("jobs", () => {
    let query = supabase
      .from("ai_generation_jobs")
      .select(JOB_COLUMNS)
      .eq("company_id", companyId)
      .eq("status", "FAILED");
    if (cursor) {
      // Rows strictly after the cursor in (updated_at DESC, id DESC) order.
      query = query.or(`updated_at.lt."${cursor.updatedAt}",and(updated_at.eq."${cursor.updatedAt}",id.lt."${cursor.id}")`);
    }
    return query
      .order("updated_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit + 1) as unknown as PromiseLike<QueryResult<JobRow>>;
  });

  const hasMore = jobRows.length > limit;
  // Defence in depth: only well-formed FAILED rows of the verified company are ever returned.
  const page = jobRows.slice(0, limit).filter((row) =>
    row.company_id === companyId && row.status === "FAILED" && isUuid(row.id) && isTimestamp(row.updated_at) && isTimestamp(row.created_at),
  );
  if (page.length === 0) {
    return { jobs: [], pagination: { limit, nextCursor: null } };
  }

  const jobIds = page.map((row) => row.id as string);
  const policyIds = [...new Set(page.map((row) => row.policy_id).filter(isUuid))];
  const documentIds = [...new Set(page.map((row) => row.policy_document_id).filter(isUuid))];

  const [policies, documents, auditEvents] = await Promise.all([
    policyIds.length === 0 ? Promise.resolve([] as NamedRow[]) : settle<NamedRow>("policies", () =>
      supabase.from("policies").select("id, company_id, title").eq("company_id", companyId).in("id", policyIds) as unknown as PromiseLike<QueryResult<NamedRow>>,
    ),
    documentIds.length === 0 ? Promise.resolve([] as NamedRow[]) : settle<NamedRow>("documents", () =>
      supabase.from("policy_documents").select("id, company_id, file_name").eq("company_id", companyId).in("id", documentIds) as unknown as PromiseLike<QueryResult<NamedRow>>,
    ),
    settle<AuditRow>("audit", () =>
      supabase
        .from("audit_logs")
        .select("entity_id, company_id, metadata, created_at")
        .eq("company_id", companyId)
        .eq("entity_type", AI_GENERATION_AUDIT_ENTITY_TYPE)
        .eq("action", AI_GENERATION_FAILED_AUDIT_ACTION)
        .in("entity_id", jobIds)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(jobIds.length * AUDIT_EVENTS_PER_JOB) as unknown as PromiseLike<QueryResult<AuditRow>>,
    ),
  ]);

  const titles = new Map(policies.filter((row) => row.company_id === companyId && isUuid(row.id)).map((row) => [row.id as string, typeof row.title === "string" ? row.title : null]));
  const fileNames = new Map(documents.filter((row) => row.company_id === companyId && isUuid(row.id)).map((row) => [row.id as string, typeof row.file_name === "string" ? row.file_name : null]));
  // Newest first, so the first event seen for a job is its latest.
  const latestEvent = new Map<string, AuditRow>();
  for (const event of auditEvents) {
    if (event.company_id !== companyId || !isUuid(event.entity_id)) continue;
    if (!latestEvent.has(event.entity_id)) latestEvent.set(event.entity_id, event);
  }

  const jobs: FailedJobView[] = page.map((row) => {
    const id = row.id as string;
    const policyId = isUuid(row.policy_id) ? row.policy_id : null;
    const documentId = isUuid(row.policy_document_id) ? row.policy_document_id : null;
    const event = latestEvent.get(id);
    return {
      id,
      status: "FAILED",
      policyId,
      policyTitle: policyId ? titles.get(policyId) ?? null : null,
      documentId,
      documentFileName: documentId ? fileNames.get(documentId) ?? null : null,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
      attemptCount: boundedCount(row.attempt_count),
      lastMessage: oneOf(row.last_message, FAILED_JOB_MESSAGES),
      diagnostics: event ? failureDiagnosticsFromMetadata(event.metadata) : NOT_RECORDED,
    };
  });

  // The next cursor comes from the last row actually returned, never from the request.
  const last = jobs[jobs.length - 1];
  return {
    jobs,
    pagination: { limit, nextCursor: hasMore ? encodeFailedJobsCursor({ updatedAt: last.updatedAt, id: last.id }) : null },
  };
}
