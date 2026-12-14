import { createHash } from "node:crypto";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import {
  GENERATION_SOURCE_COLUMNS,
  type GenerationSourceDocument,
} from "@/services/ai/generation-source-readiness.service";
import {
  PACKAGE_CONTENT_AUDIENCE,
  PACKAGE_CONTENT_TYPES,
  evaluatePackageReviewEligibility,
  type PackageClassification,
  type PackageContentAudience,
  type PackageContentRow,
  type PackageContentType,
  type PackageEligibilityReason,
  type PackageEligibilityResult,
  type RowProvenanceStatus,
  type SourceIntegrityStatus,
} from "@/services/ai/package-review-eligibility";
import { evaluatePackageReviewActions, type PackageReviewActions } from "@/services/ai/package-review-actions";

/**
 * Phase 8 Stage R10.1B: the read-only package read service behind GET /api/ai/packages/[jobId].
 *
 * Order of reads (decision K1, option A):
 *   1. The job, through the administrator's own RLS session, filtered by job id AND the verified
 *      company id. Nothing else is read unless this succeeds, so the service role is never used to
 *      learn whether another company's job exists.
 *   2. In parallel, once the job is authorised:
 *        - the job's two pin columns through the service role (filtered by job id AND company id;
 *          authenticated users hold no SELECT on them, migration 015/034);
 *        - the package rows, the policy and the source document through the RLS session.
 *      Package membership is decided by job_id (and company) only, never by provenance fields.
 *   3. The accepted R10.1A evaluator decides completeness, provenance, source integrity, grounding
 *      (R9.5) and review eligibility. Nothing is re-implemented here.
 *
 * Read-only: no insert, update, delete, upsert or RPC is ever issued. The response is built field by
 * field: extracted_text, storage paths, text hashes and the job pin never enter it. Extracted text is
 * read into server memory only so the evaluator's readiness check can recompute its hash.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOWERCASE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Stage R10.2-1: a syntactically valid UUID in its canonical lowercase form, or null. Validation is
 * not loosened (exactly 8-4-4-4-12 hex digits); only the letter case is normalised, so an uppercase
 * id from a URL compares equal to the lowercase id PostgreSQL returns.
 */
export function normaliseUuid(value: unknown): string | null {
  return typeof value === "string" && UUID_PATTERN.test(value) ? value.toLowerCase() : null;
}

/**
 * Stage R10.2-1: the package digest, SHA-256 (lowercase hex) of the UTF-8 string
 *
 *   <lowercase job uuid>\n
 *   summary:<content_sha256>\n ... grounding:<content_sha256>\n
 *
 * with one line per content type in PACKAGE_CONTENT_TYPES order (the production builder's order).
 * It identifies the exact nine immutable rows of one job; it never includes review status,
 * timestamps, reviewers, source text, excerpts, storage paths or the private source pin. Returns
 * null unless the job id is a lowercase UUID and every type has exactly one valid lowercase
 * SHA-256 hash (entries are matched by type, so their order does not matter).
 */
export function computePackageDigest(
  jobId: string,
  entries: ReadonlyArray<Readonly<{ contentType: string; contentSha256: string | null }>>,
): string | null {
  if (typeof jobId !== "string" || !LOWERCASE_UUID_PATTERN.test(jobId)) return null;
  if (!Array.isArray(entries) || entries.length !== PACKAGE_CONTENT_TYPES.length) return null;
  const lines: string[] = [];
  for (const type of PACKAGE_CONTENT_TYPES) {
    const ofType = entries.filter((entry) => entry.contentType === type);
    if (ofType.length !== 1) return null;
    const hash = ofType[0].contentSha256;
    if (typeof hash !== "string" || !SHA256_HEX_PATTERN.test(hash)) return null;
    lines.push(`${type}:${hash}\n`);
  }
  return createHash("sha256").update(`${jobId}\n${lines.join("")}`, "utf8").digest("hex");
}

