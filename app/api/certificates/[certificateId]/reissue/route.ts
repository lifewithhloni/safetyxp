import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  CertificateOperationInProgressError,
  CertificateReissueError,
  isReissueReasonCode,
  reissueCertificate,
  type CertificateReissueErrorCode,
} from "@/services/certificates/certificate.service";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  reportUnexpectedApiError,
  requireAuthenticatedRole,
  safeErrorResponse,
  safeForbiddenOrNotFound,
} from "@/lib/security/api-security";

// The shared certificate issuance lock requires every holder to finish within 120 seconds.
export const maxDuration = 60;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const REISSUE_ERROR_STATUS: Record<CertificateReissueErrorCode, number> = {
  invalid_reason: 400,
  forbidden: 403,
  not_found: 404,
  not_reissuable: 409,
  expired: 409,
  evidence_incomplete: 409,
  conflicting_certificate: 409,
  config_error: 500,
  lookup_failed: 500,
  evidence_unverifiable: 500,
  cleanup_audit_failed: 500,
  replacement_not_issued: 500,
  replacement_outcome_unknown: 500,
  replacement_issued_audit_incomplete: 500,
  replacement_issued_original_not_revoked: 500,
  replacement_issued_original_state_unknown: 500,
  completed_with_audit_gap: 500,
};

function invalidRequest(message: string) {
  return NextResponse.json({ ok: false, outcome: "invalid_request", error: message }, { status: 400 });
}

function reissueErrorResponse(error: CertificateReissueError) {
  return NextResponse.json(
    {
      ok: false,
      outcome: error.code,
      error: error.message,
      ...(error.replacementCertificateId ? { replacementCertificateId: error.replacementCertificateId } : {}),
      ...(error.originalCertificateId ? { originalCertificateId: error.originalCertificateId } : {}),
      ...(error.failedChecks ? { failedChecks: error.failedChecks } : {}),
    },
    { status: REISSUE_ERROR_STATUS[error.code] }
  );
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ certificateId: string }> }
) {
  const csrfBlocked = enforceSameOriginForMutations(request);
  if (csrfBlocked) {
    return csrfBlocked;
  }

  const rateLimited = enforceRateLimit({
    request,
    key: "certificate-reissue",
    maxRequests: 10,
    windowMs: 60_000,
  });

  if (rateLimited) {
    return rateLimited;
  }

  const auth = await requireAuthenticatedRole(["admin", "super_admin"]);
  if (auth.response) {
    return auth.response;
  }
  if (!auth.profile) {
    return safeErrorResponse(401, "Unauthorized.");
  }

  const { certificateId } = await params;
  if (!UUID_PATTERN.test(certificateId)) {
    return safeForbiddenOrNotFound();
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return invalidRequest("Request body must be valid JSON.");
  }

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return invalidRequest("Request body must be a JSON object.");
  }

  const fields = Object.keys(body);
  if (fields.length !== 1 || fields[0] !== "reasonCode") {
    return invalidRequest("Only a reasonCode may be supplied.");
  }

  const { reasonCode } = body as { reasonCode: unknown };
  if (!isReissueReasonCode(reasonCode)) {
    return invalidRequest("A valid reissue reason code is required.");
  }

  try {
    const result = await reissueCertificate(certificateId, auth.profile.id, reasonCode);
    return NextResponse.json({
      ok: true,
      certificate: result.certificate,
      supersededCertificateId: result.supersededCertificateId,
      auditWarnings: result.auditWarnings,
    });
  } catch (error) {
    if (error instanceof CertificateOperationInProgressError) {
      return NextResponse.json(
        { ok: false, outcome: "operation_in_progress", error: error.message },
        { status: 409 }
      );
    }
    if (error instanceof CertificateReissueError) {
      return reissueErrorResponse(error);
    }

    reportUnexpectedApiError(error, "reissue_certificate");
    return safeErrorResponse(500, "Certificate reissue failed.");
  }
}
