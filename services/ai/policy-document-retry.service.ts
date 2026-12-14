import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { extractAndPersistDocumentText } from "@/services/ai/document-analysis.service";
import { createAiGenerationJob } from "@/services/ai/ai-job.service";
import { recordExtractionFailure } from "@/services/ai/document-extraction-audit.service";
import type { DocumentExtractionFailureCode } from "@/lib/uploads/document-extraction-failure";

/**
 * Recovery stage R4b: manual retry of a failed or interrupted policy document extraction.
 *
 *   1. claim_policy_document_extraction (migration 031) is the only gate. One returned row means this
 *      request owns the attempt (the row is now "extracting" with a fresh processing_started_at, the
 *      attempt token); no row means not eligible: missing, another company's or policy's, ready,
 *      still within its 10-minute processing window, or claimed by a concurrent request.
 *   2. The row's own storage_path and file_type are read; extractAndPersistDocumentText then reads the
 *      stored object through R2 (readValidatedStoredPolicyDocument: canonical path, capped stream,
 *      recorded size and type, upload signature checks) and runs the unchanged v2 extraction and G2c
 *      persistence, with every status write scoped to this attempt's token.
 *   3. Only after the text is saved and the structure row is written is the held AI job created or
 *      reused (requestGeneration: false; nothing is generated).
 * The company and policy come from the caller's verified profile and the route path, never a body.
 * Failures are reported by fixed codes, never document content.
 */

export type PolicyDocumentRetryOutcome =
  | { kind: "not_eligible" }
  | { kind: "failed"; documentId: string; stage: "record" | "extraction"; failureCode?: DocumentExtractionFailureCode }
  | {
      kind: "extracted";
      documentId: string;
      structureStatus: "ready" | "failed" | "not_persisted";
      job: { status: "held"; jobId: string } | { status: "not_created" };
    };

export class PolicyDocumentRetryError extends Error {
  constructor(readonly code: "claim_failed") {
    super(`The policy document retry could not be started (${code}).`);
    this.name = "PolicyDocumentRetryError";
  }
}

type ClaimRow = { policy_document_id: string; processing_started_at: string };

const report = (error: unknown, operation: string, errorCode: string) =>
  reportServerError(error, { component: "document_processing", operation, failure_scope: "retry", error_code: errorCode });

/** Marks this attempt failed, only while the row is still this attempt's (never a later one's). */
async function markAttemptFailed(input: { policyDocumentId: string; companyId: string; policyId: string }, processingStartedAt: string) {
  const { error } = await supabaseAdmin
    .from("policy_documents")
    .update({ processing_status: "failed" })
    .eq("id", input.policyDocumentId)
    .eq("company_id", input.companyId)
    .eq("policy_id", input.policyId)
    .eq("processing_status", "extracting")
    .eq("processing_started_at", processingStartedAt)
    .select("id");
  if (error) report(new Error("The retry attempt could not be marked failed."), "mark_retry_failed", "retry_status_write_failed");
}

export async function retryPolicyDocumentExtraction(input: {
  policyDocumentId: string;
  /** From the verified profile of the requesting admin. */
  companyId: string;
  /** From the route path; the claim requires the document to belong to it and to the company. */
  policyId: string;
  /** The verified profile id of the requesting admin (the held job's creator). */
  requestedBy: string;
}): Promise<PolicyDocumentRetryOutcome> {
  // 1. Atomic claim: the database decides eligibility and serialises concurrent requests.
  const { data: claimed, error: claimError } = await supabaseAdmin.rpc("claim_policy_document_extraction", {
    p_policy_document_id: input.policyDocumentId,
    p_company_id: input.companyId,
    p_policy_id: input.policyId,
  });
  if (claimError) {
    report(new Error("The retry claim failed."), "claim_policy_document_extraction", "retry_claim_failed");
    throw new PolicyDocumentRetryError("claim_failed");
  }
  const rows = (Array.isArray(claimed) ? claimed : []) as ClaimRow[];
  if (rows.length !== 1 || rows[0]?.policy_document_id !== input.policyDocumentId || typeof rows[0]?.processing_started_at !== "string") {
    return { kind: "not_eligible" };
  }
  const attempt = { processingStartedAt: rows[0].processing_started_at };

  // 2. The row's own storage path and type (R2 re-reads and checks the full row before downloading).
  const { data: documents, error: readError } = await supabaseAdmin
    .from("policy_documents")
    .select("id, storage_path, file_type")
    .eq("id", input.policyDocumentId)
    .eq("company_id", input.companyId)
    .eq("policy_id", input.policyId);
  const document = Array.isArray(documents) && documents.length === 1 ? (documents[0] as { storage_path: unknown; file_type: unknown }) : null;
  if (readError || !document || typeof document.storage_path !== "string" || typeof document.file_type !== "string") {
    report(new Error("The claimed document could not be read."), "read_retry_document", "retry_record_unreadable");
    await markAttemptFailed(input, attempt.processingStartedAt);
    return { kind: "failed", documentId: input.policyDocumentId, stage: "record" };
  }

  // 3. R2 validated read, v2 extraction and G2c persistence, scoped to this attempt. On any failure
  //    the service marks this attempt "failed" (and reports it), so the document stays retryable.
  let extracted: Awaited<ReturnType<typeof extractAndPersistDocumentText>>;
  try {
    extracted = await extractAndPersistDocumentText({
      policyDocumentId: input.policyDocumentId,
      storagePath: document.storage_path,
      fileType: document.file_type,
      attempt,
    });
  } catch (extractionError) {
    const failureCode = await recordExtractionFailure(extractionError, {
      policyDocumentId: input.policyDocumentId,
      policyId: input.policyId,
      companyId: input.companyId,
      userId: input.requestedBy,
      trigger: "retry",
    });
    return { kind: "failed", documentId: input.policyDocumentId, stage: "extraction", ...(failureCode ? { failureCode } : {}) };
  }

  const persistence = extracted.structurePersistence;
  if (persistence.status !== "persisted") {
    // G2c semantics: the text and metadata are saved and the document is "ready"; the structure row
    // was not written (already reported by persistDocumentStructure). No job without a structure row.
    return { kind: "extracted", documentId: input.policyDocumentId, structureStatus: "not_persisted", job: { status: "not_created" } };
  }

  // 4. Held job: created or the existing active one reused; generation is never requested.
  try {
    const { jobId } = await createAiGenerationJob({
      companyId: input.companyId,
      policyId: input.policyId,
      policyDocumentId: input.policyDocumentId,
      createdBy: input.requestedBy,
      requestGeneration: false,
    });
    return { kind: "extracted", documentId: input.policyDocumentId, structureStatus: persistence.structureStatus, job: { status: "held", jobId } };
  } catch {
    report(new Error("The held AI job could not be created after a retry."), "create_held_ai_job_after_retry", "retry_job_not_created");
    return { kind: "extracted", documentId: input.policyDocumentId, structureStatus: persistence.structureStatus, job: { status: "not_created" } };
  }
}