/**
 * Stage R10.2-1 (decision M9): policy statuses that do not prevent approval. The database allows
 * exactly 'draft', 'active' and 'archived' (migration 001). Policies are created as 'draft' and no
 * application path activates them, so 'draft' must stay approvable; 'archived', a missing policy and
 * any unknown status fail closed.
 */
const APPROVABLE_POLICY_STATUSES: readonly string[] = Object.freeze(["draft", "active"]);

/** Only these job statuses can have generated content (complete_ai_generation_job, migration 016). */
export const POST_GENERATION_JOB_STATUSES: readonly string[] = Object.freeze(["READY_FOR_REVIEW", "APPROVED", "PUBLISHED", "REJECTED"]);

export const GROUNDING_NOTICE =
  "Grounding is an automated consistency check. It is not proof of factual accuracy and does not approve content.";

/** Columns readable by authenticated administrators (migration 015's column grant). */
const JOB_COLUMNS = "id, company_id, policy_id, policy_document_id, status, attempt_count, created_at, updated_at";
/** The only columns ever read with the service role. */
export const JOB_PIN_COLUMNS = "source_text_sha256, source_extraction_version";
const CONTENT_COLUMNS = "id, job_id, company_id, policy_id, source_document_id, content_type, status, content, content_sha256, created_at";
const POLICY_COLUMNS = "id, company_id, title, status";
/** The readiness columns (incl. extracted_text, server memory only) plus display metadata. Never storage_path. */
const DOCUMENT_COLUMNS = `${GENERATION_SOURCE_COLUMNS}, file_name, file_type, file_size, page_count`;

export type AiPackageReadErrorStage = "job" | "pin" | "content" | "policy" | "document";

/**
 * A database read failed. The message is fixed and no underlying error is attached (not even as a
 * cause), so nothing from Supabase can reach a response or an error report.
 */
export class AiPackageReadError extends Error {
  constructor(readonly stage: AiPackageReadErrorStage) {
    super(`AI package read failed (${stage}).`);
    this.name = "AiPackageReadError";
  }
}

// ---------------------------------------------------------------------------
// Response contract
// ---------------------------------------------------------------------------

export type AiPackageContentEntry =
  | Readonly<{
      state: "present";
      contentId: string;
      contentType: PackageContentType;
      status: string;
      contentSha256: string | null;
      createdAt: string | null;
      envelopeVersion: number | null;
      generatedAt: string | null;
      promptVersion: string | null;
      provenance: RowProvenanceStatus;
      audience: PackageContentAudience;
      /** Package-level review (R10): true only when the whole package is eligible. */
      reviewable: boolean;
      data: unknown;
    }>
  | Readonly<{ state: "missing"; contentType: PackageContentType; audience: PackageContentAudience }>
  /** More than one row of this type: no copy is chosen and no content is returned. */
  | Readonly<{
      state: "ambiguous";
      contentType: PackageContentType;
      audience: PackageContentAudience;
      copies: readonly Readonly<{ contentId: string; status: string; contentSha256: string | null; createdAt: string | null }>[];
    }>;

export type AiPackageGroundingIssue = Readonly<{ severity: "warning" | "error"; message: string }>;
export type AiPackageSourceReference = Readonly<{
  sourceDocumentId: string | null;
  sourceSection: string | null;
  sourcePage: number | null;
  sourceExcerpt: string | null;
  sourceReference: string | null;
}>;

