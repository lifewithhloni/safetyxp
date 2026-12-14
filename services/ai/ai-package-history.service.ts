import { createServerSupabaseClient } from "@/lib/supabase/server";
import { normaliseUuid } from "@/services/ai/ai-package-read.service";
import { reviewerDisplayName } from "@/services/ai/ai-package-list.service";
import {
  PACKAGE_DECISION_ACTIONS,
  PACKAGE_DECISION_EVENT_COLUMNS,
  PACKAGE_REVIEW_AUDIT_ENTITY_TYPE,
  validatePackageDecisionEvent,
} from "@/services/ai/package-decision-events";

/**
 * Phase 10 Stage R10.3-2B: the read-only package decision history behind
 * GET /api/ai/packages/[jobId]/history.
 *
 * Returns, oldest first, the atomic package review events migration 038 recorded for one job of the
 * verified administrator's company (audit_logs entity_type 'ai_generation_package'). Legacy per-row
 * review events (entity_type 'generated_content', ai-review.service.ts) are a different history and are
 * never read here.
 *
 * Every read goes through the administrator's own RLS session; the service role is never used. The job
 * is read first, filtered by id and the verified company id; a job that is missing or belongs to another
 * company is "not_found" (the route answers 404 for both) and no audit row is read. Only allowlisted
 * metadata keys are selected (PostgREST JSON paths), never the pins, hashes, content ids, request or
 * the rest of the metadata. Events whose fields do not agree with migration 038's shape are omitted and
 * counted, never repaired or echoed. Since R10.3-2B.2 validity is decided by the same pure function the
 * package list uses (validatePackageDecisionEvent, package-decision-events.ts).
 */

export const PACKAGE_HISTORY_MAX_EVENTS = 50;

/** The shared allowlisted decision-event columns (package-decision-events.ts). */
export const HISTORY_EVENT_COLUMNS = PACKAGE_DECISION_EVENT_COLUMNS;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type PackageHistoryReadErrorStage = "context" | "job" | "audit" | "reviewers";

/** A read failed (route: 500). Fixed message; no underlying error is attached, not even as a cause. */
export class PackageHistoryReadError extends Error {
  constructor(readonly stage: PackageHistoryReadErrorStage) {
    super(`AI package history read failed (${stage}).`);
    this.name = "PackageHistoryReadError";
  }
}

export type PackageHistoryEvent = Readonly<{
  decision: "approved" | "rejected";
  fromStatus: "UNDER_REVIEW";
  toStatus: "APPROVED" | "REJECTED";
  decidedAt: string;
  reviewerName: string | null;
  /** The reviewer's trimmed reason for a rejection; null for an approval. */
  rejectionReason: string | null;
  /** Whether the approval acknowledged grounding warnings (always false for a rejection). */
  groundingAcknowledged: boolean;
  /** Grounding warnings the package carried when decided, or null when not recorded. */
  groundingWarningCount: number | null;
}>;

export type PackageHistory = Readonly<{
  jobId: string;
  events: readonly PackageHistoryEvent[];
  /** Package events present but not well formed, so not shown. */
  omittedEventCount: number;
  /** True when more than PACKAGE_HISTORY_MAX_EVENTS events exist (the oldest are shown). */
  truncated: boolean;
}>;

export type PackageHistoryResult = { kind: "not_found" } | { kind: "found"; history: PackageHistory };

type Row = Record<string, unknown>;
type QueryResult<T> = { data: T[] | null; error: unknown };

async function settle(stage: PackageHistoryReadErrorStage, query: () => PromiseLike<QueryResult<Row>>): Promise<Row[]> {
  let result: QueryResult<Row>;
  try {
    result = await query();
  } catch {
    throw new PackageHistoryReadError(stage);
  }
  if (!result || result.error || !Array.isArray(result.data)) throw new PackageHistoryReadError(stage);
  return result.data;
}

const isUuid = (value: unknown): value is string => typeof value === "string" && UUID_PATTERN.test(value);

/** One event projected to the history's allowlisted fields, or null when the shared validator rejects it. */
export function projectHistoryEvent(event: Row, jobId: string, companyId: string, names: ReadonlyMap<string, string | null>): PackageHistoryEvent | null {
  const valid = validatePackageDecisionEvent(event, { jobId, companyId });
  if (!valid) return null;
  return {
    decision: valid.decision,
    fromStatus: valid.fromStatus,
    toStatus: valid.toStatus,
    decidedAt: valid.decidedAt,
    reviewerName: valid.reviewerId ? names.get(valid.reviewerId) ?? null : null,
    rejectionReason: valid.rejectionReason,
    groundingAcknowledged: valid.groundingAcknowledged,
    groundingWarningCount: valid.groundingWarningCount,
  };
}

/**
 * The package decision history of one job of the verified company. `verifiedCompanyId` must come from
 * the authenticated profile. A malformed id is "not_found" before any database access.
 */
export async function readAiPackageHistory(input: { jobId: unknown; verifiedCompanyId: string }): Promise<PackageHistoryResult> {
  const jobId = normaliseUuid(input.jobId);
  if (!jobId) return { kind: "not_found" };
  const companyId = input.verifiedCompanyId;
  if (!isUuid(companyId)) throw new PackageHistoryReadError("context");

  let supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>;
  try {
    supabase = await createServerSupabaseClient();
  } catch {
    throw new PackageHistoryReadError("context");
  }

  const jobs = await settle("job", () =>
    supabase.from("ai_generation_jobs").select("id, company_id").eq("id", jobId).eq("company_id", companyId).limit(1) as unknown as PromiseLike<QueryResult<Row>>);
  const job = jobs[0];
  if (!job || job.id !== jobId || job.company_id !== companyId) return { kind: "not_found" };

  const events = await settle("audit", () =>
    supabase.from("audit_logs").select(HISTORY_EVENT_COLUMNS)
      .eq("company_id", companyId)
      .eq("entity_type", PACKAGE_REVIEW_AUDIT_ENTITY_TYPE)
      .eq("entity_id", jobId)
      .in("action", [...PACKAGE_DECISION_ACTIONS])
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(PACKAGE_HISTORY_MAX_EVENTS + 1) as unknown as PromiseLike<QueryResult<Row>>);
  const truncated = events.length > PACKAGE_HISTORY_MAX_EVENTS;
  const shown = events.slice(0, PACKAGE_HISTORY_MAX_EVENTS);

  const reviewerIds = [...new Set(shown.map((event) => event.user_id).filter(isUuid))];
  const reviewers = reviewerIds.length === 0 ? [] : await settle("reviewers", () =>
    supabase.from("profiles").select("id, company_id, first_name, last_name").eq("company_id", companyId).in("id", reviewerIds) as unknown as PromiseLike<QueryResult<Row>>);
  const names = new Map(reviewers.filter((row) => row.company_id === companyId && isUuid(row.id)).map((row) => [row.id as string, reviewerDisplayName(row)]));

  const projected = shown.map((event) => projectHistoryEvent(event, jobId, companyId, names));
  const valid = projected.filter((event): event is PackageHistoryEvent => event !== null);
  return {
    kind: "found",
    history: { jobId, events: valid, omittedEventCount: projected.length - valid.length, truncated },
  };
}
