import { randomUUID } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { assertAIProviderConfiguration, getAIProvider } from "@/services/ai/ai-provider-factory";
import {
  validateGeneratedContent,
  validateKeyRuleEvidenceRelevance,
  validateSourceExcerpts,
} from "@/services/ai/content-validation.service";
import { aiGeneratedPayloadSchema, PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { costColumnsFor, recordAiUsage, type AiUsageRecord } from "@/services/ai/ai-usage.service";
import { isRetryableProviderFailure } from "@/services/ai/ai-provider-errors";
import {
  checkGenerationSourceReadiness,
  GENERATION_SOURCE_COLUMNS,
  SOURCE_NOT_READY_CODE,
  SOURCE_NOT_READY_MESSAGE,
  type GenerationSourceDocument,
  type GenerationSourceNotReadyCode,
} from "@/services/ai/generation-source-readiness.service";
import { EXTRACTION_VERSION } from "@/services/ai/document-extraction-v2";
import {
  provenanceFromJobPin,
  validateGeneratedContentProvenance,
  type ContentProvenanceErrorCode,
  type GeneratedContentProvenance,
} from "@/services/ai/generated-content-provenance";
import type { AiProviderFailureKind, AiProviderOutputFailureCode, AiProviderResponse, AiProviderUsage } from "@/types/ai-content";

// gpt-4.1-mini supports 128k tokens; 80,000 chars (≈20k tokens) is a conservative budget.
// Source text is never shortened to fit: a document whose complete extracted text is longer
// than this is not eligible for AI generation (H1 Gate 1). Larger-document support is planned.
export const SOURCE_TEXT_CHAR_BUDGET = 80_000;

/** Safe error code returned to the API caller for a document that is too long to generate from. */
export const SOURCE_TEXT_TOO_LARGE_CODE = "source_text_too_large";

/**
 * Source usage for audit metadata: character counts only, never policy text. "complete" means the
 * whole extracted text was supplied to every source-reading provider step; it is not a claim that
 * every section was understood or covered.
 */
export function sourceUsage(totalCharacters: number, suppliedCharacters: number) {
  return {
    totalCharacters,
    suppliedCharacters,
    budgetCharacters: SOURCE_TEXT_CHAR_BUDGET,
    completeSourceSupplied: suppliedCharacters === totalCharacters && suppliedCharacters > 0,
  };
}

/** Administrator-facing explanation, shared by the generate API and the job's last_message. */
export const SOURCE_TEXT_TOO_LARGE_MESSAGE =
  "The policy document was uploaded and its text was extracted successfully. It has not been changed or deleted. " +
  `AI generation is not yet available for documents longer than ${SOURCE_TEXT_CHAR_BUDGET.toLocaleString("en-US")} characters, ` +
  "so no training content was generated. Use a shorter eligible document until larger-document processing is available.";

/** True when the complete, unmodified extracted text fits the generation budget. */
export function isSourceTextWithinGenerationBudget(sourceText: string): boolean {
  return sourceText.length <= SOURCE_TEXT_CHAR_BUDGET;
}

export type AiJobStatus =
  | "QUEUED"
  | "ANALYZING"
  | "GENERATING"
  | "VALIDATING"
  | "READY_FOR_REVIEW"
  | "FAILED"
  | "APPROVED"
  | "PUBLISHED"
  | "REJECTED"
  | "CANCELLED";

type InProgressStatus = "ANALYZING" | "GENERATING" | "VALIDATING";

const IN_PROGRESS_STATUSES: readonly string[] = ["ANALYZING", "GENERATING", "VALIDATING"];

// Mirrors the limit enforced in migration 014; the database is authoritative.
export const AI_JOB_MAX_ATTEMPTS = 3;
export const AI_JOB_LEASE_SECONDS = 600;
export const AI_JOB_RETRY_DELAY_SECONDS = 60;
export const AI_WORKER_MAX_JOBS_PER_RUN = 2;
// The cron route's maxDuration is 300 s. Each job gets a fixed time budget, and a
// new job is claimed only while a full budget still fits inside the run, so a job
// is never started late and cut off by the platform. A job that overruns its budget
// fails without retry: a slow document would only time out again at full cost.
// (A hard kill still leaves an expired lease; migration 017 recovers that once.)
export const AI_WORKER_RUN_BUDGET_MS = 270_000;
export const AI_JOB_TIME_BUDGET_MS = 240_000;
export const AI_WORKER_CLAIM_WINDOW_MS = AI_WORKER_RUN_BUDGET_MS - AI_JOB_TIME_BUDGET_MS;
// No provider call is started with less than this left of the job budget: it
// would very likely be cut off at the deadline after being paid for.
export const AI_JOB_MIN_PROVIDER_CALL_BUDGET_MS = 20_000;
const FAILED_JOB_MESSAGE = "Generation failed. Please retry.";
const TIME_BUDGET_MESSAGE = "Generation exceeded its time budget. The document may be too large to process.";

/** The worker no longer owns the job (lease reclaimed or job finished elsewhere). It must stop without writing. */
export class AiJobLeaseLostError extends Error {
  constructor(message = "AI generation job lease was lost.") {
    super(message);
    this.name = "AiJobLeaseLostError";
  }
}

/** Failures that retrying cannot fix, e.g. inconsistent job/policy/document ownership. */
export class NonRetryableAiJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NonRetryableAiJobError";
  }
}

/**
 * The document's complete extracted text is longer than SOURCE_TEXT_CHAR_BUDGET. Raised before
 * any provider is created or called; retrying cannot help, and the document itself is unaffected.
 */
export class AiSourceTextTooLargeError extends NonRetryableAiJobError {
  constructor(readonly sourceCharacters: number) {
    super("Policy text exceeds the AI generation source budget.");
    this.name = "AiSourceTextTooLargeError";
  }
}

/**
 * Stage 2E.2: the job's source document failed the readiness gate (not ready, legacy or unsupported
 * extraction, missing or mismatched hash, ...). Raised before any provider is created; retrying
 * cannot help. `code` is a fixed value, never content.
 */
export class AiSourceNotReadyError extends NonRetryableAiJobError {
  constructor(readonly code: GenerationSourceNotReadyCode) {
    super(`Policy document is not ready for AI generation (${code}).`);
    this.name = "AiSourceNotReadyError";
  }
}

/** Stage 2E.3: fixed codes for a job whose source pin is absent or no longer matches its document. */
export type AiJobSourcePinCode = "source_pin_missing" | "source_pin_mismatch" | "source_not_ready";

const SOURCE_PIN_CODES: readonly AiJobSourcePinCode[] = ["source_pin_missing", "source_pin_mismatch", "source_not_ready"];

/**
 * Stage 2E.3: a job may only run, be reused or complete for the exact source (extraction version and
 * text hash) recorded when it was created. Raised when the job has no pin (created before pinning),
 * the document no longer has the pinned source, or the document is not ready. Never retried; `code`
 * is a fixed value, never a hash or content.
 */
export class AiJobSourcePinError extends NonRetryableAiJobError {
  constructor(readonly code: AiJobSourcePinCode) {
    super(`AI generation job source pin check failed (${code}).`);
    this.name = "AiJobSourcePinError";
  }
}

