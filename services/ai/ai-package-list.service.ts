import { createServerSupabaseClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { PACKAGE_CONTENT_TYPES, isPackageContentType } from "@/services/ai/package-review-eligibility";
import {
  PACKAGE_DECISION_ACTIONS,
  PACKAGE_DECISION_EVENT_COLUMNS,
  PACKAGE_DECISION_EVENTS,
  PACKAGE_REVIEW_AUDIT_ENTITY_TYPE,
  decisionForJobStatus,
  selectLatestDecision,
} from "@/services/ai/package-decision-events";

/**
 * Phase 10 Stage R10.3-2B: the read-only package list behind GET /api/ai/packages.
 *
 * Lists the verified administrator's company's AI generation jobs in one of three views:
 *   review       READY_FOR_REVIEW
 *   in_progress  QUEUED, ANALYZING, GENERATING, VALIDATING (QUEUED jobs say whether they are held,
 *                i.e. created by upload or extraction retry and waiting for a generation request, or
 *                requested)
 *   decided      APPROVED, REJECTED, PUBLISHED
 * FAILED jobs stay with GET /api/ai/jobs (unchanged). CANCELLED jobs (legacy interrupted work, migration
 * 017) are in no view.
 *
 * Order of reads (as the R10.1B/R10.1C read services):
 *   1. The jobs, through the administrator's own RLS session, filtered by the verified company id.
 *      Nothing else is read unless this succeeds, so the service role never learns whether another
 *      company's jobs exist.
 *   2. Only for the page's QUEUED jobs: generation_requested_at through the service role (authenticated
 *      users hold no SELECT on it, migration 015/017), filtered by those job ids AND the company id.
 *   3. Through the RLS session: policy titles, document file names, the page's generated_content rows
 *      (content_type and status only, never content), the package decision events of the page's
 *      APPROVED / PUBLISHED / REJECTED jobs (allowlisted metadata keys only, never the rest of the audit
 *      metadata) and the reviewers' names.
 *
 * Latest decision (R10.3-2B.2): only a job whose status carries a final decision (APPROVED, PUBLISHED:
 * approved; REJECTED: rejected) can show one. For each such job, one bounded read returns its newest
 * PACKAGE_DECISION_EVENTS_PER_JOB decision-action events (created_at DESC, id DESC); the shared
 * validator (package-decision-events.ts) skips malformed events and the newest valid event is shown only
 * if it agrees with the job's status. Reads are per job, so no job's events can crowd out another's: at
 * most PACKAGE_LIST_MAX_LIMIT reads of at most PACKAGE_DECISION_EVENTS_PER_JOB rows per page, run
 * PACKAGE_DECISION_READ_CONCURRENCY at a time. Views without such jobs (review, in_progress) read none.
 * Read-only: no insert, update, delete, upsert or RPC. Every response field is allowlisted below.
 *
 * Pagination: keyset on (created_at DESC, id DESC). created_at never changes, so pages do not shift
 * while jobs change status; a job that changes status between pages simply leaves (or enters) the view.
 */

export const PACKAGE_LIST_VIEWS = Object.freeze({
  review: Object.freeze(["READY_FOR_REVIEW"]),
  in_progress: Object.freeze(["QUEUED", "ANALYZING", "GENERATING", "VALIDATING"]),
  decided: Object.freeze(["APPROVED", "REJECTED", "PUBLISHED"]),
} as const);

export type PackageListView = keyof typeof PACKAGE_LIST_VIEWS;
export type PackageListJobStatus = (typeof PACKAGE_LIST_VIEWS)[PackageListView][number];

export const PACKAGE_LIST_DEFAULT_LIMIT = 20;
export const PACKAGE_LIST_MAX_LIMIT = 50;
/** Re-exported for existing importers; defined once in package-decision-events.ts. */
export { PACKAGE_DECISION_EVENTS, PACKAGE_REVIEW_AUDIT_ENTITY_TYPE };

/**
 * Decision events read per decided job, newest first. Migration 038 writes one per job; the margin lets a
 * valid decision survive a few newer malformed rows. Past it the job shows no decision (fails closed).
 */
export const PACKAGE_DECISION_EVENTS_PER_JOB = 10;
/** Per-job decision reads in flight at once. */
export const PACKAGE_DECISION_READ_CONCURRENCY = 8;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** PostgREST's timestamptz rendering, e.g. 2026-11-16T08:00:00.123456+00:00 (microseconds kept). */
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
const CURSOR_VERSION = 1;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type PackageListInputErrorCode = "invalid_view" | "invalid_limit" | "invalid_cursor" | "invalid_query";

const INPUT_MESSAGES: Readonly<Record<PackageListInputErrorCode, string>> = Object.freeze({
  invalid_view: "Invalid view.",
  invalid_limit: "Invalid limit.",
  invalid_cursor: "Invalid cursor.",
  invalid_query: "Invalid query parameters.",
});

/** The caller's input is invalid (route: 400). Fixed message, no input echoed. */
export class PackageListInputError extends Error {
  constructor(readonly code: PackageListInputErrorCode) {
    super(INPUT_MESSAGES[code]);
    this.name = "PackageListInputError";
  }
}

export type PackageListReadErrorStage = "context" | "jobs" | "queue" | "policies" | "documents" | "content" | "audit" | "reviewers";

/** A read failed (route: 500). Fixed message; no underlying error is attached, not even as a cause. */
export class PackageListReadError extends Error {
  constructor(readonly stage: PackageListReadErrorStage) {
    super(`AI package list read failed (${stage}).`);
    this.name = "PackageListReadError";
  }
}

// ---------------------------------------------------------------------------
// Cursor and query
// ---------------------------------------------------------------------------

export type PackageListCursor = Readonly<{ createdAt: string; id: string }>;

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && TIMESTAMP_PATTERN.test(value) && Number.isFinite(Date.parse(value));
}
function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/** The opaque cursor: base64url of {"v":1,"c":created_at,"i":id}, with the timestamp kept verbatim. */
export function encodePackageListCursor(cursor: PackageListCursor): string {
  return Buffer.from(JSON.stringify({ v: CURSOR_VERSION, c: cursor.createdAt, i: cursor.id }), "utf8").toString("base64url");
}

