import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  enforceRateLimit,
  reportUnexpectedApiError,
  requireAuthenticatedRole,
  safeErrorResponse,
} from "@/lib/security/api-security";
import {
  FailedJobsInputError,
  parseFailedJobsQuery,
  readFailedAiJobs,
} from "@/services/ai/ai-failed-jobs.service";

/**
 * Phase 8 Stage R10.1C: GET /api/ai/jobs?limit=20&cursor=<opaque>, read-only.
 *
 * Lists the caller's own company's FAILED AI generation jobs with safe, allowlisted diagnostics.
 * Admins and super-admins only (super-admins are company-scoped, decision K4). The company id comes
 * only from the verified profile; any query parameter other than limit and cursor is refused.
 * Every response is marked Cache-Control: no-store. No same-origin check or CORS headers: GET is
 * exempt by the project's convention and this route has no side effects.
 */

function noStore<T extends Response>(response: T): T {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(request: NextRequest) {
  const rateLimited = enforceRateLimit({ request, key: "ai-failed-jobs", maxRequests: 60, windowMs: 60_000 });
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

  try {
    const { limit, cursor } = parseFailedJobsQuery(request.nextUrl.searchParams);
    const page = await readFailedAiJobs({ verifiedCompanyId: auth.profile.company_id, limit, cursor });
    return noStore(NextResponse.json({ success: true, jobs: page.jobs, pagination: page.pagination }, { status: 200 }));
  } catch (error) {
    if (error instanceof FailedJobsInputError) {
      return noStore(safeErrorResponse(400, error.message));
    }
    reportUnexpectedApiError(error, "ai_failed_jobs_read");
    return noStore(safeErrorResponse(500, "Failed jobs could not be loaded."));
  }
}
