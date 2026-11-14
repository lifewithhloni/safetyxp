import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import {
  AiReviewError,
  approveGeneratedContent,
  publishGeneratedContent,
  rejectGeneratedContent,
  type AiReviewErrorCode,
  type AiReviewOutcome,
} from "@/services/ai/ai-review.service";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  reportUnexpectedApiError,
  requireAuthenticatedRole,
  safeErrorResponse,
  safeForbiddenOrNotFound,
} from "@/lib/security/api-security";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const MAX_NOTES_CHARACTERS = 2000;
const REVIEW_ACTIONS = ["approve", "reject", "publish"];
// expectedContentSha256 is tolerated for clients that send it but never used: the trusted
// value is always read from the database record.
const ALLOWED_FIELDS = new Set(["action", "notes", "expectedContentSha256"]);

const REVIEW_ERROR_STATUS: Record<AiReviewErrorCode, number> = {
  invalid_request: 400,
  notes_required: 400,
  notes_too_long: 400,
  notes_not_allowed: 400,
  forbidden: 403,
  not_found: 404,
  invalid_transition: 409,
  content_changed: 409,
  approval_hash_missing: 409,
  invalid_content_hash: 500,
  lookup_failed: 500,
  request_id_conflict: 500,
  review_failed: 500,
  state_unknown: 500,
};

function invalidRequest(message: string) {
  return NextResponse.json({ success: false, outcome: "invalid_request", error: message }, { status: 400 });
}

function reviewErrorResponse(error: AiReviewError) {
  return NextResponse.json(
    {
      success: false,
      outcome: error.code,
      error: error.code === "forbidden" ? "Forbidden." : error.message,
      ...(error.code === "invalid_transition" && error.currentStatus ? { currentStatus: error.currentStatus } : {}),
    },
    { status: REVIEW_ERROR_STATUS[error.code] }
  );
}

// "status" is the status this request produced. When the outcome was confirmed by replay or
// by audit lookup it is not a reading of the content's current status.
function reviewSuccessResponse(outcome: AiReviewOutcome) {
  return NextResponse.json({
    success: true,
    result: {
      id: outcome.contentId,
      status: outcome.status,
      reviewId: outcome.reviewId,
      confirmedBy: outcome.confirmedBy,
    },
  });
}

// Reads the stored, database-computed hash of content in the administrator's own company.
// Limitation: because this trusted hash is what the review function checks, an approval or
// rejection does not prove the administrator saw that exact version; it relies on content
// being immutable after insertion. When a review UI exists, it should keep the hash it
// received when the content was loaded and submit it, and this route should compare it with
// the trusted hash and return 409 when they differ (stale review).
async function loadTrustedContentHash(contentId: string, companyId: string): Promise<string | null> {
  let result;
  try {
    const supabase = await createServerSupabaseClient();
    result = await supabase
      .from("generated_content")
      .select("id, company_id, content_sha256")
      .eq("id", contentId)
      .eq("company_id", companyId)
      .maybeSingle();
  } catch (error) {
    throw new AiReviewError("lookup_failed", {}, error);
  }

  if (result.error) {
    throw new AiReviewError("lookup_failed", {}, result.error);
  }
  if (!result.data || result.data.company_id !== companyId) {
    throw new AiReviewError("not_found");
  }

  const hash = result.data.content_sha256;
  return typeof hash === "string" && SHA256_HEX_PATTERN.test(hash) ? hash : null;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ contentId: string }> }
) {
  const csrfBlocked = enforceSameOriginForMutations(request);
  if (csrfBlocked) {
    return csrfBlocked;
  }

  const rateLimited = enforceRateLimit({
    request,
    key: "ai-content-review",
    maxRequests: 30,
    windowMs: 60_000,
  });

  if (rateLimited) {
    return rateLimited;
  }

  const auth = await requireAuthenticatedRole(["admin", "super_admin"]);
  if (auth.response) {
    return auth.response;
  }
  if (!auth.profile) {
    return safeErrorResponse(401, "Unauthorized.");
  }

  const { contentId } = await params;
  if (!UUID_PATTERN.test(contentId)) {
    return safeForbiddenOrNotFound();
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return invalidRequest("Request body must be valid JSON.");
  }

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return invalidRequest("Request body must be a JSON object.");
  }

  const fields = body as Record<string, unknown>;
  if (Object.keys(fields).some((field) => !ALLOWED_FIELDS.has(field))) {
    return invalidRequest("Only action and notes may be supplied.");
  }

  const action = fields.action;
  if (typeof action !== "string" || !REVIEW_ACTIONS.includes(action)) {
    return invalidRequest("A valid review action is required.");
  }

  const notes = fields.notes;
  if (action === "publish") {
    if (notes !== undefined) {
      return invalidRequest("Publishing does not accept review notes.");
    }
  } else if (notes !== undefined && notes !== null) {
    if (typeof notes !== "string") {
      return invalidRequest("Review notes must be text.");
    }
    if (Array.from(notes).length > MAX_NOTES_CHARACTERS) {
      return invalidRequest("Review notes must be 2,000 characters or fewer.");
    }
  }
  if (action === "reject" && (typeof notes !== "string" || !notes.trim())) {
    return invalidRequest("Rejection notes are required.");
  }

  try {
    if (action === "publish") {
      return reviewSuccessResponse(await publishGeneratedContent(contentId));
    }

    const expectedContentSha256 = await loadTrustedContentHash(contentId, auth.profile.company_id);
    if (!expectedContentSha256) {
      reportUnexpectedApiError(new Error("Generated content has no valid stored hash."), "ai_content_review");
      return NextResponse.json(
        { success: false, outcome: "content_version_unavailable", error: "The content version could not be verified." },
        { status: 500 }
      );
    }

    const input = { expectedContentSha256, notes: typeof notes === "string" ? notes : null };
    const outcome = action === "approve"
      ? await approveGeneratedContent(contentId, input)
      : await rejectGeneratedContent(contentId, input);
    return reviewSuccessResponse(outcome);
  } catch (error) {
    if (error instanceof AiReviewError) {
      return reviewErrorResponse(error);
    }

    reportUnexpectedApiError(error, "ai_content_review");
    return safeErrorResponse(500, "Review action failed.");
  }
}