/** Strictly decodes a cursor; anything malformed throws PackageListInputError("invalid_cursor"). */
export function decodePackageListCursor(value: string): PackageListCursor {
  const invalid = () => new PackageListInputError("invalid_cursor");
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
  if (keys.length !== 3 || keys[0] !== "c" || keys[1] !== "i" || keys[2] !== "v") throw invalid();
  if (record.v !== CURSOR_VERSION || !isTimestamp(record.c) || !isUuid(record.i)) throw invalid();
  return Object.freeze({ createdAt: record.c, id: record.i });
}

const ALLOWED_QUERY_PARAMETERS = new Set(["view", "limit", "cursor"]);

/**
 * Parses the request's query string strictly: only `view` (default review), `limit` and `cursor`,
 * each at most once. Any other parameter (for example a company id) is refused rather than ignored.
 */
export function parsePackageListQuery(params: URLSearchParams): { view: PackageListView; limit: number; cursor: string | null } {
  const names = [...params.keys()];
  if (names.some((name) => !ALLOWED_QUERY_PARAMETERS.has(name))) throw new PackageListInputError("invalid_query");
  if (["view", "limit", "cursor"].some((name) => params.getAll(name).length > 1)) throw new PackageListInputError("invalid_query");

  const rawView = params.get("view");
  let view: PackageListView = "review";
  if (rawView !== null) {
    if (!Object.hasOwn(PACKAGE_LIST_VIEWS, rawView)) throw new PackageListInputError("invalid_view");
    view = rawView as PackageListView;
  }
  const rawLimit = params.get("limit");
  let limit = PACKAGE_LIST_DEFAULT_LIMIT;
  if (rawLimit !== null) {
    if (!/^[1-9]\d{0,2}$/.test(rawLimit)) throw new PackageListInputError("invalid_limit");
    limit = Number(rawLimit);
  }
  return { view, limit, cursor: params.get("cursor") };
}

// ---------------------------------------------------------------------------
// Response contract
// ---------------------------------------------------------------------------

export type PackageListDecision = Readonly<{
  decision: "approved" | "rejected";
  fromStatus: "UNDER_REVIEW";
  toStatus: "APPROVED" | "REJECTED";
  decidedAt: string;
  reviewerName: string | null;
}>;

export type PackageListItem = Readonly<{
  jobId: string;
  status: PackageListJobStatus;
  /** For QUEUED jobs: "held" until generation is requested, then "requested". Null for other statuses. */
  queueState: "held" | "requested" | null;
  policyId: string | null;
  policyTitle: string | null;
  documentId: string | null;
  documentFileName: string | null;
  createdAt: string;
  updatedAt: string;
  content: Readonly<{
    /** Linked generated_content rows (any type). */
    rowCount: number;
    /** Distinct canonical package types present (0-9). */
    canonicalTypeCount: number;
    /** Exactly the nine canonical types once each, and nothing else. */
    complete: boolean;
  }>;
  /** The latest package review decision (migration 038), or null. */
  latestDecision: PackageListDecision | null;
}>;