/** The fixed, content-free message for a job whose source pin is absent or does not match. */
export const SOURCE_PIN_MESSAGE =
  "This policy document's existing AI generation job is not tied to the document's current extracted text, so it cannot be used.";

/**
 * Stage 2E.4: content about to be committed does not carry the job's verified source provenance.
 * Raised before complete_ai_generation_job is called, so nothing is written; never retried.
 */
export class AiContentProvenanceError extends NonRetryableAiJobError {
  constructor(readonly code: ContentProvenanceErrorCode) {
    super(`Generated content provenance check failed (${code}).`);
    this.name = "AiContentProvenanceError";
  }
}

/** The job ran past its time budget; retrying would likely repeat the cost and the timeout. */
export class AiJobDeadlineExceededError extends NonRetryableAiJobError {
  constructor() {
    super("AI generation job exceeded its time budget.");
    this.name = "AiJobDeadlineExceededError";
  }
}

/**
 * The generated content is unusable: invalid structured output, schema failures,
 * insufficient content, failed grounding or failed excerpt verification. These are
 * properties of the output, so a full paid re-run is not scheduled.
 */
export class AiContentValidationError extends NonRetryableAiJobError {
  /** Stage 2C: the provider's fixed reason code for an unusable response, when there is one. */
  constructor(message: string, readonly failureCode?: AiProviderOutputFailureCode) {
    super(message);
    this.name = "AiContentValidationError";
  }
}

/** The provider refused the request (bad request, auth, permissions, exhausted quota, ...). */
export class AiProviderRejectedError extends NonRetryableAiJobError {
  constructor(message: string) {
    super(message);
    this.name = "AiProviderRejectedError";
  }
}

/** A provider step failed for a transient reason (network, timeout, rate limit, 5xx). Retryable. */
export class AiProviderTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiProviderTransientError";
  }
}

/** Maps a failed provider step to the job error that decides whether the job is retried. */
function providerStepError(step: string, kind: AiProviderFailureKind | undefined, failureCode?: AiProviderOutputFailureCode): Error {
  const message = `AI provider step "${step}" failed (${kind ?? "unclassified"}).`;
  // Providers that do not classify failures keep the legacy retryable behaviour.
  if (kind === undefined || isRetryableProviderFailure(kind)) return new AiProviderTransientError(message);
  if (kind === "deadline") return new AiJobDeadlineExceededError();
  if (kind === "content") return new AiContentValidationError(message, failureCode);
  return new AiProviderRejectedError(message);
}

// ---------------------------------------------------------------------------
// Provider usage for one job attempt
// ---------------------------------------------------------------------------

/**
 * Where the recorded token counts came from. Encoded in ai_usage_records.operation
 * (`generate_content:<source>`), because that table has no column for it:
 * - provider_reported:  every provider request returned usage; counts are exact.
 * - partially_reported: some requests returned no usage; counts are a lower bound.
 * - estimated:          no reported usage at all (e.g. the mock provider); counts
 *                       are the legacy character-based estimate.
 * Rows written before this change use the bare "generate_content" operation and
 * are estimates.
 */
export type AiUsageSource = "provider_reported" | "partially_reported" | "estimated";

type UsageTally = {
  /**
   * Requests sent, whether or not usage came back: responses (with or without usage) and, since
   * Stage 2D.2, requests that failed after being sent (HTTP error, timeout, abort). Requests the
   * SDK retried internally are not visible here.
   */
  providerCalls: number;
  reportedCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** Null as soon as one reported response omits total_tokens. */
  totalTokens: number | null;
  /** Stage 2D: null as soon as one reported response omits a valid cached-token count. */
  cachedInputTokens: number | null;
  /** Stage 2D.2: null as soon as one reported response omits a valid cache-write count. */
  cacheWriteTokens: number | null;
  model: string | null;
};

function createUsageTally(): UsageTally {
  return { providerCalls: 0, reportedCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, model: null };
}

function tallyUsage(tally: UsageTally, usage: AiProviderUsage | undefined) {
  if (!usage) return; // No request completed (or none was made).
  tally.providerCalls += 1;
  tally.model ??= usage.model;
  if (!usage.reported) return;
  tally.reportedCalls += 1;
  tally.inputTokens += usage.inputTokens;
  tally.outputTokens += usage.outputTokens;
  tally.totalTokens = tally.totalTokens === null || usage.totalTokens === null ? null : tally.totalTokens + usage.totalTokens;
  tally.cachedInputTokens = tally.cachedInputTokens === null || usage.cachedInputTokens === null ? null : tally.cachedInputTokens + usage.cachedInputTokens;
  tally.cacheWriteTokens = tally.cacheWriteTokens === null || usage.cacheWriteTokens === null ? null : tally.cacheWriteTokens + usage.cacheWriteTokens;
}

function usageSourceOf(tally: UsageTally): AiUsageSource {
  if (tally.reportedCalls === 0) return "estimated";
  return tally.reportedCalls === tally.providerCalls ? "provider_reported" : "partially_reported";
}

export type AiJobOutcome =
  | "completed"
  | "already_completed"
  | "retry_scheduled"
  | "failed"
  | "lease_lost"
  | "error";

// Recorded in the employee-readable audit log instead of the raw error message.
type AiJobFailureStage = "setup" | "analysis" | "generation" | "validation" | "persistence";

type ClaimedJob = {
  id: string;
  company_id: string;
  policy_id: string;
  policy_document_id: string;
  campaign_id: string | null;
  created_by: string;
  status: string;
  attempt_count: number;
  /** Stage 2E.3 (migration 034): the source the job was created for; both null for unpinned jobs. */
  source_text_sha256: string | null;
  source_extraction_version: number | null;
};

async function advanceJob(jobId: string, workerToken: string, status: InProgressStatus, message: string) {
  const { data, error } = await supabaseAdmin.rpc("advance_ai_generation_job", {
    p_job_id: jobId,
    p_worker_token: workerToken,
    p_status: status,
    p_message: message,
    p_lease_seconds: AI_JOB_LEASE_SECONDS,
  });

  if (error) {
    throw new Error(`Failed to update AI job status: ${error.message}`);
  }

  if (data !== true) {
    throw new AiJobLeaseLostError();
  }
}

async function loadOwnedJob(jobId: string, workerToken: string) {
  const { data: job, error: jobError } = await supabaseAdmin
    .from("ai_generation_jobs")
    .select("id, company_id, policy_id, policy_document_id, campaign_id, created_by, status, attempt_count, source_text_sha256, source_extraction_version")
    .eq("id", jobId)
    .eq("worker_token", workerToken)
    .maybeSingle<ClaimedJob>();

  if (jobError) {
    throw new Error(`Failed to load AI generation job: ${jobError.message}`);
  }

  if (!job || !IN_PROGRESS_STATUSES.includes(job.status)) {
    throw new AiJobLeaseLostError();
  }

  return job;
}

/**
 * Loads the job's source material with the service-role client. Nothing here
 * comes from the API caller: the policy, document, and campaign are looked up
 * from the job row and must all belong to the job's company.
 */
