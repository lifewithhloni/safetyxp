import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  enforceRateLimit,
  reportUnexpectedApiError,
  requireAuthenticatedRole,
  safeErrorResponse,
  safeForbiddenOrNotFound,
} from "@/lib/security/api-security";
import { normaliseUuid } from "@/services/ai/ai-package-read.service";
import { readAiPackageHistory } from "@/services/ai/ai-package-history.service";

/**
 * Phase 10 Stage R10.3-2B: GET /api/ai/packages/[jobId]/history, read-only.
 *
 * The chronological package review decisions (migration 038) of one AI generation job of the caller's
 * own company: decision, previous and new status, reviewer display name, time, rejection reason and
 * grounding acknowledgement. Never hashes, pins, content ids, user ids or raw audit metadata, and never
 * the legacy per-row review history. Another company's job, a missing job and a malformed id all get
 * the same 404. Admins and super-admins only. Every response is marked Cache-Control: no-store. No
 * same-origin check or CORS headers: GET is exempt by the project's convention and this route has no
 * side effects.
 */

function noStore<T extends Response>(response: T): T {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const rateLimited = enforceRateLimit({ request, key: "ai-package-history", maxRequests: 60, windowMs: 60_000 });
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

  // Validated before any database access and normalised to lowercase.
  const jobId = normaliseUuid((await params).jobId);
  if (!jobId) {
    return noStore(safeForbiddenOrNotFound());
  }
  if (request.nextUrl.searchParams.size > 0) {
    return noStore(safeErrorResponse(400, "Invalid query parameters."));
  }

  try {
    const result = await readAiPackageHistory({ jobId, verifiedCompanyId: auth.profile.company_id });
    if (result.kind === "not_found") {
      return noStore(safeForbiddenOrNotFound());
    }
    return noStore(NextResponse.json({ success: true, ...result.history }, { status: 200 }));
  } catch (error) {
    reportUnexpectedApiError(error, "ai_package_history_read");
    return noStore(safeErrorResponse(500, "The package history could not be loaded."));
  }
}
