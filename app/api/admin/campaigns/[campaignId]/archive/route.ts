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
import {
  CampaignLifecycleError,
  archiveCampaign,
  campaignLifecycleErrorResponseBody,
  normaliseCampaignId,
} from "@/services/admin/campaign-lifecycle.service";

/**
 * Phase 10 Stage R10.3-2D.4: POST /api/admin/campaigns/[campaignId]/archive.
 *
 * Archives one published campaign of the caller's own company through the migration 043 function
 * archive_campaign. Nothing is deleted: participants, missions, answers, certificates, content and
 * audit history are preserved, and an archived campaign can never be published again. The body must be
 * empty or {}; the actor and the company come only from the verified profile. Cache-Control: no-store.
 */

function noStore<T extends Response>(response: T): T {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ campaignId: string }> }) {
  const csrfBlocked = enforceSameOriginForMutations(request);
  if (csrfBlocked) return noStore(csrfBlocked);

  const rateLimited = enforceRateLimit({ request, key: "campaign-archive", maxRequests: 20, windowMs: 60_000 });
  if (rateLimited) return noStore(rateLimited);

  const auth = await requireAuthenticatedRole(["admin", "super_admin"]);
  if (auth.response) return noStore(auth.response);
  if (!auth.profile) return noStore(safeErrorResponse(401, "Unauthorized."));

  const campaignId = normaliseCampaignId((await params).campaignId);
  if (!campaignId) return noStore(safeForbiddenOrNotFound());

  const text = await request.text().catch(() => "");
  if (text.trim() !== "" && text.trim() !== "{}") {
    return noStore(NextResponse.json({ success: false, outcome: "invalid_request", error: "This request takes no body." }, { status: 400 }));
  }

  try {
    const outcome = await archiveCampaign({
      actor: { actorId: auth.profile.id, companyId: auth.profile.company_id, role: auth.profile.role },
      campaignId,
    });
    return noStore(NextResponse.json({ success: true, result: outcome }, { status: 200 }));
  } catch (error) {
    if (error instanceof CampaignLifecycleError) {
      const { status, body } = campaignLifecycleErrorResponseBody(error);
      return noStore(NextResponse.json(body, { status }));
    }
    reportUnexpectedApiError(error, "campaign_archive");
    return noStore(safeErrorResponse(500, "The campaign could not be archived."));
  }
}
