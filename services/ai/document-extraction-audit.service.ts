import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { DocumentExtractionError, type DocumentExtractionFailureCode } from "@/lib/uploads/document-extraction-failure";

/**
 * Keeps the reason for a failed extraction in the existing audit_logs table (policy_documents stores
 * only "failed"). One event per attempt that really saved the document as "failed"; a superseded
 * attempt, or one whose status could not be saved, writes nothing. IDs and a fixed code only: no file
 * name, storage path, document text or parser message. Never throws: a missing audit event must not
 * change the outcome of the upload or retry.
 *
 * Returns the failure code for the caller's response, or undefined for an error of another kind.
 */
export async function recordExtractionFailure(
  error: unknown,
  context: {
    policyDocumentId: string;
    policyId: string;
    /** Both from the verified profile of the signed-in administrator. */
    companyId: string;
    userId: string;
    trigger: "upload" | "retry";
  },
): Promise<DocumentExtractionFailureCode | undefined> {
  if (!(error instanceof DocumentExtractionError)) return undefined;
  if (!error.markedFailed) return error.code;

  try {
    const { error: auditError } = await supabaseAdmin.from("audit_logs").insert({
      company_id: context.companyId,
      user_id: context.userId,
      action: "Document Extraction Failed",
      entity_type: "policy_document",
      entity_id: context.policyDocumentId,
      metadata: { policyId: context.policyId, failureCode: error.code, trigger: context.trigger },
    });
    if (auditError) throw new Error("audit insert failed");
  } catch {
    reportServerError(new Error("The extraction failure could not be written to the audit log."), {
      component: "document_processing",
      operation: "audit_extraction_failure",
      failure_scope: "persistence",
    });
  }
  return error.code;
}