export type PackageListPage = Readonly<{
  view: PackageListView;
  packages: readonly PackageListItem[];
  pagination: Readonly<{ limit: number; nextCursor: string | null }>;
}>;

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type QueryResult<T> = { data: T[] | null; error: unknown };

/** Columns readable by authenticated administrators (migration 015's column grant). */
const JOB_COLUMNS = "id, company_id, policy_id, policy_document_id, status, created_at, updated_at";
/** The only job column ever read with the service role here. */
export const JOB_QUEUE_COLUMNS = "id, company_id, generation_requested_at";
export const DECISION_EVENT_COLUMNS = PACKAGE_DECISION_EVENT_COLUMNS;

async function settle(stage: PackageListReadErrorStage, query: () => PromiseLike<QueryResult<Row>>): Promise<Row[]> {
  let result: QueryResult<Row>;
  try {
    result = await query();
  } catch {
    throw new PackageListReadError(stage);
  }
  if (!result || result.error || !Array.isArray(result.data)) throw new PackageListReadError(stage);
  return result.data;
}

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** A display name from a profile row, or null. */
export function reviewerDisplayName(row: Row | undefined): string | null {
  if (!row) return null;
  const name = [str(row.first_name), str(row.last_name)].filter((part): part is string => Boolean(part && part.trim())).map((part) => part.trim()).join(" ");
  return name || null;
}

