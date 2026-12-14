import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  enforceRateLimit,
  reportUnexpectedApiError,
  requireAuthenticatedRole,
  safeErrorResponse,
} from "@/lib/security/api-security";
import {
  PackageListInputError,
  parsePackageListQuery,
  readAiPackageList,
} from "@/services/ai/ai-package-list.service";

/**
 * Phase 10 Stage R10.3-2B: GET /api/ai/packages?view=review|in_progress|decided&limit=20&cursor=<opaque>,
 * read-only.
 *
 * Lists the caller's own company's AI generation packages for the administrator review queue, with
 * allowlisted summary fields only (no content, source text, storage paths, pins, hashes or raw audit
 * metadata). FAILED jobs stay with GET /api/ai/jobs. Admins and super-admins only (super-admins are
 * company-scoped, decision K4). The company id comes only from the verified profile; any query
 * parameter other than view, limit and cursor is refused. Every response is marked
 * Cache-Control: no-store. No same-origin check or CORS headers: GET is exempt by the project's
 * convention and this route has no side effects.
 */

function noStore<T extends Response>(response: T): T {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(request: NextRequest) {
  const rateLimited = enforceRateLimit({ request, key: "ai-package-list", maxRequests: 60, windowMs: 60_000 });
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
    const { view, limit, cursor } = parsePackageListQuery(request.nextUrl.searchParams);
    const page = await readAiPackageList({ verifiedCompanyId: auth.profile.company_id, view, limit, cursor });
    return noStore(NextResponse.json(
      { success: true, view: page.view, packages: page.packages, pagination: page.pagination },
      { status: 200 }
    ));
  } catch (error) {
    if (error instanceof PackageListInputError) {
      return noStore(safeErrorResponse(400, error.message));
    }
    reportUnexpectedApiError(error, "ai_package_list_read");
    return noStore(safeErrorResponse(500, "Packages could not be loaded."));
  }
}