export type AiPackageView = Readonly<{
  package: Readonly<{
    jobId: string;
    jobStatus: string;
    attemptCount: number | null;
    createdAt: string | null;
    updatedAt: string | null;
    /** "generated" when the job reached a post-generation status; otherwise no content is read. */
    state: "generated" | "not_generated";
    promptVersion: string | null;
    policy: Readonly<{ id: string; title: string; status: string | null }> | null;
    sourceDocument: Readonly<{
      id: string;
      fileName: string | null;
      fileType: string | null;
      fileSize: number | null;
      pageCount: number | null;
      processingStatus: string | null;
      extractionVersion: number | null;
    }> | null;
  }>;
  source: Readonly<{ status: SourceIntegrityStatus; code: string | null }>;
  completeness: Readonly<{
    complete: boolean;
    missingTypes: readonly PackageContentType[];
    duplicateTypes: readonly PackageContentType[];
    unexpectedTypes: readonly string[];
    /** Loaded rows that are not package content (wrong job or company, or an unexpected type). */
    excludedRowCount: number;
  }>;
  eligibility: Readonly<{
    classification: PackageClassification;
    eligible: boolean;
    reasons: readonly PackageEligibilityReason[];
    /**
     * R10.1 never approves or publishes. Deprecated since R10.3-2B and kept unchanged for compatibility:
     * read `actions` for whether approval or rejection is available.
     */
    approvalAvailable: false;
  }>;
  grounding: Readonly<{
    status: "evaluated" | "not_evaluated";
    contentId: string | null;
    grounded: boolean | null;
    decision: PackageEligibilityResult["grounding"]["decision"];
    warnings: readonly AiPackageGroundingIssue[];
    errors: readonly AiPackageGroundingIssue[];
    sourceReferences: readonly AiPackageSourceReference[];
    notice: string;
  }>;
  /** Null when the job has no generated content (in progress, FAILED, CANCELLED). */
  content: Readonly<Record<PackageContentType, AiPackageContentEntry>> | null;
  /**
   * Stage R10.2-1: identifies the exact nine rows (computePackageDigest); null unless the package has
   * exactly one member row with a valid hash per type and no excluded or unexpected rows. A digest
   * does not make a package reviewable: eligibility is decided only by `eligibility`.
   */
  packageDigest: string | null;
  /**
   * Stage R10.2-1: read-only metadata for a future approval request. `required` only when the unique
   * grounding row's R9.5 decision is eligible, has no reason at all and reports warnings; hard
   * blockers can never be acknowledged. No acknowledgement is recorded by reading a package.
   */
  groundingAcknowledgement: Readonly<{
    required: boolean;
    /** The grounding row's content hash when (and only when) acknowledgement is required. */
    groundingContentSha256: string | null;
    /** The R9.5 decision's warning count for a unique evaluated grounding row; otherwise 0. */
    warningCount: number;
  }>;
  /** Stage R10.2-1: read-side constraints the future approval service applies besides eligibility. */
  approvalConstraints: Readonly<{
    /** False for an archived, missing or unrecognised policy status (decision M9). */
    policyAllowsApproval: boolean;
  }>;
  /**
   * Stage R10.3-2B: whether package approval and rejection are available, computed by the same rules the
   * review service enforces (package-review-actions.ts). Advisory: the review service re-reads the package
   * and re-checks everything, and the request's digest, acknowledgement and reason are checked there.
   */
  actions: PackageReviewActions;
}>;

export type AiPackageReadResult = { kind: "found"; view: AiPackageView } | { kind: "not_found" };

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

type JobRow = {
  id: string;
  company_id: string;
  policy_id: string;
  policy_document_id: string;
  status: string;
  attempt_count: number | null;
  created_at: string | null;
  updated_at: string | null;
};
type PinRow = { source_text_sha256: string | null; source_extraction_version: number | null };
type ContentRow = PackageContentRow & { created_at: string | null };
type PolicyRow = { id: string; company_id: string; title: string; status: string | null };
type DocumentRow = GenerationSourceDocument & {
  file_name: string | null;
  file_type: string | null;
  file_size: number | null;
  page_count: number | null;
};
type QueryResult<T> = { data: T | null; error: unknown };

async function settle<T>(stage: AiPackageReadErrorStage, query: () => PromiseLike<QueryResult<T>>): Promise<T | null> {
  let result: QueryResult<T>;
  try {
    result = await query();
  } catch {
    throw new AiPackageReadError(stage);
  }
  if (!result || result.error) throw new AiPackageReadError(stage);
  return result.data ?? null;
}

/**
 * Reads one package for an administrator whose company id was verified from their authenticated
 * profile. Returns not_found for a malformed id, a missing job and another company's job alike.
 */
