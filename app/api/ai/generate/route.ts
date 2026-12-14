import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { canTriggerAiGeneration } from "@/services/ai/ai-security.service";
import {
  AI_GENERATION_DISABLED_CODE,
  AI_GENERATION_DISABLED_MESSAGE,
  AiGenerationDisabledError,
  isAiGenerationEnabled,
} from "@/services/ai/ai-generation-switch";
import {
  checkGenerationSourceReadiness,
  GENERATION_SOURCE_COLUMNS,
  SOURCE_NOT_READY_CODE,
  SOURCE_NOT_READY_MESSAGE,
  type GenerationSourceDocument,
} from "@/services/ai/generation-source-readiness.service";
import {
  APPROVED_PACKAGE_EXISTS_MESSAGE,
  AiJobEnqueueRejectedError,
  AiJobSourcePinError,
  createAiGenerationJob,
  isSourceTextWithinGenerationBudget,
  SOURCE_TEXT_TOO_LARGE_CODE,
  SOURCE_PIN_MESSAGE,
  SOURCE_TEXT_TOO_LARGE_MESSAGE,
} from "@/services/ai/ai-job.service";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  requireAuthenticatedRole,
  reportUnexpectedApiError,
  safeErrorResponse,
  safeForbiddenOrNotFound,
} from "@/lib/security/api-security";

/** Fixed 503 for a disabled AI generation switch: no configuration details and no Retry-After. */
function aiGenerationDisabledResponse() {
  return NextResponse.json({ error: AI_GENERATION_DISABLED_MESSAGE, code: AI_GENERATION_DISABLED_CODE }, { status: 503 });
}

export async function POST(request: NextRequest) {
  const csrfBlocked = enforceSameOriginForMutations(request);
  if (csrfBlocked) {
    return csrfBlocked;
  }

  const rateLimited = enforceRateLimit({
    request,
    key: "ai-generate",
    maxRequests: 10,
    windowMs: 60_000,
  });

  if (rateLimited) {
    return rateLimited;
  }

  try {
    const auth = await requireAuthenticatedRole(["admin", "super_admin"]);
    if (auth.response) {
      return auth.response;
    }

    if (!auth.profile) {
      return safeErrorResponse(401, "Unauthorized.");
    }

    const profile = auth.profile;

    // Phase 8 Stage S1: the central kill switch, after authentication and authorisation (so callers
    // without access still get 401/403) and before the body or any data is read. Nothing is created
    // or released while AI generation is disabled.
    if (!isAiGenerationEnabled()) {
      return aiGenerationDisabledResponse();
    }

    const body = await request.json();
    const policyId = String(body.policyId || "");
    const policyDocumentId = String(body.policyDocumentId || "");
    const campaignId = body.campaignId ? String(body.campaignId) : undefined;

    if (!policyId || !policyDocumentId) {
      return safeErrorResponse(400, "Invalid request payload.");
    }

    const supabase = await createServerSupabaseClient();
    const { data: policy, error: policyError } = await supabase
      .from("policies")
      .select("id, company_id, title")
      .eq("id", policyId)
      .maybeSingle();

    if (policyError || !policy) {
      return safeForbiddenOrNotFound();
    }

    const { data: document, error: docError } = await supabase
      .from("policy_documents")
      .select(GENERATION_SOURCE_COLUMNS)
      .eq("id", policyDocumentId)
      .eq("policy_id", policyId)
      .maybeSingle<GenerationSourceDocument>();

    if (docError || !document) {
      return safeForbiddenOrNotFound();
    }

    if (!canTriggerAiGeneration({
      requesterRole: profile.role,
      requesterCompanyId: profile.company_id,
      policyCompanyId: policy.company_id,
      policyDocumentCompanyId: document.company_id,
    })) {
      return safeForbiddenOrNotFound();
    }

    // Stage 2E.2: the source-readiness gate (ready, extraction v2, a hash matching the stored text),
    // before any job is created or released. One fixed response for every reason; the worker
    // applies the same gate again on its own.
    const readiness = checkGenerationSourceReadiness(document, { companyId: profile.company_id, policyId });
    if (!readiness.ready) {
      return NextResponse.json({ error: SOURCE_NOT_READY_MESSAGE, code: SOURCE_NOT_READY_CODE }, { status: 409 });
    }

    // The complete extracted text must fit the generation budget unshortened. This is checked
    // before any job is created or requested; the worker enforces it again on its own.
    if (!isSourceTextWithinGenerationBudget(readiness.sourceText)) {
      return NextResponse.json(
        { error: SOURCE_TEXT_TOO_LARGE_MESSAGE, code: SOURCE_TEXT_TOO_LARGE_CODE },
        { status: 422 },
      );
    }

    // Enqueue only. The cron worker (/api/cron/process-ai-jobs) claims the job and
    // reloads the policy and document text itself rather than trusting this request.
    const { jobId, status } = await createAiGenerationJob({
      companyId: profile.company_id,
      policyId,
      policyDocumentId,
      createdBy: profile.id,
      campaignId,
      // An admin explicitly asked for generation: this is what makes the job billable.
      requestGeneration: true,
    });

    // status is the job's real state: QUEUED for a new job, or the state of an existing
    // active job for this document (e.g. READY_FOR_REVIEW while its content awaits review).
    return NextResponse.json({ success: true, jobId, status }, { status: 202 });
  } catch (error) {
    // A campaign outside the requester's company or policy is answered like any other foreign resource.
    if (error instanceof AiJobEnqueueRejectedError) {
      return safeForbiddenOrNotFound();
    }

    // Stage R10.3-2C.5.1: the document already has an approved or published package (refused atomically
    // by the admission, migration 041: AiJobApprovedPackageError, recognised by its fixed code). Fixed
    // code and message only: no job id or other record.
    if (error instanceof Error && (error as { code?: unknown }).code === "APPROVED_PACKAGE_EXISTS") {
      return NextResponse.json({ error: APPROVED_PACKAGE_EXISTS_MESSAGE, code: "APPROVED_PACKAGE_EXISTS" }, { status: 409 });
    }

    // The switch went off between the check above and the job service (which checks again).
    if (error instanceof AiGenerationDisabledError) {
      return aiGenerationDisabledResponse();
    }

    // Stage 2E.3: the document's existing job is unpinned or pinned to other text (it is neither
    // reused nor replaced), or the document stopped being ready after the check above. Fixed codes
    // and messages only: never a hash or any content.
    if (error instanceof AiJobSourcePinError) {
      return error.code === "source_not_ready"
        ? NextResponse.json({ error: SOURCE_NOT_READY_MESSAGE, code: SOURCE_NOT_READY_CODE }, { status: 409 })
        : NextResponse.json({ error: SOURCE_PIN_MESSAGE, code: error.code }, { status: 409 });
    }

    reportUnexpectedApiError(error, "generate_ai_content");
    return safeErrorResponse(500, "Unable to start AI generation.");
  }
}
