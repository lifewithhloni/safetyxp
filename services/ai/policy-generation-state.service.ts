import { createServerSupabaseClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";

/**
 * Phase 10 Stage R10.3-2C.5: the read-only AI generation state of each document of one policy, for
 * the administrator policy page's generation controls. It never writes, never calls the generation
 * route, the worker or a provider, and returns only a classification and a job id per document.
 *
 * Reads, in order (the R10.1/R10.3 read-service pattern):
 *   1. Through the administrator's own RLS session, filtered by the verified company id: the policy,
 *      then the requested documents of that policy. Nothing else is read unless the policy is found,
 *      and only documents that belong to it are classified.
 *   2. Per document, through the same RLS session and filtered by company, policy AND document
 *      (columns granted to authenticated users by migration 015 only):
 *        a. an EXHAUSTIVE existence check for an APPROVED or PUBLISHED job (status filter + limit 1:
 *           "is there any", never "is the latest one");
 *        b. the active job(s): the statuses the one-active-job-per-document unique index covers and
 *           the generation route reuses (ai-job.service.ts ACTIVE_JOB_STATUSES); limit 2, so a second
 *           active job is detected as an inconsistency instead of being hidden;
 *        c. the newest finished-but-not-approved job (REJECTED, FAILED, CANCELLED).
 *   3. Only for the QUEUED active jobs found in step 2: generation_requested_at through the service
 *      role (authenticated users hold no SELECT on it, migration 015), filtered by exactly those job
 *      ids AND the company id. It is never used to find jobs.
 *
 * Precedence (first match wins): any APPROVED/PUBLISHED job → APPROVED_OR_PUBLISHED (never offered
 * a new generation); else the active job → HELD / REQUESTED / IN_PROGRESS / READY_FOR_REVIEW; else the
 * newest finished job → REJECTED / FAILED / CANCELLED; else NO_JOB. Anything inconsistent (two active
 * jobs, an unknown status, a row outside the filters, a missing queue row) → INCONSISTENT, which offers
 * no generation action, and is reported without any data.
 *
 * Coverage: the three status groups together are exactly the ten values ai_generation_jobs_status_check
 * allows (migration 017), so no job of a document can fall outside every read and look like NO_JOB.
 */

export const DOCUMENT_GENERATION_STATES = Object.freeze([
  "NO_JOB", "HELD", "REQUESTED", "IN_PROGRESS", "READY_FOR_REVIEW", "REJECTED", "FAILED", "CANCELLED", "APPROVED_OR_PUBLISHED", "INCONSISTENT",
] as const);
export type DocumentGenerationStateKind = (typeof DOCUMENT_GENERATION_STATES)[number];

export type DocumentGenerationState = Readonly<{
  documentId: string;
  state: DocumentGenerationStateKind;
  /** The job the state refers to (for a review link); null for NO_JOB and INCONSISTENT. */
  jobId: string | null;
}>;

export type PolicyGenerationStatesResult =
  | Readonly<{ kind: "found"; documents: readonly DocumentGenerationState[] }>
  | Readonly<{ kind: "not_found" }>;

export type PolicyGenerationStateReadErrorStage = "context" | "policy" | "documents" | "approved" | "active" | "finished" | "queue";

/** A read failed. Fixed message; no underlying error is attached, not even as a cause. */
export class PolicyGenerationStateReadError extends Error {
  constructor(readonly stage: PolicyGenerationStateReadErrorStage) {
    super(`Policy generation state read failed (${stage}).`);
    this.name = "PolicyGenerationStateReadError";
  }
}

/** The active statuses of the generation route's reuse rule (ai-job.service.ts ACTIVE_JOB_STATUSES). */
export const ACTIVE_GENERATION_STATUSES = Object.freeze(["QUEUED", "ANALYZING", "GENERATING", "VALIDATING", "READY_FOR_REVIEW"] as const);
export const APPROVED_GENERATION_STATUSES = Object.freeze(["APPROVED", "PUBLISHED"] as const);
export const FINISHED_GENERATION_STATUSES = Object.freeze(["REJECTED", "FAILED", "CANCELLED"] as const);

/** At most this many documents are classified per call (a policy has few documents). */
export const MAX_DOCUMENTS_PER_POLICY = 50;
const READ_CONCURRENCY = 4;
const JOB_COLUMNS = "id, company_id, policy_id, policy_document_id, status, created_at";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Row = Record<string, unknown>;
type QueryResult = { data: Row[] | null; error: unknown };

const isUuid = (value: unknown): value is string => typeof value === "string" && UUID_PATTERN.test(value);

async function settle(stage: PolicyGenerationStateReadErrorStage, query: () => PromiseLike<QueryResult>): Promise<Row[]> {
  let result: QueryResult;
  try {
    result = await query();
  } catch {
    throw new PolicyGenerationStateReadError(stage);
  }
  if (!result || result.error || !Array.isArray(result.data)) throw new PolicyGenerationStateReadError(stage);
  return result.data;
}

async function mapBounded<T, R>(items: readonly T[], task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, items.length) }, worker));
  return results;
}

