import "server-only";
import type { NextRequest } from "next/server";
import { enforceRateLimit, enforceSameOriginForMutations, reportUnexpectedApiError } from "@/lib/security/api-security";
import { EmployeeAccessError } from "@/services/admin/employee-management.service";
import {
  assignCampaignAudience,
  CampaignManagementError,
  getCampaignAssignmentOptions,
} from "@/services/admin/campaign-management.service";

/**
 * Phase 10 Stage R10.3-2D.5: /api/admin/campaigns/[campaignId]/assignments/bulk.
 *
 *   GET   the assignment card's counts: active employees and departments of the verified company,
 *         assigned or not (no employee list leaves the server).
 *   POST  { mode: "all_active" } or { mode: "departments", departmentIds: [...] }: assigns the matching
 *         active employees, resolved on the server. The client never supplies employee ids here.
 *
 * The company and the administrator come only from the verified session (getCompanyAdminSupabase). The
 * selected-employee route (../route.ts) is unchanged. Every response is Cache-Control: no-store.
 */

type RouteContext = { params: Promise<{ campaignId: string }> };

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function errorResponse(error: unknown, operation: string) {
  if (error instanceof EmployeeAccessError) {
    return json({ error: error.message }, error.reason === "unauthenticated" ? 401 : 403);
  }
  if (error instanceof CampaignManagementError) {
    const status = error.code === "invalid" ? 400 : error.code === "not_found" ? 404 : 500;
    return json({ error: error.message }, status);
  }
  reportUnexpectedApiError(error, operation);
  return json({ error: "Campaign assignments could not be completed. Please try again." }, 500);
}

export async function GET(_request: Request, context: RouteContext) {
  try {
    const { campaignId } = await context.params;
    return json(await getCampaignAssignmentOptions(campaignId));
  } catch (error) {
    return errorResponse(error, "campaign_assignment_options");
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  const csrfBlocked = enforceSameOriginForMutations(request);
  if (csrfBlocked) {
    csrfBlocked.headers.set("Cache-Control", "no-store");
    return csrfBlocked;
  }
  const rateLimited = enforceRateLimit({ request, key: "campaign-bulk-assignment", maxRequests: 10, windowMs: 60_000 });
  if (rateLimited) {
    rateLimited.headers.set("Cache-Control", "no-store");
    return rateLimited;
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Request body must be valid JSON." }, 400);
  }

  try {
    const { campaignId } = await context.params;
    return json(await assignCampaignAudience(campaignId, body));
  } catch (error) {
    return errorResponse(error, "campaign_bulk_assignment");
  }
}
