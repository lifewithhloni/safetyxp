import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  requireAuthenticatedRole,
} from "@/lib/security/api-security";

/**
 * Phase 8 Stage R10.2-0: the legacy per-row review endpoint is permanently disabled (decision M6).
 *
 * Approving, rejecting or publishing ONE generated_content row bypassed every package-level rule
 * (job linkage, provenance, source pin, grounding, completeness). Generated content is now reviewed
 * as a complete package. This route keeps the existing same-origin check, rate limit and
 * authentication guard, then always answers 410 Gone with a fixed body. It reads neither the
 * content id nor the request body, performs no database read or write and calls no review service,
 * so the answer is identical for every id and reveals nothing about any content. The database
 * function behind the old workflow refuses every call as well (migration 037).
 */

const LEGACY_REVIEW_GONE_MESSAGE =
  "Individual content review is no longer supported. Generated content is reviewed as a complete package.";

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
    key: "ai-content-review",
    maxRequests: 30,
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
    { success: false, outcome: "legacy_review_disabled", error: LEGACY_REVIEW_GONE_MESSAGE },
    { status: 410 },
  ));
}
