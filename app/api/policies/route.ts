import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  requireAuthenticatedRole,
  reportUnexpectedApiError,
  safeErrorResponse,
} from "@/lib/security/api-security";
import { createCompanyPolicy, PolicyManagementError } from "@/services/admin/policy-management.service";

// A title (200) and description (2,000) fit comfortably; anything larger is not a policy request.
const MAX_BODY_BYTES = 16 * 1024;

/**
 * Creates a draft policy for the authenticated administrator's company. The response's policy id
 * is used next with POST /api/policies/{policyId}/documents/upload.
 */
export async function POST(request: NextRequest) {
  const csrfBlocked = enforceSameOriginForMutations(request);
  if (csrfBlocked) return csrfBlocked;

  const rateLimited = enforceRateLimit({
    request,
    key: "policy-create",
    maxRequests: 10,
    windowMs: 60_000,
  });
  if (rateLimited) return rateLimited;

  try {
    const auth = await requireAuthenticatedRole(["admin", "super_admin"]);
    if (auth.response) return auth.response;
    if (!auth.profile) return safeErrorResponse(401, "Unauthorized.");
    if (!auth.profile.company_id) return safeErrorResponse(403, "Forbidden.");

    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (declaredLength > MAX_BODY_BYTES) {
      return safeErrorResponse(413, "Request body is too large.");
    }

    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) {
      return safeErrorResponse(413, "Request body is too large.");
    }

    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return safeErrorResponse(400, "Request body must be valid JSON.");
    }

    // Company and creator come only from the verified profile; the body supplies title/description.
    const policy = await createCompanyPolicy({ id: auth.profile.id, company_id: auth.profile.company_id }, body);

    return NextResponse.json({ policy }, { status: 201 });
  } catch (error) {
    if (error instanceof PolicyManagementError) {
      if (error.code === "invalid") return safeErrorResponse(400, error.message);
      if (error.code === "forbidden") return safeErrorResponse(403, "Forbidden.");
    }
    reportUnexpectedApiError(error, "create_policy");
    return safeErrorResponse(500, "Policy could not be created.");
  }
}