async function loadJobSource(job: ClaimedJob) {
  // Stage 2E.3: a job without a source pin (created before pinning) is never processed. Checked
  // before anything else is loaded and long before any provider is created.
  if (!hasSourcePin(job)) {
    throw new AiJobSourcePinError("source_pin_missing");
  }

  const { data: policy, error: policyError } = await supabaseAdmin
    .from("policies")
    .select("id, company_id, title")
    .eq("id", job.policy_id)
    .maybeSingle<{ id: string; company_id: string; title: string }>();

  if (policyError) {
    throw new Error(`Failed to load policy: ${policyError.message}`);
  }

  if (!policy || policy.company_id !== job.company_id) {
    throw new NonRetryableAiJobError("Policy does not belong to the job's company.");
  }

  const { data: document, error: documentError } = await supabaseAdmin
    .from("policy_documents")
    .select(GENERATION_SOURCE_COLUMNS)
    .eq("id", job.policy_document_id)
    .maybeSingle<GenerationSourceDocument>();

  if (documentError) {
    throw new Error(`Failed to load policy document: ${documentError.message}`);
  }

  if (!document || document.company_id !== job.company_id || document.policy_id !== job.policy_id) {
    throw new NonRetryableAiJobError("Policy document does not belong to the job's policy and company.");
  }

  if (job.campaign_id) {
    const { data: campaign, error: campaignError } = await supabaseAdmin
      .from("campaigns")
      .select("id, company_id, policy_id")
      .eq("id", job.campaign_id)
      .maybeSingle<{ id: string; company_id: string; policy_id: string | null }>();

    if (campaignError) {
      throw new Error(`Failed to load campaign: ${campaignError.message}`);
    }

    if (!campaignMatches(campaign, job.company_id, job.policy_id)) {
      throw new NonRetryableAiJobError("Campaign does not belong to the job's company and policy.");
    }
  }

  // Stage 2E.2: the same source-readiness gate as the API (ready, extraction v2, a hash matching the
  // stored text), applied here because a job may have been created or released before the gate
  // existed, or by another path. Runs before any provider is created; never retried.
  const readiness = checkGenerationSourceReadiness(document, { companyId: job.company_id, policyId: job.policy_id });
  if (!readiness.ready) {
    throw new AiSourceNotReadyError(readiness.code);
  }

  // Stage 2E.3: the document must still hold exactly the source the job was created for. The
  // completion RPC checks this again inside its own transaction.
  if (readiness.extractionVersion !== job.source_extraction_version || readiness.textSha256 !== job.source_text_sha256) {
    throw new AiJobSourcePinError("source_pin_mismatch");
  }

  // Stage 2E.4: the provenance recorded on the generated content is the job's immutable pin, now
  // verified against the document. Nothing from the provider or any caller contributes to it.
  const provenance = provenanceFromJobPin(job);
  if (!provenance) {
    throw new AiJobSourcePinError("source_pin_missing");
  }

  // Independent of the API check: a job requested before this rule, or by any other path, still
  // never reaches a provider with a document that would not fit unshortened.
  if (!isSourceTextWithinGenerationBudget(readiness.sourceText)) {
    throw new AiSourceTextTooLargeError(readiness.sourceText.length);
  }

  return { policyTitle: policy.title, sourceText: readiness.sourceText, provenance };
}

/** A job pinned to an extraction-v2 source (the database constraint allows nothing else). */
function hasSourcePin(job: { source_text_sha256: string | null; source_extraction_version: number | null }) {
  return typeof job.source_text_sha256 === "string" && /^[0-9a-f]{64}$/.test(job.source_text_sha256)
    && job.source_extraction_version === EXTRACTION_VERSION;
}

/**
 * The nine content rows for complete_ai_generation_job. Each row's envelope carries the same
 * server-side metadata, including (Stage 2E.4) the source provenance; the provider's validated
 * output is only ever the envelope's `data`, so it cannot set or override any envelope key.
 */
export function buildGeneratedContentEntries(payload: unknown, provenance: GeneratedContentProvenance) {
  const parsed = aiGeneratedPayloadSchema.parse(payload);
  const generatedAt = new Date().toISOString();

  return [
    { content_type: "summary", content: parsed.summary },
    { content_type: "analysis", content: parsed.analysis },
    { content_type: "learning_objectives", content: parsed.learningObjectives },
    { content_type: "lessons", content: parsed.lessons },
    { content_type: "quiz_questions", content: parsed.quizQuestions },
    { content_type: "scenarios", content: parsed.scenarios },
    { content_type: "flashcards", content: parsed.flashcards },
    { content_type: "key_rules", content: parsed.keyRules },
    { content_type: "grounding", content: parsed.grounding },
  ].map((entry) => ({
    content_type: entry.content_type,
    content: {
      version: 1,
      generated_at: generatedAt,
      prompt_version: PROMPT_VERSION,
      source_text_sha256: provenance.source_text_sha256,
      source_extraction_version: provenance.source_extraction_version,
      data: entry.content,
    },
  }));
}

/**
 * Persists all nine content rows and marks the job READY_FOR_REVIEW in one
 * database transaction (complete_ai_generation_job). Ownership columns are
 * copied from the job row inside the database, never from this caller.
 */
async function completeJob(jobId: string, workerToken: string, payload: unknown, job: ClaimedJob, provenance: GeneratedContentProvenance) {
  // Stage 2E.4: every entry must carry the job's own pin (re-derived from the job row here), so
  // content can never be committed with provenance other than the pin the RPC checks below.
  const pin = provenanceFromJobPin(job);
  if (!pin) {
    throw new AiJobSourcePinError("source_pin_missing");
  }
  const entries = buildGeneratedContentEntries(payload, provenance);
  const provenanceProblem = validateGeneratedContentProvenance(entries, pin);
  if (provenanceProblem) {
    throw new AiContentProvenanceError(provenanceProblem);
  }

  const { data, error } = await supabaseAdmin.rpc("complete_ai_generation_job", {
    p_job_id: jobId,
    p_worker_token: workerToken,
    p_contents: entries,
    p_message: "Ready for review.",
  });

  if (error) {
    // Stage 2E.3 (migration 034): the RPC refused because the job's source pin is missing or no
    // longer matches its document. Nothing was written; retrying cannot help.
    const pinCode = SOURCE_PIN_CODES.find((code) => code === error.message);
    if (error.code === "P0001" && pinCode) {
      throw new AiJobSourcePinError(pinCode);
    }
    // 23505: rows already exist for this job; P0001: payload rejected by the RPC. Retrying cannot help.
    if (error.code === "23505" || error.code === "P0001") {
      throw new NonRetryableAiJobError(`Failed to persist generated content: ${error.message}`);
    }
    throw new Error(`Failed to persist generated content: ${error.message}`);
  }

  if (data === "completed" || data === "already_completed") {
    return data;
  }

  throw new AiJobLeaseLostError();
}