/** Runs `task` over `items` with at most `concurrency` in flight; rejects on the first failure. */
async function mapBounded<T, R>(items: readonly T[], concurrency: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

/**
 * One page of the verified company's packages in one view. `verifiedCompanyId` must come from the
 * authenticated profile. Throws PackageListInputError for bad input and PackageListReadError for read
 * failures.
 */
export async function readAiPackageList(input: {
  verifiedCompanyId: string;
  view?: PackageListView;
  limit?: number;
  cursor?: string | null;
}): Promise<PackageListPage> {
  const companyId = input.verifiedCompanyId;
  if (!isUuid(companyId)) throw new PackageListReadError("context");
  const view = input.view ?? "review";
  if (!Object.hasOwn(PACKAGE_LIST_VIEWS, view)) throw new PackageListInputError("invalid_view");
  const statuses: readonly string[] = PACKAGE_LIST_VIEWS[view];
  const limit = input.limit ?? PACKAGE_LIST_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > PACKAGE_LIST_MAX_LIMIT) throw new PackageListInputError("invalid_limit");
  // Decoded and validated before any query exists; only the validated values reach the filter.
  const cursor = input.cursor === undefined || input.cursor === null ? null : decodePackageListCursor(input.cursor);

  let supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>;
  try {
    supabase = await createServerSupabaseClient();
  } catch {
    throw new PackageListReadError("context");
  }

  // 1. RLS-authorised job read.
  const jobRows = await settle("jobs", () => {
    let query = supabase.from("ai_generation_jobs").select(JOB_COLUMNS).eq("company_id", companyId).in("status", [...statuses]);
    if (cursor) {
      // Rows strictly after the cursor in (created_at DESC, id DESC) order.
      query = query.or(`created_at.lt."${cursor.createdAt}",and(created_at.eq."${cursor.createdAt}",id.lt."${cursor.id}")`);
    }
    return query.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit + 1) as unknown as PromiseLike<QueryResult<Row>>;
  });

  const hasMore = jobRows.length > limit;
  const pageRows = jobRows.slice(0, limit);
  // Defence in depth: only well-formed rows of the verified company in this view are ever returned.
  const page = pageRows.filter((row) => row.company_id === companyId && statuses.includes(String(row.status)) && isUuid(row.id)
    && isTimestamp(row.created_at) && isTimestamp(row.updated_at));
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last && isTimestamp(last.created_at) && isUuid(last.id)
    ? encodePackageListCursor({ createdAt: last.created_at, id: last.id })
    : null;
  if (page.length === 0) return { view, packages: [], pagination: { limit, nextCursor } };

  const jobIds = page.map((row) => row.id as string);
  const queuedIds = page.filter((row) => row.status === "QUEUED").map((row) => row.id as string);
  const policyIds = [...new Set(page.map((row) => row.policy_id).filter(isUuid))];
  const documentIds = [...new Set(page.map((row) => row.policy_document_id).filter(isUuid))];

  // 2 + 3. Only now, all filtered by the authorised page's ids and the company id.
  const decidedJobs = page.filter((row) => decisionForJobStatus(row.status) !== null);
  const [queueRows, policies, documents, contentRows, eventsByJob] = await Promise.all([
    queuedIds.length === 0 ? Promise.resolve([] as Row[]) : settle("queue", () =>
      supabaseAdmin.from("ai_generation_jobs").select(JOB_QUEUE_COLUMNS).eq("company_id", companyId).in("id", queuedIds) as unknown as PromiseLike<QueryResult<Row>>),
    policyIds.length === 0 ? Promise.resolve([] as Row[]) : settle("policies", () =>
      supabase.from("policies").select("id, company_id, title").eq("company_id", companyId).in("id", policyIds) as unknown as PromiseLike<QueryResult<Row>>),
    documentIds.length === 0 ? Promise.resolve([] as Row[]) : settle("documents", () =>
      supabase.from("policy_documents").select("id, company_id, file_name").eq("company_id", companyId).in("id", documentIds) as unknown as PromiseLike<QueryResult<Row>>),
    settle("content", () =>
      supabase.from("generated_content").select("job_id, company_id, content_type, status").eq("company_id", companyId).in("job_id", jobIds) as unknown as PromiseLike<QueryResult<Row>>),
    // One bounded read per decided job: no job's events can crowd out another's.
    mapBounded(decidedJobs, PACKAGE_DECISION_READ_CONCURRENCY, async (job) => {
      const jobId = job.id as string;
      const events = await settle("audit", () =>
        supabase.from("audit_logs").select(PACKAGE_DECISION_EVENT_COLUMNS)
          .eq("company_id", companyId)
          .eq("entity_type", PACKAGE_REVIEW_AUDIT_ENTITY_TYPE)
          .eq("entity_id", jobId)
          .in("action", [...PACKAGE_DECISION_ACTIONS])
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .limit(PACKAGE_DECISION_EVENTS_PER_JOB) as unknown as PromiseLike<QueryResult<Row>>);
      return [jobId, selectLatestDecision(events, { jobId, companyId, status: job.status })] as const;
    }),
  ]);
  const decisions = new Map(eventsByJob.filter(([, decision]) => decision !== null));

  const reviewerIds = [...new Set([...decisions.values()].map((decision) => decision!.reviewerId).filter(isUuid))];
  const reviewers = reviewerIds.length === 0 ? [] : await settle("reviewers", () =>
    supabase.from("profiles").select("id, company_id, first_name, last_name").eq("company_id", companyId).in("id", reviewerIds) as unknown as PromiseLike<QueryResult<Row>>);
  const names = new Map(reviewers.filter((row) => row.company_id === companyId && isUuid(row.id)).map((row) => [row.id as string, reviewerDisplayName(row)]));

  const requestedAt = new Map(queueRows.filter((row) => row.company_id === companyId && isUuid(row.id)).map((row) => [row.id as string, row.generation_requested_at]));
  const titles = new Map(policies.filter((row) => row.company_id === companyId && isUuid(row.id)).map((row) => [row.id as string, str(row.title)]));
  const fileNames = new Map(documents.filter((row) => row.company_id === companyId && isUuid(row.id)).map((row) => [row.id as string, str(row.file_name)]));

  const latest = new Map<string, PackageListDecision>();
  for (const [jobId, decision] of decisions) {
    if (!decision) continue;
    latest.set(jobId, {
      decision: decision.decision,
      fromStatus: decision.fromStatus,
      toStatus: decision.toStatus,
      decidedAt: decision.decidedAt,
      reviewerName: decision.reviewerId ? names.get(decision.reviewerId) ?? null : null,
    });
  }

  const packages: PackageListItem[] = page.map((row) => {
    const id = row.id as string;
    const rows = contentRows.filter((content) => content.job_id === id && content.company_id === companyId);
    const canonical = new Set(rows.map((content) => content.content_type).filter(isPackageContentType));
    const policyId = isUuid(row.policy_id) ? row.policy_id : null;
    const documentId = isUuid(row.policy_document_id) ? row.policy_document_id : null;
    let queueState: PackageListItem["queueState"] = null;
    if (row.status === "QUEUED") {
      if (!requestedAt.has(id)) throw new PackageListReadError("queue");
      queueState = requestedAt.get(id) === null || requestedAt.get(id) === undefined ? "held" : "requested";
    }
    return {
      jobId: id,
      status: row.status as PackageListJobStatus,
      queueState,
      policyId,
      policyTitle: policyId ? titles.get(policyId) ?? null : null,
      documentId,
      documentFileName: documentId ? fileNames.get(documentId) ?? null : null,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
      content: {
        rowCount: rows.length,
        canonicalTypeCount: canonical.size,
        complete: rows.length === PACKAGE_CONTENT_TYPES.length && canonical.size === PACKAGE_CONTENT_TYPES.length,
      },
      latestDecision: latest.get(id) ?? null,
    };
  });

  return { view, packages, pagination: { limit, nextCursor } };
}
