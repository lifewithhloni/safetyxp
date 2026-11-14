import { randomUUID } from "node:crypto";
import { createServerSupabaseClient, getCurrentProfile } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";

export type AiReviewErrorCode =
  | "forbidden"
  | "not_found"
  | "lookup_failed"
  | "invalid_request"
  | "invalid_content_hash"
  | "notes_required"
  | "notes_too_long"
  | "notes_not_allowed"
  | "invalid_transition"
  | "content_changed"
  | "approval_hash_missing"
  | "request_id_conflict"
  | "review_failed"
  | "state_unknown";

// "Forbidden" is matched exactly by the review and regenerate routes to return 403.
const AI_REVIEW_ERROR_MESSAGES: Record<AiReviewErrorCode, string> = {
  forbidden: "Forbidden",
  not_found: "Generated content not found.",
  lookup_failed: "Generated content could not be loaded.",
  invalid_request: "The review request is invalid.",
  invalid_content_hash: "A valid content hash is required.",
  notes_required: "Rejection notes are required.",
  notes_too_long: "Review notes must be 2,000 characters or fewer.",
  notes_not_allowed: "Publishing does not accept review notes.",
  invalid_transition: "This review action is not allowed for the content's current status.",
  content_changed: "The content has changed since it was reviewed.",
  approval_hash_missing:
    "This content was approved before version tracking and cannot be published. Regenerate it for a new review.",
  request_id_conflict: "The review request could not be processed. Please try again.",
  review_failed: "The review action could not be completed. Nothing was changed.",
  state_unknown: "The outcome of the review action could not be confirmed.",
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


type ReviewAction = "approve" | "reject" | "publish";
type ReviewedStatus = "APPROVED" | "REJECTED" | "PUBLISHED";

// Mirrors public.review_generated_content in migration 018.
const REVIEW_ACTIONS: Record<ReviewAction, { status: ReviewedStatus; event: string }> = {
  approve: { status: "APPROVED", event: "Generated Content Approved" },
  reject: { status: "REJECTED", event: "Generated Content Rejected" },
  publish: { status: "PUBLISHED", event: "Generated Content Published" },
};

const MAX_REVIEW_NOTES_CHARACTERS = 2000;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The function raises these fixed codes as the error message (SQLSTATE P0001).
const RPC_ERROR_CODES: Record<string, AiReviewErrorCode> = {
  invalid_request: "invalid_request",
  invalid_action: "invalid_request",
  forbidden: "forbidden",
  not_found: "not_found",
  invalid_transition: "invalid_transition",
  invalid_content_hash: "invalid_content_hash",
  content_changed: "content_changed",
  approval_hash_missing: "approval_hash_missing",
  notes_required: "notes_required",
  notes_too_long: "notes_too_long",
  notes_not_allowed: "notes_not_allowed",
  request_id_conflict: "request_id_conflict",
  transition_failed: "review_failed",
};

// Codes this service should already have prevented, or that should be unreachable.
const UNEXPECTED_RPC_CODES = new Set([
  "invalid_request",
  "invalid_action",
  "invalid_content_hash",
  "notes_not_allowed",
  "request_id_conflict",
  "transition_failed",
]);

export type ReviewDecisionInput = {
  expectedContentSha256: string;
  notes?: string | null;
};

export type AiReviewOutcome = {
  contentId: string;
  // The status this operation produced. For a replay or an outcome confirmed by audit lookup
  // it is the original operation's result, not necessarily the content's current status.
  status: ReviewedStatus;
  reviewId: string | null;
  contentSha256: string;
  requestId: string;
  confirmedBy: "transaction" | "replay" | "audit_lookup";
};

type ReviewRequest = {
  action: ReviewAction;
  contentId: string;
  actorId: string;
  requestId: string;
};

function reportReviewIssue(error: unknown, action: ReviewAction, outcome: string) {
  try {
    reportServerError(error, { component: "ai", operation: "review_generated_content", failure_scope: action, outcome });
  } catch {
    // Reporting must never replace the review outcome.
  }
}

// Trims only spaces, matching pg_catalog.btrim(text) in the database function. The length
// limit counts characters (code points) on the untrimmed value, as char_length does there.
function normaliseNotes(notes: unknown, action: "approve" | "reject"): string | null {
  if (notes === undefined || notes === null) {
    if (action === "reject") throw new AiReviewError("notes_required");
    return null;
  }
  if (typeof notes !== "string") {
    throw new AiReviewError("invalid_request");
  }
  if (Array.from(notes).length > MAX_REVIEW_NOTES_CHARACTERS) {
    throw new AiReviewError("notes_too_long");
  }
  const trimmed = notes.replace(/^ +| +$/g, "");
  if (!trimmed) {
    if (action === "reject") throw new AiReviewError("notes_required");
    return null;
  }
  return trimmed;
}

function parseReviewDecision(input: unknown, action: "approve" | "reject") {
  const decision = typeof input === "object" && input !== null ? (input as Partial<ReviewDecisionInput>) : {};
  const hash = decision.expectedContentSha256;
  if (typeof hash !== "string" || !SHA256_HEX_PATTERN.test(hash)) {
    throw new AiReviewError("invalid_content_hash");
  }
  return { expectedSha256: hash.toLowerCase(), notes: normaliseNotes(decision.notes, action) };
}

function parseOutcome(
  value: unknown,
  request: ReviewRequest,
  confirmedBy: AiReviewOutcome["confirmedBy"]
): AiReviewOutcome | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const reviewId = record.reviewId ?? null;
  if (
    record.status !== REVIEW_ACTIONS[request.action].status ||
    typeof record.contentSha256 !== "string" ||
    (reviewId !== null && typeof reviewId !== "string")
  ) {
    return null;
  }
  return {
    contentId: request.contentId,
    status: REVIEW_ACTIONS[request.action].status,
    reviewId,
    contentSha256: record.contentSha256,
    requestId: request.requestId,
    confirmedBy,
  };
}

