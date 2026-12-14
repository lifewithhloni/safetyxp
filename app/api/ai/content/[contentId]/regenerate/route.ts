import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  requireAuthenticatedRole,
} from "@/lib/security/api-security";

/**
 * Phase 8 Stage R10.2-0: the legacy per-row regeneration endpoint is permanently disabled
 * (decision M6).
 *
 * It copied one generated_content row, including its provenance envelope, into a new row with no
 * generation job, which could then be reviewed and published on its own. A rejected package is now
 * regenerated as a new generation job. This route keeps the existing same-origin check, rate limit
 * and authentication guard, then always answers 410 Gone with a fixed body. It reads neither the
 * content id nor the request body, writes nothing, creates no job and calls no AI provider or
 * review service, so the answer is identical for every id and reveals nothing about any content.
 */

const LEGACY_REGENERATION_GONE_MESSAGE =
  "Individual content regeneration is no longer supported. A rejected package is regenerated as a new generation job.";

function noStore<T extends Response>(response: T): T {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function POST(request: NextRequest) {
  const csrfBlocked = enforceSameOriginForMutations(request);
  if (csrfBlocked) {
    return noStore(csrfBlocked);
  }

  const rateLimited = enforceRateLimit({
    request,
    key: "ai-content-regenerate",
    maxRequests: 10,
    windowMs: 60_000,
  });
  if (rateLimited) {
    return noStore(rateLimited);
  }

  const auth = await requireAuthenticatedRole(["admin", "super_admin"]);
  if (auth.response) {
    return noStore(auth.response);
  }

  return noStore(NextResponse.json(
    { success: false, outcome: "legacy_regeneration_disabled", error: LEGACY_REGENERATION_GONE_MESSAGE },
    { status: 410 },
  ));
}