function reportInconsistency(reason: string) {
  try {
    // A fresh error: no id, status value or row content enters the report.
    reportServerError(new Error("Policy generation state inconsistent."), { component: "ai", operation: "policy_generation_state", error_code: reason });
  } catch {
    // Reporting must never change the result.
  }
}

/**
 * The generation state of each requested document of one policy of the verified company.
 * `verifiedCompanyId` must come from the authenticated profile. Document ids that are malformed or do
 * not belong to the policy are not classified (they are absent from the result).
 */
export async function readPolicyGenerationStates(input: {
  verifiedCompanyId: string;
  policyId: string;
  documentIds: readonly string[];
}): Promise<PolicyGenerationStatesResult> {
  const companyId = input.verifiedCompanyId;
  const policyId = typeof input.policyId === "string" ? input.policyId.toLowerCase() : null;
  if (!isUuid(companyId)) throw new PolicyGenerationStateReadError("context");
  if (!isUuid(policyId)) return { kind: "not_found" };
  const requested = [...new Set((input.documentIds ?? []).map((id) => (typeof id === "string" ? id.toLowerCase() : id)).filter(isUuid))].slice(0, MAX_DOCUMENTS_PER_POLICY);

  let supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>;
  try {
    supabase = await createServerSupabaseClient();
  } catch {
    throw new PolicyGenerationStateReadError("context");
  }

  // 1. The policy and its documents, RLS-scoped and company-filtered.
  const policies = await settle("policy", () =>
    supabase.from("policies").select("id, company_id").eq("id", policyId).eq("company_id", companyId).limit(1) as unknown as PromiseLike<QueryResult>);
  if (!policies.some((row) => row.id === policyId && row.company_id === companyId)) return { kind: "not_found" };
  if (requested.length === 0) return { kind: "found", documents: [] };

  const documentRows = await settle("documents", () =>
    supabase.from("policy_documents").select("id, company_id, policy_id").eq("company_id", companyId).eq("policy_id", policyId).in("id", requested) as unknown as PromiseLike<QueryResult>);
  const owned = new Set(documentRows.filter((row) => row.company_id === companyId && row.policy_id === policyId && isUuid(row.id)).map((row) => row.id as string));
  const documentIds = requested.filter((id) => owned.has(id));

  // 2. Per document, three RLS reads, each filtered by company, policy and document.
  const jobsQuery = (documentId: string, statuses: readonly string[]) =>
    supabase.from("ai_generation_jobs").select(JOB_COLUMNS)
      .eq("company_id", companyId).eq("policy_id", policyId).eq("policy_document_id", documentId)
      .in("status", [...statuses])
      .order("created_at", { ascending: false }).order("id", { ascending: false });

  const perDocument = await mapBounded(documentIds, async (documentId) => {
    const [approved, active, finished] = await Promise.all([
      settle("approved", () => jobsQuery(documentId, APPROVED_GENERATION_STATUSES).limit(1) as unknown as PromiseLike<QueryResult>),
      settle("active", () => jobsQuery(documentId, ACTIVE_GENERATION_STATUSES).limit(2) as unknown as PromiseLike<QueryResult>),
      settle("finished", () => jobsQuery(documentId, FINISHED_GENERATION_STATUSES).limit(1) as unknown as PromiseLike<QueryResult>),
    ]);
    return { documentId, approved, active, finished };
  });

  // Defence in depth: every row must match the filters it was read with.
  const belongs = (row: Row, documentId: string, statuses: readonly string[]) =>
    isUuid(row.id) && row.company_id === companyId && row.policy_id === policyId && row.policy_document_id === documentId && statuses.includes(String(row.status));

  // 3. generation_requested_at only for the QUEUED active jobs found above.
  const queuedIds = perDocument.flatMap(({ documentId, active }) =>
    active.length === 1 && belongs(active[0], documentId, ACTIVE_GENERATION_STATUSES) && active[0].status === "QUEUED" ? [active[0].id as string] : []);
  const queueRows = queuedIds.length === 0 ? [] : await settle("queue", () =>
    supabaseAdmin.from("ai_generation_jobs").select("id, company_id, generation_requested_at").eq("company_id", companyId).in("id", queuedIds) as unknown as PromiseLike<QueryResult>);
  const requestedAt = new Map(queueRows.filter((row) => row.company_id === companyId && queuedIds.includes(String(row.id))).map((row) => [row.id as string, row.generation_requested_at]));

  const documents = perDocument.map(({ documentId, approved, active, finished }): DocumentGenerationState => {
    const inconsistent = (reason: string): DocumentGenerationState => {
      reportInconsistency(reason);
      return { documentId, state: "INCONSISTENT", jobId: null };
    };
    if (!approved.every((row) => belongs(row, documentId, APPROVED_GENERATION_STATUSES))) return inconsistent("approved_row_mismatch");
    if (!active.every((row) => belongs(row, documentId, ACTIVE_GENERATION_STATUSES))) return inconsistent("active_row_mismatch");
    if (!finished.every((row) => belongs(row, documentId, FINISHED_GENERATION_STATUSES))) return inconsistent("finished_row_mismatch");

    // An approved or published package always wins: no new generation is ever offered beside it.
    if (approved.length > 0) return { documentId, state: "APPROVED_OR_PUBLISHED", jobId: approved[0].id as string };

    if (active.length > 1) return inconsistent("multiple_active_jobs");
    if (active.length === 1) {
      const job = active[0];
      const jobId = job.id as string;
      switch (job.status) {
        case "QUEUED": {
          if (!requestedAt.has(jobId)) return inconsistent("queue_row_missing");
          const value = requestedAt.get(jobId);
          if (value === null || value === undefined) return { documentId, state: "HELD", jobId };
          return typeof value === "string" && Number.isFinite(Date.parse(value)) ? { documentId, state: "REQUESTED", jobId } : inconsistent("queue_value_invalid");
        }
        case "ANALYZING":
        case "GENERATING":
        case "VALIDATING":
          return { documentId, state: "IN_PROGRESS", jobId };
        case "READY_FOR_REVIEW":
          return { documentId, state: "READY_FOR_REVIEW", jobId };
        default:
          return inconsistent("active_status_unknown");
      }
    }

    if (finished.length === 1) {
      const job = finished[0];
      const state = job.status === "REJECTED" ? "REJECTED" : job.status === "FAILED" ? "FAILED" : "CANCELLED";
      return { documentId, state, jobId: job.id as string };
    }
    return { documentId, state: "NO_JOB", jobId: null };
  });

  return { kind: "found", documents };
}
