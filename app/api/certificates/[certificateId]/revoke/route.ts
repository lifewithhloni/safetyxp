import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  CertificateRevocationError,
  isRevocationReasonCode,
  revokeCertificate,
  type CertificateRevocationErrorCode,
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

const REVOCATION_ERROR_STATUS: Record<CertificateRevocationErrorCode, number> = {
  invalid_reason_code: 400,
  forbidden: 403,
  not_found: 404,
  already_revoked: 409,
  not_revocable: 409,
  operation_in_progress: 409,
  audit_unavailable: 503,
  lookup_failed: 500,
  revocation_failed: 500,
  revocation_state_unknown: 500,
  revoked_audit_incomplete: 500,
};

function invalidRequest(message: string) {
  return NextResponse.json({ ok: false, outcome: "invalid_request", error: message }, { status: 400 });
}

function revocationErrorResponse(error: CertificateRevocationError) {
  return NextResponse.json(
    {
      ok: false,
      outcome: error.code,
      error: error.message,
      // A partial outcome: the certificate is revoked even though the request did not fully succeed.
      ...(error.code === "revoked_audit_incomplete" ? { revoked: true } : {}),
      ...(error.certificateId ? { certificateId: error.certificateId } : {}),
    },
    { status: REVOCATION_ERROR_STATUS[error.code] }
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
    key: "certificate-revoke",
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
  if (!isRevocationReasonCode(reasonCode)) {
    return invalidRequest("A valid revocation reason code is required.");
  }

  try {
    const certificate = await revokeCertificate(certificateId, auth.profile.id, reasonCode);
    return NextResponse.json({ ok: true, certificate });
  } catch (error) {
    if (error instanceof CertificateRevocationError) {
      return revocationErrorResponse(error);
    }

    reportUnexpectedApiError(error, "revoke_certificate");
    return safeErrorResponse(500, "Certificate revocation failed.");
  }
}