export async function readAiPackage(input: { jobId: string; verifiedCompanyId: string }): Promise<AiPackageReadResult> {
  // Validated before any database access, then used only in canonical lowercase form (R10.2-1).
  const jobId = normaliseUuid(input.jobId);
  const companyId = normaliseUuid(input.verifiedCompanyId);
  if (!jobId || !companyId) return { kind: "not_found" };

  let supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>;
  try {
    supabase = await createServerSupabaseClient();
  } catch {
    throw new AiPackageReadError("job");
  }

  // 1. RLS-authorised job read.
  const job = await settle<JobRow>("job", () =>
    supabase.from("ai_generation_jobs").select(JOB_COLUMNS).eq("id", jobId).eq("company_id", companyId).maybeSingle<JobRow>(),
  );
  if (!job || job.id !== jobId || job.company_id !== companyId) return { kind: "not_found" };

  const generated = POST_GENERATION_JOB_STATUSES.includes(job.status);

  // 2. Only now: the protected pin (service role) and the package reads (RLS), in parallel.
  const [pin, rows, policy, document] = await Promise.all([
    settle<PinRow>("pin", () =>
      supabaseAdmin.from("ai_generation_jobs").select(JOB_PIN_COLUMNS).eq("id", jobId).eq("company_id", companyId).maybeSingle<PinRow>(),
    ),
    // Content is read only for jobs that can have it; partial or failed jobs expose none.
    generated
      ? settle<ContentRow[]>("content", () =>
          supabase.from("generated_content").select(CONTENT_COLUMNS).eq("job_id", jobId).eq("company_id", companyId) as unknown as PromiseLike<QueryResult<ContentRow[]>>,
        )
      : Promise.resolve([] as ContentRow[]),
    settle<PolicyRow>("policy", () =>
      supabase.from("policies").select(POLICY_COLUMNS).eq("id", job.policy_id).eq("company_id", companyId).maybeSingle<PolicyRow>(),
    ),
    settle<DocumentRow>("document", () =>
      supabase.from("policy_documents").select(DOCUMENT_COLUMNS).eq("id", job.policy_document_id).eq("company_id", companyId).maybeSingle<DocumentRow>(),
    ),
  ]);
  // The job was readable a moment ago; if its pin row is gone, the job no longer exists.
  if (!pin) return { kind: "not_found" };

  const contentRows: ContentRow[] = Array.isArray(rows) ? rows : [];
  const evaluation = evaluatePackageReviewEligibility({
    verifiedCompanyId: companyId,
    job: {
      id: job.id,
      company_id: job.company_id,
      policy_id: job.policy_id,
      policy_document_id: job.policy_document_id,
      status: job.status,
      source_text_sha256: pin.source_text_sha256 ?? null,
      source_extraction_version: pin.source_extraction_version ?? null,
    },
    rows: contentRows,
    sourceDocument: document
      ? {
          id: document.id,
          company_id: document.company_id,
          policy_id: document.policy_id,
          processing_status: document.processing_status,
          extraction_version: document.extraction_version,
          text_sha256: document.text_sha256,
          extracted_text: document.extracted_text,
        }
      : null,
  });

  return { kind: "found", view: buildView({ job, generated, policy, document, rows: contentRows, evaluation }) };
}

// ---------------------------------------------------------------------------
// Response assembly (explicit fields only)
// ---------------------------------------------------------------------------

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function envelope(content: unknown): Record<string, unknown> {
  return content && typeof content === "object" && !Array.isArray(content) ? (content as Record<string, unknown>) : {};
}

