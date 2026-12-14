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
  AiPackageMaterializationError,
  aiPackageMaterializationErrorResponseBody,
  materializeAiPackage,
  parseMaterializePackageBody,
} from "@/services/ai/ai-package-materialization.service";

/**
 * Phase 10 Stage R10.3-2D.3: POST /api/ai/packages/[jobId]/materialize.
 *
 * Copies the employee-facing content of one APPROVED AI package of the caller's own company into one
 * DRAFT campaign of that company, through the trusted materialisation service and the migration 042
 * database function. Body: { campaignId } and nothing else; the package content is never accepted
 * from the client. The actor and the company come only from the verified profile. Never publishes the
 * campaign and never returns package content. Every response is Cache-Control: no-store.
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

  const rateLimited = enforceRateLimit({ request, key: "ai-package-materialize", maxRequests: 30, windowMs: 60_000 });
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
    const { campaignId } = parseMaterializePackageBody(body);
    const outcome = await materializeAiPackage({
      actor: { actorId: auth.profile.id, companyId: auth.profile.company_id, role: auth.profile.role },
      jobId,
      campaignId,
    });
    return noStore(NextResponse.json({ success: true, result: outcome }, { status: outcome.created ? 201 : 200 }));
  } catch (error) {
    if (error instanceof AiPackageMaterializationError) {
      const { status, body: errorBody } = aiPackageMaterializationErrorResponseBody(error);
      return noStore(NextResponse.json(errorBody, { status }));
    }
    reportUnexpectedApiError(error, "ai_package_materialize");
    return noStore(safeErrorResponse(500, "The package could not be added to the campaign."));
  }
}
