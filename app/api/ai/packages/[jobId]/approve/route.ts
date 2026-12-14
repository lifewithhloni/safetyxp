import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  reportUnexpectedApiError,
  requireAuthenticatedRole,
  safeErrorResponse,
  safeForbiddenOrNotFound,
} from "@/lib/security/api-security";
import { normaliseUuid } from "@/services/ai/ai-package-read.service";
import {
  AiPackageReviewError,
  aiPackageReviewErrorResponseBody,
  approveAiPackage,
  parseApprovePackageBody,
} from "@/services/ai/ai-package-review.service";

/**
 * Phase 8 Stage R10.2-3: POST /api/ai/packages/[jobId]/approve.
 *
 * Approves all nine rows of one AI-generated training package of the caller's own company, through
 * the trusted package review service (approveAiPackage) and the migration 038 database function.
 * Body: { requestId, packageDigest, groundingAcknowledgement? } and nothing else. The actor and the
 * company come only from the verified profile. Never publishes, never reviews a single row, never
 * calls the legacy per-row endpoint or any AI provider. Every response is Cache-Control: no-store.
 */

function noStore<T extends Response>(response: T): T {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const csrfBlocked = enforceSameOriginForMutations(request);
  if (csrfBlocked) {
    return noStore(csrfBlocked);
  }

  const rateLimited = enforceRateLimit({ request, key: "ai-package-approve", maxRequests: 30, windowMs: 60_000 });
  if (rateLimited) {
    return noStore(rateLimited);
  }

  const auth = await requireAuthenticatedRole(["admin", "super_admin"]);
  if (auth.response) {
    return noStore(auth.response);
  }
  if (!auth.profile) {
    return noStore(safeErrorResponse(401, "Unauthorized."));
  }

  const jobId = normaliseUuid((await params).jobId);
  if (!jobId) {
    return noStore(safeForbiddenOrNotFound());
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return noStore(NextResponse.json({ success: false, outcome: "invalid_request", error: "Request body must be valid JSON." }, { status: 400 }));
  }

  try {
    const input = parseApprovePackageBody(body);
    const outcome = await approveAiPackage({
      reviewer: { actorId: auth.profile.id, companyId: auth.profile.company_id, role: auth.profile.role },
      jobId,
      ...input,
    });
    return noStore(NextResponse.json({ success: true, result: outcome }, { status: 200 }));
  } catch (error) {
    if (error instanceof AiPackageReviewError) {
      const { status, body: errorBody } = aiPackageReviewErrorResponseBody(error);
      return noStore(NextResponse.json(errorBody, { status }));
    }
    reportUnexpectedApiError(error, "ai_package_approve");
    return noStore(safeErrorResponse(500, "The decision could not be completed."));
  }
}
