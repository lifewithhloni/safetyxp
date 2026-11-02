import { createServerSupabaseClient, getCurrentProfile } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";

export type AiReviewErrorCode =
  | "forbidden"
  | "not_found"
  | "lookup_failed"
  | "invalid_transition"
  | "conflict"
  | "update_failed"
  | "state_unknown";

// "Forbidden" is matched exactly by the review and regenerate routes to return 403.
const AI_REVIEW_ERROR_MESSAGES: Record<AiReviewErrorCode, string> = {
  forbidden: "Forbidden",
  not_found: "Generated content not found.",
  lookup_failed: "Generated content could not be loaded.",
  invalid_transition: "This review action is not allowed for the content's current status.",
  conflict: "The content's status was changed by another action.",
  update_failed: "The content's status could not be changed.",
  state_unknown: "The content's status could not be confirmed.",
};

// The message is fixed per code; underlying database errors are kept only as a
// non-enumerable cause and never appear in the message.
export class AiReviewError extends Error {
  readonly code: AiReviewErrorCode;
  readonly currentStatus?: string;

  constructor(code: AiReviewErrorCode, details: { currentStatus?: string } = {}, cause?: unknown) {
    super(AI_REVIEW_ERROR_MESSAGES[code], cause === undefined ? undefined : { cause });
    this.name = "AiReviewError";
    this.code = code;
    if (details.currentStatus !== undefined) this.currentStatus = details.currentStatus;
  }
}

type ReviewTransition = { from: "UNDER_REVIEW" | "APPROVED"; to: "APPROVED" | "REJECTED" | "PUBLISHED" };

// Content is created as UNDER_REVIEW by generation and regeneration. AI_GENERATED is only a
// legacy column default and is never review-ready.
const APPROVE: ReviewTransition = { from: "UNDER_REVIEW", to: "APPROVED" };
const REJECT: ReviewTransition = { from: "UNDER_REVIEW", to: "REJECTED" };
const PUBLISH: ReviewTransition = { from: "APPROVED", to: "PUBLISHED" };

async function requireAdmin() {
  const profile = await getCurrentProfile();
  if (!profile || !profile.company_id || (profile.role !== "admin" && profile.role !== "super_admin")) {
    throw new AiReviewError("forbidden");
  }

  return profile;
}

// Content in another company is indistinguishable from missing content.
async function getContentOwnedByAdminCompany(contentId: string, companyId: string) {
  let result;
  try {
    const supabase = await createServerSupabaseClient();
    result = await supabase
      .from("generated_content")
      .select("id, company_id, policy_id, campaign_id, content_type, content, status, source_document_id, created_by")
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

  return result.data;
}

function assertTransitionAllowed(currentStatus: string, transition: ReviewTransition) {
  if (currentStatus !== transition.from) {
    throw new AiReviewError("invalid_transition", { currentStatus });
  }
}

// Changes the status only while it still equals transition.from, scoped by ID and company.
// A clean zero-row result means the update was not applied. An error or thrown call may
// have committed, so the stored status is read back before deciding the outcome.
async function transitionContentStatus(contentId: string, companyId: string, transition: ReviewTransition) {
  const supabase = await createServerSupabaseClient();
  let notApplied = false;

  try {
    const { data, error } = await supabase
      .from("generated_content")
      .update({ status: transition.to, updated_at: new Date().toISOString() })
      .eq("id", contentId)
      .eq("company_id", companyId)
      .eq("status", transition.from)
      .select("id, status");
    if (!error && Array.isArray(data)) {
      if (data.length === 1 && data[0].status === transition.to) {
        return { id: data[0].id as string, status: transition.to };
      }
      notApplied = data.length === 0;
    }
  } catch {
    // Fall through to reading the persisted status.
  }

  let persistedStatus: string | null | undefined;
  try {
    const { data, error } = await supabase
      .from("generated_content")
      .select("id, status")
      .eq("id", contentId)
      .eq("company_id", companyId)
      .maybeSingle();
    persistedStatus = error ? undefined : ((data as { status: string } | null)?.status ?? null);
  } catch {
    persistedStatus = undefined;
  }

  if (persistedStatus === undefined) {
    throw new AiReviewError(notApplied ? "update_failed" : "state_unknown");
  }
  if (persistedStatus === null) {
    throw new AiReviewError("not_found");
  }
  if (persistedStatus === transition.to && !notApplied) {
    return { id: contentId, status: transition.to };
  }
  if (persistedStatus === transition.from) {
    throw new AiReviewError("update_failed", { currentStatus: persistedStatus });
  }
  // Includes the target status reached by another action when this update matched no row.
  throw new AiReviewError("conflict", { currentStatus: persistedStatus });
}

export async function approveGeneratedContent(contentId: string, notes?: string) {
  const profile = await requireAdmin();
  const content = await getContentOwnedByAdminCompany(contentId, profile.company_id);
  assertTransitionAllowed(content.status, APPROVE);

  const data = await transitionContentStatus(content.id, profile.company_id, APPROVE);

  await supabaseAdmin.from("content_reviews").insert({
    generated_content_id: content.id,
    reviewer_id: profile.id,
    status: "approved",
    notes: notes ?? null,
    reviewed_at: new Date().toISOString(),
  });

  return data;
}

export async function rejectGeneratedContent(contentId: string, notes: string) {
  const profile = await requireAdmin();
  const content = await getContentOwnedByAdminCompany(contentId, profile.company_id);
  assertTransitionAllowed(content.status, REJECT);

  const data = await transitionContentStatus(content.id, profile.company_id, REJECT);

  await supabaseAdmin.from("content_reviews").insert({
    generated_content_id: content.id,
    reviewer_id: profile.id,
    status: "rejected",
    notes,
    reviewed_at: new Date().toISOString(),
  });

  return data;
}

export async function publishGeneratedContent(contentId: string) {
  const profile = await requireAdmin();
  const content = await getContentOwnedByAdminCompany(contentId, profile.company_id);
  assertTransitionAllowed(content.status, PUBLISH);

  return transitionContentStatus(content.id, profile.company_id, PUBLISH);
}

export async function regenerateGeneratedContent(contentId: string) {
  const profile = await requireAdmin();
  const content = await getContentOwnedByAdminCompany(contentId, profile.company_id);

  const currentVersion = Number((content.content as { version?: number } | null)?.version ?? 1);
  const nextVersion = currentVersion + 1;

  const { data, error } = await supabaseAdmin
    .from("generated_content")
    .insert({
      company_id: content.company_id,
      policy_id: content.policy_id,
      campaign_id: content.campaign_id,
      content_type: content.content_type,
      content: {
        ...(typeof content.content === "object" && content.content ? content.content : {}),
        version: nextVersion,
        regenerated_from: content.id,
      },
      status: "UNDER_REVIEW",
      source_document_id: content.source_document_id,
      created_by: profile.id,
    })
    .select("id, status, content_type, content")
    .single();

  if (error || !data) {
    throw new Error(error?.message || "Failed to regenerate content.");
  }

  await supabaseAdmin.from("audit_logs").insert({
    company_id: profile.company_id,
    user_id: profile.id,
    action: "Content Regenerated",
    entity_type: "generated_content",
    entity_id: data.id,
    metadata: { previousContentId: content.id, nextVersion },
  });

  return data;
}