async function logAudit(companyId: string, userId: string, action: string, entityId: string, metadata: Record<string, unknown>) {
  const { error } = await supabaseAdmin.from("audit_logs").insert({
    company_id: companyId,
    user_id: userId,
    action,
    entity_type: "ai_generation",
    entity_id: entityId,
    metadata,
  });

  if (error) {
    throw new Error(`Failed to write audit log: ${error.message}`);
  }
}

/** Audit writes must not undo an already-committed job transition, so failures are reported instead of thrown. */
async function logAuditOrReport(
  companyId: string,
  userId: string,
  action: string,
  entityId: string,
  metadata: Record<string, unknown>,
  provider = "unknown"
) {
  try {
    await logAudit(companyId, userId, action, entityId, metadata);
  } catch (error) {
    reportServerError(error, {
      component: "ai",
      operation: "write_audit_log",
      failure_scope: "background_job",
      provider,
      job_id: entityId,
    });
  }
}

/** Statuses covered by the one-active-job-per-document unique index (migration 015). */
const ACTIVE_JOB_STATUSES = ["QUEUED", "ANALYZING", "GENERATING", "VALIDATING", "READY_FOR_REVIEW"];

/** The enqueue request references data the requester may not use; callers should answer 404. */
export class AiJobEnqueueRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiJobEnqueueRejectedError";
  }
}

/** A campaign is usable when it belongs to the company and, if it is tied to a policy, to this policy. */
function campaignMatches(campaign: { company_id: string; policy_id: string | null } | null, companyId: string, policyId: string) {
  return Boolean(campaign)
    && campaign!.company_id === companyId
    && (campaign!.policy_id === null || campaign!.policy_id === policyId);
}

async function findActiveJob(input: { companyId: string; policyId: string; policyDocumentId: string }) {
  const { data, error } = await supabaseAdmin
    .from("ai_generation_jobs")
    .select("id, status, created_at, generation_requested_at, source_text_sha256, source_extraction_version")
    .eq("company_id", input.companyId)
    .eq("policy_id", input.policyId)
    .eq("policy_document_id", input.policyDocumentId)
    .in("status", ACTIVE_JOB_STATUSES)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle<{
      id: string;
      status: AiJobStatus;
      generation_requested_at: string | null;
      source_text_sha256: string | null;
      source_extraction_version: number | null;
    }>();

  if (error) {
    throw new Error(`Failed to check for an existing AI generation job: ${error.message}`);
  }

  return data ?? null;
}

/**
 * Marks a held QUEUED job (e.g. one created by a document upload) as explicitly
 * requested, so the worker may process it. Idempotent under concurrent requests.
 */
async function requestHeldJob(jobId: string, input: { companyId: string; createdBy: string; policyId: string; policyDocumentId: string }) {
  const { data, error } = await supabaseAdmin
    .from("ai_generation_jobs")
    .update({
      generation_requested_at: new Date().toISOString(),
      last_message: "Queued for generation.",
      updated_at: new Date().toISOString(),
    })
    .eq("id", jobId)
    .eq("status", "QUEUED")
    .is("generation_requested_at", null)
    .select("id")
    .maybeSingle<{ id: string }>();

  if (error) {
    throw new Error(`Failed to request AI generation: ${error.message}`);
  }

  // No row: another request released it first, or the job moved on; either way it is no longer held.
  if (data) {
    await logAuditOrReport(input.companyId, input.createdBy, "AI Generation Requested", jobId, {
      policyId: input.policyId,
      policyDocumentId: input.policyDocumentId,
    });
  }
}

/**
 * Stage 2E.3: the source pin for a new job, taken from the document row itself (service-role read)
 * and only when it passes the 2E.2 readiness gate. Never taken from a caller.
 */
async function deriveSourcePin(input: { companyId: string; policyId: string; policyDocumentId: string }) {
  const { data: document, error } = await supabaseAdmin
    .from("policy_documents")
    .select(GENERATION_SOURCE_COLUMNS)
    .eq("id", input.policyDocumentId)
    .maybeSingle<GenerationSourceDocument>();

  // 22P02: the id is not a valid uuid, so no such document can exist.
  if (error && error.code !== "22P02") {
    throw new Error(`Failed to load policy document: ${error.message}`);
  }

  if (error || !document || document.company_id !== input.companyId || document.policy_id !== input.policyId) {
    throw new AiJobEnqueueRejectedError("Policy document does not belong to the requester's company and policy.");
  }

  const readiness = checkGenerationSourceReadiness(document, { companyId: input.companyId, policyId: input.policyId });
  if (!readiness.ready) {
    throw new AiJobSourcePinError("source_not_ready");
  }

  return { textSha256: readiness.textSha256, extractionVersion: readiness.extractionVersion };
}

/**
 * Creates (or returns) the active job for a policy document.
 *
 * Stage 2E.3: every new job is pinned, in its INSERT, to the document's current source (extraction
 * version and text hash). An existing active job is returned only when its pin equals that source;
 * an unpinned or differently pinned job is refused (AiJobSourcePinError) and never re-pinned, and
 * no second job is created beside it.
 *
 * requestGeneration has no default on purpose: only an explicit user request may
 * make a job eligible for paid AI processing. A job created without a request is
 * held (generation_requested_at NULL) and the worker never claims it (migration 017).
 */
export async function createAiGenerationJob(input: {
  companyId: string;
  policyId: string;
  policyDocumentId: string;
  createdBy: string;
  campaignId?: string;
  requestGeneration: boolean;
}) {
  if (input.campaignId) {
    const { data: campaign, error: campaignError } = await supabaseAdmin
      .from("campaigns")
      .select("id, company_id, policy_id")
      .eq("id", input.campaignId)
      .maybeSingle<{ id: string; company_id: string; policy_id: string | null }>();

    // 22P02: the id is not a valid uuid, so no such campaign can exist.
    if (campaignError && campaignError.code !== "22P02") {
      throw new Error(`Failed to load campaign: ${campaignError.message}`);
    }

    if (campaignError || !campaignMatches(campaign, input.companyId, input.policyId)) {
      throw new AiJobEnqueueRejectedError("Campaign does not belong to the requester's company and policy.");
    }
  }

  const sourcePin = await deriveSourcePin(input);

  // The unique index makes the database the arbiter between concurrent requests:
  // a losing insert gets 23505, and the loop returns the winner's job instead.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // An active job (including one whose content is still under review) is returned with
    // its real status; a new generation is possible only once its review completes (016).
    const existingJob = await findActiveJob(input);
    if (existingJob) {
      // Only a job pinned to the document's current source may be reused (or released). Its pin is
      // never changed (migration 034 forbids it) and no job is created beside it.
      if (!hasSourcePin(existingJob)) {
        throw new AiJobSourcePinError("source_pin_missing");
      }
      if (existingJob.source_text_sha256 !== sourcePin.textSha256 || existingJob.source_extraction_version !== sourcePin.extractionVersion) {
        throw new AiJobSourcePinError("source_pin_mismatch");
      }
      if (input.requestGeneration && existingJob.status === "QUEUED" && !existingJob.generation_requested_at) {
        await requestHeldJob(existingJob.id, input);
      }
      return { jobId: existingJob.id, status: existingJob.status };
    }

    const jobId = randomUUID();
    const { error } = await supabaseAdmin.from("ai_generation_jobs").insert({
      id: jobId,
      company_id: input.companyId,
      policy_id: input.policyId,
      policy_document_id: input.policyDocumentId,
      campaign_id: input.campaignId ?? null,
      created_by: input.createdBy,
      status: "QUEUED",
      generation_requested_at: input.requestGeneration ? new Date().toISOString() : null,
      last_message: input.requestGeneration ? "Queued for generation." : "Awaiting a generation request.",
      source_text_sha256: sourcePin.textSha256,
      source_extraction_version: sourcePin.extractionVersion,
    });

    if (error?.code === "23505") {
      continue;
    }

    if (error) {
      throw new Error(`Failed to create AI generation job: ${error.message}`);
    }

    // The job row is already durable; an audit failure is reported rather than failing the enqueue.
    await logAuditOrReport(input.companyId, input.createdBy, "AI Generation Started", jobId, {
      policyId: input.policyId,
      policyDocumentId: input.policyDocumentId,
    });

    return { jobId, status: "QUEUED" as AiJobStatus };
  }

  // Only reachable if the conflicting job left the active set between our insert and re-check twice.
  throw new Error("Failed to create AI generation job: a concurrent job for this document kept conflicting.");
}