// Only the audit event written in the same transaction, for this exact request, actor,
// content and action, proves the operation committed. Anything else is not proof.
async function findCommittedOutcome(request: ReviewRequest): Promise<AiReviewOutcome | null> {
  try {
    const { data, error } = await supabaseAdmin
      .from("audit_logs")
      .select("user_id, entity_id, action, metadata")
      .eq("entity_type", "generated_content")
      .eq("metadata->>requestId", request.requestId)
      .maybeSingle();
    if (error || !data) return null;
    const event = data as { user_id: string | null; entity_id: string; action: string; metadata: Record<string, unknown> | null };
    if (
      event.user_id !== request.actorId ||
      event.entity_id !== request.contentId ||
      event.action !== REVIEW_ACTIONS[request.action].event ||
      event.metadata?.requestId !== request.requestId
    ) {
      return null;
    }
    return parseOutcome(
      { status: event.metadata.toStatus, contentSha256: event.metadata.contentSha256, reviewId: event.metadata.reviewId ?? null },
      request,
      "audit_lookup"
    );
  } catch {
    return null;
  }
}

// No database response was received, so the transaction may or may not have committed.
async function resolveUnansweredReview(request: ReviewRequest, cause: unknown): Promise<AiReviewOutcome> {
  const committed = await findCommittedOutcome(request);
  if (committed) {
    reportReviewIssue(cause, request.action, "ambiguous_confirmed_by_audit");
    return committed;
  }
  reportReviewIssue(cause, request.action, "state_unknown");
  throw new AiReviewError("state_unknown", {}, cause);
}

// Approval, rejection and publication run entirely inside public.review_generated_content,
// which re-checks the actor and company, locks the row, records the review decision,
// changes the status and writes the audit event in one transaction.
async function runReviewTransaction(
  action: ReviewAction,
  actorId: string,
  contentId: string,
  expectedSha256: string | null,
  notes: string | null
): Promise<AiReviewOutcome> {
  if (typeof contentId !== "string" || !UUID_PATTERN.test(contentId)) {
    throw new AiReviewError("not_found");
  }

  const request: ReviewRequest = { action, contentId, actorId, requestId: randomUUID() };

  let response;
  try {
    response = await supabaseAdmin.rpc("review_generated_content", {
      p_content_id: contentId,
      p_actor_id: actorId,
      p_action: action,
      p_expected_sha256: expectedSha256,
      p_notes: notes,
      p_request_id: request.requestId,
    });
  } catch (error) {
    return resolveUnansweredReview(request, error);
  }

  const { data, error } = response;
  if (error) {
    // Without a database error code there was no database response; it may have committed.
    if (!error.code) {
      return resolveUnansweredReview(request, error);
    }

    // Any database error rolled the whole transaction back.
    if (error.code === "P0001" && Object.hasOwn(RPC_ERROR_CODES, error.message)) {
      const code = RPC_ERROR_CODES[error.message];
      if (UNEXPECTED_RPC_CODES.has(error.message)) {
        reportReviewIssue(error, action, error.message);
      }
      throw new AiReviewError(code, code === "invalid_transition" && error.details ? { currentStatus: error.details } : {}, error);
    }

    reportReviewIssue(error, action, "review_failed");
    throw new AiReviewError("review_failed", {}, error);
  }

  const replayed = typeof data === "object" && data !== null && (data as { replayed?: unknown }).replayed === true;
  const outcome = parseOutcome(data, request, replayed ? "replay" : "transaction");
  if (outcome) {
    return outcome;
  }
  return resolveUnansweredReview(request, new Error("Unexpected review transaction response."));
}

export async function approveGeneratedContent(contentId: string, input: ReviewDecisionInput) {
  const profile = await requireAdmin();
  const decision = parseReviewDecision(input, "approve");
  return runReviewTransaction("approve", profile.id, contentId, decision.expectedSha256, decision.notes);
}

export async function rejectGeneratedContent(contentId: string, input: ReviewDecisionInput) {
  const profile = await requireAdmin();
  const decision = parseReviewDecision(input, "reject");
  return runReviewTransaction("reject", profile.id, contentId, decision.expectedSha256, decision.notes);
}

// Publication verifies the recorded approval hash in the database, so it takes no hash or notes.
export async function publishGeneratedContent(contentId: string) {
  const profile = await requireAdmin();
  return runReviewTransaction("publish", profile.id, contentId, null, null);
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
