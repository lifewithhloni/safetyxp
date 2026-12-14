import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  enforceRateLimit,
  reportUnexpectedApiError,
  requireAuthenticatedRole,
  safeErrorResponse,
  safeForbiddenOrNotFound,
} from "@/lib/security/api-security";
import { normaliseUuid, readAiPackage } from "@/services/ai/ai-package-read.service";

/**
 * Phase 8 Stage R10.1B: GET /api/ai/packages/[jobId], read-only.
 *
 * Returns one AI-generated training package of the caller's own company for administrator review:
 * metadata, the nine content rows with their real statuses, provenance, source integrity, the R9.5
 * grounding decision and the package's review eligibility. It never approves, rejects, publishes,
 * regenerates or writes anything. Another company's job, a missing job and a malformed id all get
 * the same 404. Every response is marked Cache-Control: no-store.
 *
 * No same-origin check: GET is exempt by the project's convention (enforceSameOriginForMutations)
 * and this route has no side effects; no CORS headers are sent.
 */

function noStore<T extends Response>(response: T): T {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const rateLimited = enforceRateLimit({ request, key: "ai-package-read", maxRequests: 60, windowMs: 60_000 });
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

  // Stage R10.2-1: validated before any database access and normalised to lowercase, so an
  // uppercase or mixed-case id finds the same package as its lowercase form.
  const jobId = normaliseUuid((await params).jobId);
  if (!jobId) {
    return noStore(safeForbiddenOrNotFound());
  }

  try {
    // The company id comes only from the verified profile, never from the request.
    const result = await readAiPackage({ jobId, verifiedCompanyId: auth.profile.company_id });
    if (result.kind === "not_found") {
      return noStore(safeForbiddenOrNotFound());
    }
    return noStore(NextResponse.json({ success: true, ...result.view }, { status: 200 }));
  } catch (error) {
    reportUnexpectedApiError(error, "ai_package_read");
    return noStore(safeErrorResponse(500, "The package could not be loaded."));
  }
}