async function generateContentPackage(input: {
  jobId: string;
  workerToken: string;
  provider: ReturnType<typeof getAIProvider>;
  policyDocumentId: string;
  policyTitle: string;
  sourceText: string;
  /** Throws once the job's time budget is spent; called after every paid provider call. */
  checkDeadline: () => void;
  /** Throws before a provider call when too little budget remains for it to finish. */
  ensureCallBudget: () => void;
  /** Accumulates the usage of every provider request in this attempt. */
  tally: UsageTally;
  setFailureStage: (stage: AiJobFailureStage) => void;
}) {
  const { provider, sourceText, checkDeadline, ensureCallBudget, tally, setFailureStage } = input;

  /**
   * Runs one provider step: never starts without enough budget, records the
   * request's usage (also when it failed), and stops the pipeline at the first
   * failure so no further paid calls are made for an attempt that cannot succeed.
   */
  const step = async <T>(name: string, call: () => Promise<AiProviderResponse<T>>) => {
    ensureCallBudget();
    const response = await call();
    tallyUsage(tally, response.usage);
    checkDeadline();
    if (!response.success) {
      throw providerStepError(name, response.failureKind, response.failureCode);
    }
    return response;
  };

    setFailureStage("analysis");
    await advanceJob(input.jobId, input.workerToken, "ANALYZING", "Analyzing policy...");
    const metadata = {
      id: input.policyDocumentId,
      name: input.policyTitle,
      type: "pdf" as const,
      size: sourceText.length,
      uploadedAt: new Date().toISOString(),
      pages: 1,
      source: "policy_documents",
      status: "AI_GENERATED" as const,
    };

    const analysisResponse = await step("analysis", () => provider.analyzePolicy(metadata, sourceText));

    setFailureStage("generation");
    await advanceJob(input.jobId, input.workerToken, "GENERATING", "Generating lessons and assessments...");

    const analysis = analysisResponse.data;
    const summaryResponse = await step("summary", () => provider.generateSummary(metadata, analysis, sourceText));
    const objectivesResponse = await step("learning_objectives", () => provider.generateLearningObjectives(metadata, analysis, sourceText));
    const lessonsResponse = await step("lessons", () => provider.generateLessons(metadata, analysis, sourceText));
    const quizResponse = await step("quiz_questions", () => provider.generateQuiz(metadata, analysis, sourceText));
    const scenariosResponse = await step("scenarios", () => provider.generateScenarios(metadata, analysis, sourceText));
    const flashcardsResponse = await step("flashcards", () => provider.generateFlashcards(metadata, analysis, sourceText));
    const keyRulesResponse = await step("key_rules", () => provider.generateKeyRules(metadata, analysis, sourceText));

    const generatedPayload = {
      analysis: {
        title: input.policyTitle,
        summary: summaryResponse.data.summary,
        topics: analysisResponse.data.topics,
        learningObjectives: objectivesResponse.data,
        keyRules: keyRulesResponse.data.map((item) => item.rule),
        riskAreas: analysisResponse.data.potentialSafetySensitiveStatements,
        importantWarnings: summaryResponse.data.warnings,
        sections: analysisResponse.data.majorSections,
        ambiguities: analysisResponse.data.potentialAmbiguities,
      },
      summary: {
        shortSummary: summaryResponse.data.summary,
        keyTakeaways: summaryResponse.data.keyPoints,
        importantWarnings: summaryResponse.data.warnings,
      },
      learningObjectives: objectivesResponse.data,
      // Generated text (description, content, explanation, back, rule) and the
      // provider's verbatim source excerpt are kept in separate fields. Missing
      // values are passed through as empty strings so schema validation fails the
      // job; they are never back-filled from generated text, which would make the
      // excerpt check below compare the model's output with itself.
      lessons: lessonsResponse.data.map((lesson) => ({
        id: lesson.id,
        title: lesson.title,
        description: lesson.description,
        content: lesson.content ?? "",
        estimatedMinutes: lesson.estimatedMinutes,
        learningObjectives: lesson.objectives,
        order: lesson.order,
        sourceReferences: [{
          sourceDocumentId: input.policyDocumentId,
          sourceSection: lesson.sourceSection || "Policy",
          sourcePage: null,
          sourceExcerpt: lesson.sourceExcerpt ?? "",
          sourceReference: `${input.policyTitle} - ${lesson.sourceSection || "Policy"}`,
        }],
        status: "AI_GENERATED",
      })),
      quizQuestions: quizResponse.data.map((item) => ({
        id: item.id,
        question: item.question,
        options: item.options,
        correctAnswer: item.correctAnswer,
        explanation: item.explanation,
        difficulty: item.difficulty,
        xpReward: item.xpReward,
        sourceReference: {
          sourceDocumentId: input.policyDocumentId,
          sourceSection: item.sourceSection || "Policy",
          sourcePage: null,
          sourceExcerpt: item.sourceExcerpt ?? "",
          sourceReference: `${input.policyTitle} - ${item.sourceSection || "Policy"}`,
        },
        status: "AI_GENERATED",
      })),
      scenarios: scenariosResponse.data.map((item) => ({
        id: item.id,
        title: item.title,
        situation: item.situation,
        options: item.options,
        correctResponse: item.correctResponse,
        explanation: item.explanation,
        learningObjective: item.learningObjective,
        sourceReference: {
          sourceDocumentId: input.policyDocumentId,
          sourceSection: item.sourceSection || "Policy",
          sourcePage: null,
          sourceExcerpt: item.sourceExcerpt ?? "",
          sourceReference: `${input.policyTitle} - ${item.sourceSection || "Policy"}`,
        },
        xpReward: item.xpReward,
        status: "AI_GENERATED",
      })),
      flashcards: flashcardsResponse.data.map((item) => ({
        id: item.id,
        front: item.front,
        back: item.back,
        category: item.category,
        difficulty: item.difficulty,
        sourceReference: {
          sourceDocumentId: input.policyDocumentId,
          sourceSection: item.sourceSection || "Policy",
          sourcePage: null,
          sourceExcerpt: item.sourceExcerpt ?? "",
          sourceReference: `${input.policyTitle} - ${item.sourceSection || "Policy"}`,
        },
        status: "AI_GENERATED",
      })),
      keyRules: keyRulesResponse.data.map((item) => ({
        id: item.id,
        rule: item.rule,
        category: item.category,
        sourceReference: {
          sourceDocumentId: input.policyDocumentId,
          sourceSection: item.sourceSection || "Policy",
          sourcePage: null,
          sourceExcerpt: item.sourceExcerpt ?? "",
          sourceReference: `${input.policyTitle} - ${item.sourceSection || "Policy"}`,
        },
        status: "AI_GENERATED",
      })),
      // Pending until the grounding call returns. It claims nothing (not grounded, no references),
      // is what the grounding model sees as the not-yet-checked state, and is always replaced below
      // by verified references or the job fails; it is never persisted as it is here.
      grounding: {
        grounded: false as boolean,
        confidence: 0,
        issues: analysisResponse.data.potentialAmbiguities.map((message) => ({ message, severity: "warning" as const })),
        sourceReferences: [] as Array<{
          sourceDocumentId: string;
          sourceSection: string;
          sourcePage: null;
          sourceExcerpt: string;
          sourceReference: string;
        }>,
      },
    };

    // A failed grounding call is classified like any other provider step (a
    // transient outage is retried); a completed check that rejects the content is not.
    const groundingResponse = await step("grounding", () => provider.validateContentGrounding(metadata, sourceText, generatedPayload));

    // Enforce grounding quality before proceeding — content that cannot be grounded must not be published.
    const groundingData = groundingResponse.data;
    if (!groundingData.grounded || groundingData.confidence < 0.70) {
      throw new AiContentValidationError("Content grounding validation failed. Generated content could not be verified against the source policy.");
    }

    // The grounding result must cite the source. There is no fallback reference: a grounding result
    // without citations fails. Each citation is verified against the complete source text in the
    // validation stage below, after the generated items' own excerpts and before persistence.
    if (groundingData.sourceReferences.length === 0) {
      throw new AiContentValidationError("Content grounding returned no source references.");
    }

    generatedPayload.grounding = {
      grounded: groundingData.grounded,
      confidence: groundingData.confidence,
      issues: groundingData.issues as { message: string; severity: "warning" }[],
      sourceReferences: groundingData.sourceReferences.map((ref) => ({
        // The grounding call only ever sees this one document, and each excerpt was just verified
        // against its text, so the reference is attributed to it rather than to a model-supplied id.
        sourceDocumentId: input.policyDocumentId,
        sourceSection: ref.sourceSection,
        sourcePage: null as null,
        sourceExcerpt: ref.sourceExcerpt,
        sourceReference: ref.sourceReference,
      })),
    };

    setFailureStage("validation");
    await advanceJob(input.jobId, input.workerToken, "VALIDATING", "Validating generated content...");
    const payloadCheck = aiGeneratedPayloadSchema.safeParse(generatedPayload);
    if (!payloadCheck.success) {
      throw new AiContentValidationError(`Generated content failed schema validation: ${payloadCheck.error.message}`);
    }

    const packageValidation = validateGeneratedContent({
      policyDocumentId: input.policyDocumentId,
      summary: {
        id: `summary-${input.policyDocumentId}`,
        sourceDocumentId: input.policyDocumentId,
        title: `${input.policyTitle} summary`,
        summary: generatedPayload.summary.shortSummary,
        keyPoints: generatedPayload.summary.keyTakeaways,
        warnings: generatedPayload.summary.importantWarnings,
        status: "UNDER_REVIEW",
      },
      objectives: generatedPayload.learningObjectives.map((item, index) => ({
        id: `objective-${index + 1}`,
        text: item,
        sourceDocumentId: input.policyDocumentId,
        status: "UNDER_REVIEW",
      })),
      lessons: generatedPayload.lessons.map((item) => ({
        id: item.id,
        title: item.title,
        description: item.description,
        estimatedMinutes: item.estimatedMinutes,
        objectives: item.learningObjectives,
        order: item.order,
        sourceDocumentId: input.policyDocumentId,
        sourceSection: item.sourceReferences[0]?.sourceSection,
        sourceExcerpt: item.sourceReferences[0]?.sourceExcerpt,
        status: "UNDER_REVIEW",
      })),
      quizQuestions: generatedPayload.quizQuestions.map((item) => ({
        id: item.id,
        question: item.question,
        options: item.options,
        correctAnswer: item.correctAnswer,
        explanation: item.explanation,
        difficulty: item.difficulty,
        xpReward: item.xpReward,
        sourceDocumentId: input.policyDocumentId,
        sourceSection: item.sourceReference.sourceSection,
        sourceExcerpt: item.sourceReference.sourceExcerpt,
        status: "UNDER_REVIEW",
      })),
      scenarios: generatedPayload.scenarios.map((item) => ({
        id: item.id,
        title: item.title,
        situation: item.situation,
        options: item.options,
        correctResponse: item.correctResponse,
        explanation: item.explanation,
        learningObjective: item.learningObjective,
        xpReward: item.xpReward,
        sourceDocumentId: input.policyDocumentId,
        sourceSection: item.sourceReference.sourceSection,
        sourceExcerpt: item.sourceReference.sourceExcerpt,
        status: "UNDER_REVIEW",
      })),
      flashcards: generatedPayload.flashcards.map((item) => ({
        id: item.id,
        front: item.front,
        back: item.back,
        category: item.category,
        difficulty: item.difficulty,
        sourceDocumentId: input.policyDocumentId,
        sourceSection: item.sourceReference.sourceSection,
        sourceExcerpt: item.sourceReference.sourceExcerpt,
        status: "UNDER_REVIEW",
      })),
      keyRules: generatedPayload.keyRules.map((item) => ({
        id: item.id,
        rule: item.rule,
        category: item.category,
        sourceDocumentId: input.policyDocumentId,
        sourceSection: item.sourceReference.sourceSection,
        sourceExcerpt: item.sourceReference.sourceExcerpt,
        status: "UNDER_REVIEW",
      })),
      warnings: generatedPayload.grounding.issues.map((item) => item.message),
      status: "UNDER_REVIEW",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    if (!packageValidation.valid) {
      throw new AiContentValidationError(packageValidation.errors.join("; "));
    }

    // Deterministic excerpt verification against the actual source document text.
    const excerptItems = [
      ...generatedPayload.lessons.map((l, i) => ({ label: `Lesson ${i + 1}`, excerpt: l.sourceReferences[0]?.sourceExcerpt })),
      ...generatedPayload.quizQuestions.map((q, i) => ({ label: `Quiz question ${i + 1}`, excerpt: q.sourceReference.sourceExcerpt })),
      ...generatedPayload.scenarios.map((s, i) => ({ label: `Scenario ${i + 1}`, excerpt: s.sourceReference.sourceExcerpt })),
      ...generatedPayload.flashcards.map((f, i) => ({ label: `Flashcard ${i + 1}`, excerpt: f.sourceReference.sourceExcerpt })),
      ...generatedPayload.keyRules.map((r, i) => ({ label: `Key rule ${i + 1}`, excerpt: r.sourceReference.sourceExcerpt })),
    ];
    // sourceText is the complete, unmodified policy_documents.extracted_text (never shortened).
    const excerptErrors = validateSourceExcerpts(excerptItems, sourceText);
    if (excerptErrors.length > 0) {
      throw new AiContentValidationError(`Source excerpt verification failed: ${excerptErrors[0]}`);
    }

    // A key rule may be short, but its (genuine) excerpt must actually be about that rule.
    const relevanceErrors = validateKeyRuleEvidenceRelevance(
      generatedPayload.keyRules.map((r, i) => ({ label: `Key rule ${i + 1}`, rule: r.rule, excerpt: r.sourceReference.sourceExcerpt })),
    );
    if (relevanceErrors.length > 0) {
      throw new AiContentValidationError(`Source excerpt relevance check failed: ${relevanceErrors[0]}`);
    }

    // The grounding call's own citations get the same verification: real, non-trivial passages of
    // the complete source text, never the omission marker.
    const groundingErrors = validateSourceExcerpts(
      generatedPayload.grounding.sourceReferences.map((ref, i) => ({ label: `Grounding reference ${i + 1}`, excerpt: ref.sourceExcerpt })),
      sourceText,
    );
    if (groundingErrors.length > 0) {
      throw new AiContentValidationError(`Grounding reference verification failed: ${groundingErrors[0]}`);
    }

    return generatedPayload;
}

async function failJob(
  jobId: string,
  workerToken: string,
  error: unknown,
  job: ClaimedJob | null,
  providerName: string,
  failureStage: AiJobFailureStage,
  usage: AttemptUsageSummary | null = null
): Promise<AiJobOutcome> {
  const failureCode = error instanceof AiContentValidationError ? error.failureCode
    : error instanceof AiSourceNotReadyError || error instanceof AiJobSourcePinError || error instanceof AiContentProvenanceError ? error.code : undefined;
  reportServerError(error, {
    component: "ai",
    operation: "process_generation_job",
    failure_scope: "background_job",
    provider: providerName,
    job_id: jobId,
    attempt: job?.attempt_count,
    ...(failureCode ? { error_code: failureCode } : {}),
  });

  // The database decides between re-queueing and FAILED from the attempt count,
  // and only applies the change while this worker token still owns the job.
  const { data, error: failError } = await supabaseAdmin.rpc("fail_ai_generation_job", {
    p_job_id: jobId,
    p_worker_token: workerToken,
    p_message: error instanceof AiSourceTextTooLargeError
      ? SOURCE_TEXT_TOO_LARGE_MESSAGE
      : error instanceof AiSourceNotReadyError ? SOURCE_NOT_READY_MESSAGE
      : error instanceof AiJobSourcePinError ? SOURCE_PIN_MESSAGE
      : error instanceof AiJobDeadlineExceededError ? TIME_BUDGET_MESSAGE : FAILED_JOB_MESSAGE,
    p_retryable: !(error instanceof NonRetryableAiJobError),
    p_retry_delay_seconds: AI_JOB_RETRY_DELAY_SECONDS * Math.max(1, job?.attempt_count ?? 1),
  });

  if (failError) {
    // The job stays leased; claim_ai_generation_jobs recovers it once the lease expires.
    reportServerError(failError, {
      component: "ai",
      operation: "update_failed_job_status",
      failure_scope: "background_job",
      provider: providerName,
      job_id: jobId,
    });
    return "error";
  }

  if (data === "QUEUED") {
    return "retry_scheduled";
  }

  if (data !== "FAILED") {
    return "lease_lost";
  }

  if (job) {
    await logAuditOrReport(job.company_id, job.created_by, "AI Generation Failed", jobId, {
      policyId: job.policy_id,
      policyDocumentId: job.policy_document_id,
      failureStage,
      ...(failureCode && !(error instanceof AiSourceNotReadyError) && !(error instanceof AiJobSourcePinError) ? { failureCode } : {}),
      ...(error instanceof AiSourceNotReadyError ? { reason: SOURCE_NOT_READY_CODE, sourceCheck: error.code } : {}),
      ...(error instanceof AiJobSourcePinError ? { reason: error.code } : {}),
      ...(error instanceof AiSourceTextTooLargeError
        ? { reason: SOURCE_TEXT_TOO_LARGE_CODE, source: sourceUsage(error.sourceCharacters, 0) }
        : {}),
      ...(usage ? { usage } : {}),
    }, providerName);
  }

  return "failed";
}

type AttemptUsageSummary = {
  source: AiUsageSource;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number | null;
  model: string;
  providerCalls: number;
  reportedCalls: number;
  /** Stage 2D: reported cached input tokens (null when not reported by every call, or estimated). */
  cachedInputTokens: number | null;
  /** Stage 2D.2: reported cache-write tokens (null when not reported by every call, or estimated). */
  cacheWriteTokens: number | null;
  /** Stage 2D/2D.2: the cost from the rate card, or null; qualifier as stored in cost_qualifier. */
  cost: { basis: AiUsageRecord["costBasis"]; usd: number | null; pricingVersion: string; qualifier: AiUsageRecord["costQualifier"] };
};

/**
 * Records the provider usage of one job attempt in ai_usage_records.
 *
 * Committed attempts are always recorded (falling back to the labelled legacy
 * estimate when the provider reported nothing). Attempts that produced no
 * committed content are recorded only from provider-reported usage, so a failed
 * attempt's row is never an invented number. Bookkeeping errors are reported,
 * never turned into job failures.
 */
async function recordAttemptUsage(input: {
  job: ClaimedJob;
  jobId: string;
  committed: boolean;
  tally: UsageTally;
  providerName: string;
  configuredModel: string;
  estimate?: { inputTokens: number; outputTokens: number };
}): Promise<AttemptUsageSummary | null> {
  const { tally } = input;
  const source = usageSourceOf(tally);
  if (source === "estimated" && (!input.committed || !input.estimate)) {
    return null;
  }

  const tokens = source === "estimated" ? input.estimate! : { inputTokens: tally.inputTokens, outputTokens: tally.outputTokens };
  const model = tally.model ?? (input.providerName === "openai" ? input.configuredModel : input.providerName);
  // Cache reads and writes are only known from complete provider reports; an estimate claims neither.
  const cachedInputTokens = source === "provider_reported" ? tally.cachedInputTokens : null;
  const cacheWriteTokens = source === "provider_reported" ? tally.cacheWriteTokens : null;
  // Stage 2D.2: the token source decides whether a cost may be calculated at all.
  const cost = costColumnsFor({ model, tokenSource: source, inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens, cachedInputTokens, cacheWriteTokens });
  const summary: AttemptUsageSummary = {
    source,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    totalTokens: source === "provider_reported" ? tally.totalTokens : null,
    model,
    providerCalls: tally.providerCalls,
    reportedCalls: tally.reportedCalls,
    cachedInputTokens,
    cacheWriteTokens,
    cost: { basis: cost.costBasis, usd: cost.estimatedCost, pricingVersion: cost.pricingVersion, qualifier: cost.costQualifier },
  };

  try {
    await recordAiUsage({
      companyId: input.job.company_id,
      userId: input.job.created_by,
      policyId: input.job.policy_id,
      operation: `${input.committed ? "generate_content" : "generate_content_failed"}:${source}`,
      model: summary.model,
      inputTokens: summary.inputTokens,
      outputTokens: summary.outputTokens,
      estimatedCost: cost.estimatedCost,
      costBasis: cost.costBasis,
      costQualifier: cost.costQualifier,
      pricingVersion: cost.pricingVersion,
    });
  } catch (usageError) {
    reportServerError(usageError, {
      component: "ai",
      operation: "record_ai_usage",
      failure_scope: "background_job",
      provider: input.providerName,
      job_id: input.jobId,
    });
  }

  return summary;
}

/**
 * Processes one job previously claimed with claim_ai_generation_jobs. The job,
 * policy, and document are loaded from the database, and every state change is
 * conditional on workerToken still owning the job, so a worker whose lease was
 * reclaimed can never overwrite a newer attempt.
 */
export async function processAiGenerationJob(input: {
  jobId: string;
  workerToken: string;
  /** Epoch ms after which no further paid provider call may start. Defaults to a full job budget. */
  deadline?: number;
  now?: () => number;
}): Promise<AiJobOutcome> {
  const now = input.now ?? Date.now;
  const deadline = input.deadline ?? now() + AI_JOB_TIME_BUDGET_MS;
  const checkDeadline = () => {
    if (now() > deadline) {
      throw new AiJobDeadlineExceededError();
    }
  };
  const ensureCallBudget = () => {
    if (deadline - now() < AI_JOB_MIN_PROVIDER_CALL_BUDGET_MS) {
      throw new AiJobDeadlineExceededError();
    }
  };
  let providerName = "unknown";
  let job: ClaimedJob | null = null;
  let failureStage: AiJobFailureStage = "setup";
  const tally = createUsageTally();
  const configuredModel = process.env.OPENAI_MODEL || "gpt-4.1-mini";

  try {
    job = await loadOwnedJob(input.jobId, input.workerToken);
    const context = await loadJobSource(job);

    const provider = getAIProvider();
    providerName = provider.constructor.name === "OpenAIProvider" ? "openai" : "mock";
    // Bounds every provider request (timeouts, SDK retry, abort) by this attempt's deadline.
    provider.setRequestBudget?.({ deadline, now });
    // The complete extracted text, unmodified: loadJobSource has already refused anything longer
    // than SOURCE_TEXT_CHAR_BUDGET, so nothing is ever cut to fit.
    const sourceText = context.sourceText;

    const generatedPayload = await generateContentPackage({
      jobId: input.jobId,
      workerToken: input.workerToken,
      provider,
      policyDocumentId: job.policy_document_id,
      policyTitle: context.policyTitle,
      sourceText,
      checkDeadline,
      ensureCallBudget,
      tally,
      setFailureStage: (stage) => {
        failureStage = stage;
      },
    });

    failureStage = "persistence";
    const result = await completeJob(input.jobId, input.workerToken, generatedPayload, job, context.provenance);
    if (result === "already_completed") {
      return "already_completed";
    }

    // Content and status are committed; bookkeeping failures are reported, never turned into job failures.
    const usage = await recordAttemptUsage({
      job,
      jobId: input.jobId,
      committed: true,
      tally,
      providerName,
      configuredModel,
      estimate: {
        inputTokens: Math.max(1, Math.ceil(sourceText.length / 4)),
        outputTokens: Math.max(1, Math.ceil(JSON.stringify(generatedPayload).length / 4)),
      },
    });

    await logAuditOrReport(job.company_id, job.created_by, "AI Generation Completed", input.jobId, {
      policyId: job.policy_id,
      policyDocumentId: job.policy_document_id,
      source: sourceUsage(sourceText.length, sourceText.length),
      ...(usage ? { usage } : {}),
    }, providerName);

    return "completed";
  } catch (error) {
    // Paid requests made before the failure are still recorded (provider-reported usage only).
    const usage = job && tally.providerCalls > 0
      ? await recordAttemptUsage({ job, jobId: input.jobId, committed: false, tally, providerName, configuredModel })
      : null;

    if (error instanceof AiJobLeaseLostError) {
      reportServerError(error, {
        component: "ai",
        operation: "process_generation_job",
        failure_scope: "background_job",
        outcome: "lease_lost",
        provider: providerName,
        job_id: input.jobId,
      });
      return "lease_lost";
    }

    return failJob(input.jobId, input.workerToken, error, job, providerName, failureStage, usage);
  }
}

export type AiWorkerRunSummary = { claimed: number } & Record<AiJobOutcome, number>;

/**
 * Cron worker entry point: claims and processes jobs one at a time until the
 * per-run job limit or claim window is reached. Invalid AI provider configuration
 * throws AIProviderConfigurationError before any job is claimed, so no attempt is spent.
 */
export async function processQueuedAiGenerationJobs(options: {
  maxJobs?: number;
  claimWindowMs?: number;
  jobTimeBudgetMs?: number;
  runBudgetMs?: number;
  now?: () => number;
} = {}): Promise<AiWorkerRunSummary> {
  assertAIProviderConfiguration();
  const maxJobs = options.maxJobs ?? AI_WORKER_MAX_JOBS_PER_RUN;
  const claimWindowMs = options.claimWindowMs ?? AI_WORKER_CLAIM_WINDOW_MS;
  const jobTimeBudgetMs = options.jobTimeBudgetMs ?? AI_JOB_TIME_BUDGET_MS;
  const runBudgetMs = options.runBudgetMs ?? AI_WORKER_RUN_BUDGET_MS;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const summary: AiWorkerRunSummary = {
    claimed: 0,
    completed: 0,
    already_completed: 0,
    retry_scheduled: 0,
    failed: 0,
    lease_lost: 0,
    error: 0,
  };

  while (summary.claimed < maxJobs && now() - startedAt < claimWindowMs) {
    // A fresh token per claim: ownership belongs to one job attempt, not to the run.
    const workerToken = randomUUID();
    const { data, error } = await supabaseAdmin.rpc("claim_ai_generation_jobs", {
      p_worker_token: workerToken,
      p_batch_size: 1,
      p_lease_seconds: AI_JOB_LEASE_SECONDS,
    });

    if (error) {
      throw new Error(`Failed to claim AI generation jobs: ${error.message}`);
    }

    const claimed = (Array.isArray(data) ? data : []) as Array<{ id: string }>;
    if (claimed.length === 0) {
      break;
    }

    summary.claimed += 1;
    const deadline = Math.min(now() + jobTimeBudgetMs, startedAt + runBudgetMs);
    const outcome = await processAiGenerationJob({ jobId: claimed[0].id, workerToken, deadline, now });
    summary[outcome] += 1;
  }

  return summary;
}