function buildView(input: {
  job: JobRow;
  generated: boolean;
  policy: PolicyRow | null;
  document: DocumentRow | null;
  rows: ContentRow[];
  evaluation: PackageEligibilityResult;
}): AiPackageView {
  const { job, generated, policy, document, rows, evaluation } = input;
  const summaries = new Map(evaluation.rows.map((summary) => [summary.contentId, summary]));
  const rowsById = new Map(rows.map((row) => [String(row.id), row]));
  const memberRows = evaluation.rows.filter((summary) => summary.member && summary.audience !== null);

  let content: Record<PackageContentType, AiPackageContentEntry> | null = null;
  if (generated) {
    content = {} as Record<PackageContentType, AiPackageContentEntry>;
    for (const type of PACKAGE_CONTENT_TYPES) {
      const audience = PACKAGE_CONTENT_AUDIENCE[type];
      const ofType = memberRows.filter((summary) => summary.contentType === type);
      if (ofType.length === 0) {
        content[type] = { state: "missing", contentType: type, audience };
      } else if (ofType.length > 1) {
        content[type] = {
          state: "ambiguous",
          contentType: type,
          audience,
          copies: ofType.map((summary) => ({
            contentId: summary.contentId,
            status: summary.status,
            contentSha256: summary.contentSha256,
            createdAt: str(rowsById.get(summary.contentId)?.created_at),
          })),
        };
      } else {
        const summary = ofType[0];
        const row = rowsById.get(summary.contentId);
        const env = envelope(row?.content);
        content[type] = {
          state: "present",
          contentId: summary.contentId,
          contentType: type,
          status: summary.status,
          contentSha256: summary.contentSha256,
          createdAt: str(row?.created_at),
          envelopeVersion: num(env.version),
          generatedAt: str(env.generated_at),
          promptVersion: str(env.prompt_version),
          provenance: summary.provenance,
          audience,
          reviewable: evaluation.eligible,
          data: env.data ?? null,
        };
      }
    }
  }

  // The prompt version is reported only when every present row agrees on it.
  const presentVersions = content
    ? [...new Set(Object.values(content).flatMap((entry) => (entry.state === "present" ? [entry.promptVersion] : [])))]
    : [];

  const view: Omit<AiPackageView, "actions"> = {
    package: {
      jobId: job.id,
      jobStatus: job.status,
      attemptCount: num(job.attempt_count),
      createdAt: str(job.created_at),
      updatedAt: str(job.updated_at),
      state: generated ? "generated" : "not_generated",
      promptVersion: presentVersions.length === 1 ? presentVersions[0] : null,
      policy: policy ? { id: policy.id, title: policy.title, status: str(policy.status) } : null,
      sourceDocument: document
        ? {
            id: document.id,
            fileName: str(document.file_name),
            fileType: str(document.file_type),
            fileSize: num(document.file_size),
            pageCount: num(document.page_count),
            processingStatus: str(document.processing_status),
            extractionVersion: num(document.extraction_version),
          }
        : null,
    },
    source: { status: evaluation.source.status, code: evaluation.source.readinessCode },
    completeness: {
      complete: evaluation.missingTypes.length === 0 && evaluation.duplicateTypes.length === 0 && evaluation.unexpectedTypes.length === 0,
      missingTypes: evaluation.missingTypes,
      duplicateTypes: evaluation.duplicateTypes,
      unexpectedTypes: evaluation.unexpectedTypes,
      excludedRowCount: evaluation.rows.filter((summary) => !summary.member || summary.audience === null).length,
    },
    eligibility: {
      classification: evaluation.classification,
      eligible: evaluation.eligible,
      reasons: evaluation.reasons,
      approvalAvailable: false,
    },
    grounding: buildGrounding(evaluation, evaluation.grounding.contentId ? rowsById.get(evaluation.grounding.contentId) : undefined, summaries),
    content,
    packageDigest: packageDigestOf(job, generated, evaluation),
    groundingAcknowledgement: groundingAcknowledgementOf(evaluation, content),
    approvalConstraints: {
      policyAllowsApproval: policy !== null
        && policy.company_id === job.company_id
        && typeof policy.status === "string"
        && APPROVABLE_POLICY_STATUSES.includes(policy.status),
    },
  };
  return { ...view, actions: evaluatePackageReviewActions(view) };
}

