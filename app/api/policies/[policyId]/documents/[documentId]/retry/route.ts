import { NextResponse, type NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  reportUnexpectedApiError,
  requireAuthenticatedRole,
  safeErrorResponse,
  safeForbiddenOrNotFound,
} from "@/lib/security/api-security";
import { retryPolicyDocumentExtraction } from "@/services/ai/policy-document-retry.service";

// Same budget as the upload route, which extracts inline too.
export const maxDuration = 60;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Fixed, content-free responses. "Not eligible" covers every document this request cannot claim. */
export const POLICY_DOCUMENT_RETRY_MESSAGES = {
  notEligible: "This document can't be retried right now. It may still be processing or already extracted.",
  failed: "The document could not be retried. Please try again later.",
} as const;

/**
 * POST /api/policies/{policyId}/documents/{documentId}/retry (recovery stage R4b).
 * Re-runs extraction for a failed or interrupted document of the admin's own company. The body is
 * ignored: the company comes from the verified profile and the ids from the path.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ policyId: string; documentId: string }> },
) {
  const csrfBlocked = enforceSameOriginForMutations(request);
  if (csrfBlocked) return csrfBlocked;

  const rateLimited = enforceRateLimit({ request, key: "policy-document-retry", maxRequests: 10, windowMs: 60_000 });
  if (rateLimited) return rateLimited;

  try {
    const auth = await requireAuthenticatedRole(["admin", "super_admin"]);
    if (auth.response) return auth.response;
    if (!auth.profile) return safeErrorResponse(401, "Unauthorized.");

    const { policyId, documentId } = await params;
    if (!UUID_PATTERN.test(policyId ?? "") || !UUID_PATTERN.test(documentId ?? "")) return safeForbiddenOrNotFound();

    // The policy must be the admin's company's, as for uploads.
    const { data: policy, error: policyError } = await supabaseAdmin
      .from("policies")
      .select("id, company_id")
      .eq("id", policyId)
      .eq("company_id", auth.profile.company_id)
      .maybeSingle();
    if (policyError || !policy) return safeForbiddenOrNotFound();

    const outcome = await retryPolicyDocumentExtraction({
      policyDocumentId: documentId,
      companyId: auth.profile.company_id,
      policyId,
      requestedBy: auth.profile.id,
    });

    switch (outcome.kind) {
      case "not_eligible":
        return safeErrorResponse(409, POLICY_DOCUMENT_RETRY_MESSAGES.notEligible);
      case "failed":
        return NextResponse.json(
          { success: true, documentId, extractionStatus: "failed", ...(outcome.failureCode ? { failureCode: outcome.failureCode } : {}) },
          { status: 200 },
        );
      case "extracted":
        return NextResponse.json(
          {
            success: true,
            documentId,
            extractionStatus: "ready",
            structureStatus: outcome.structureStatus,
            jobId: outcome.job.status === "held" ? outcome.job.jobId : null,
            jobStatus: outcome.job.status,
          },
          { status: 200 },
        );
    }
  } catch (error) {
    reportUnexpectedApiError(error, "retry_policy_document_extraction");
    return safeErrorResponse(500, POLICY_DOCUMENT_RETRY_MESSAGES.failed);
  }
}