/**
 * The digest is offered only when package identity is unambiguous: exactly nine loaded rows, all
 * members of this job and company, one per canonical type, none withheld as duplicate or unexpected.
 * Mixed review statuses do not affect it (they affect eligibility only).
 */
function packageDigestOf(job: JobRow, generated: boolean, evaluation: PackageEligibilityResult): string | null {
  if (!generated) return null;
  if (evaluation.missingTypes.length > 0 || evaluation.duplicateTypes.length > 0 || evaluation.unexpectedTypes.length > 0) return null;
  if (evaluation.rows.length !== PACKAGE_CONTENT_TYPES.length) return null;
  if (!evaluation.rows.every((summary) => summary.member && summary.audience !== null)) return null;
  return computePackageDigest(job.id, evaluation.rows);
}

/**
 * Acknowledgement is required only for the unique, evaluated grounding row whose R9.5 decision is
 * eligible with no reason whatsoever (so no hard blocker) and at least one warning. The decision is
 * the evaluator's (R9.5) result; nothing here re-evaluates or reinterprets it.
 */
function groundingAcknowledgementOf(
  evaluation: PackageEligibilityResult,
  content: Record<PackageContentType, AiPackageContentEntry> | null,
): AiPackageView["groundingAcknowledgement"] {
  const decision = evaluation.grounding.status === "evaluated" ? evaluation.grounding.decision : null;
  const entry = content?.grounding;
  const groundingSha256 = entry?.state === "present" && entry.contentId === evaluation.grounding.contentId
    && typeof entry.contentSha256 === "string" && SHA256_HEX_PATTERN.test(entry.contentSha256)
    ? entry.contentSha256
    : null;
  const required = decision !== null
    && groundingSha256 !== null
    && decision.outcome === "eligible"
    && decision.reasons.length === 0
    && decision.warningIssueCount > 0;
  return {
    required,
    groundingContentSha256: required ? groundingSha256 : null,
    warningCount: decision ? decision.warningIssueCount : 0,
  };
}

/**
 * The grounding section reuses the evaluator's R9.5 decision. Issues and references are copied from
 * the same unique member row the evaluator judged, field by field; severities are never changed.
 */
function buildGrounding(
  evaluation: PackageEligibilityResult,
  row: ContentRow | undefined,
  summaries: Map<string, PackageEligibilityResult["rows"][number]>,
): AiPackageView["grounding"] {
  const base = {
    status: evaluation.grounding.status,
    contentId: evaluation.grounding.contentId,
    decision: evaluation.grounding.decision,
    notice: GROUNDING_NOTICE,
  };
  const summary = row ? summaries.get(String(row.id)) : undefined;
  if (evaluation.grounding.status !== "evaluated" || !row || !summary?.member) {
    return { ...base, grounded: null, warnings: [], errors: [], sourceReferences: [] };
  }

  const data = envelope(envelope(row.content).data);
  const issues = Array.isArray(data.issues) ? data.issues : [];
  const toIssue = (issue: unknown): AiPackageGroundingIssue | null => {
    const value = envelope(issue);
    const message = str(value.message);
    if (message === null) return null;
    if (value.severity === "warning" || value.severity === "error") return { severity: value.severity, message };
    return null;
  };
  const parsed = issues.map(toIssue).filter((issue): issue is AiPackageGroundingIssue => issue !== null);
  const references = Array.isArray(data.sourceReferences) ? data.sourceReferences : [];

  return {
    ...base,
    grounded: typeof data.grounded === "boolean" ? data.grounded : null,
    warnings: parsed.filter((issue) => issue.severity === "warning"),
    errors: parsed.filter((issue) => issue.severity === "error"),
    sourceReferences: references.map((reference) => {
      const value = envelope(reference);
      return {
        sourceDocumentId: str(value.sourceDocumentId),
        sourceSection: str(value.sourceSection),
        sourcePage: num(value.sourcePage),
        sourceExcerpt: str(value.sourceExcerpt),
        sourceReference: str(value.sourceReference),
      };
    }),
  };
}
