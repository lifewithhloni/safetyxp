import "server-only";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";

/**
 * Phase 10 Stage R10.3-2D.4: the trusted campaign lifecycle service behind
 * POST /api/admin/campaigns/[campaignId]/publish and /archive, and the campaign page's readiness read.
 *
 * Every rule lives in the migration 043 database functions (service_role only):
 *   check_campaign_publication  read-only readiness and issues
 *   publish_campaign            draft -> published, modules published, missions for active participants
 *   archive_campaign            published -> archived, nothing deleted
 * They verify the actor again, lock the campaign and are idempotent (a repeat answers alreadyPublished
 * or alreadyArchived and writes nothing), so a request whose outcome is unknown may be retried.
 *
 * The actor (id, company, role) comes only from the caller's verified profile. Errors carry fixed codes
 * and messages; no database message reaches a response or an error report.
 */

export const CAMPAIGN_PUBLICATION_ISSUES = Object.freeze([
  "campaign_content_missing",
  "lessons_missing",
  "quiz_questions_missing",
  "scenarios_missing",
  "lesson_invalid",
  "quiz_question_invalid",
  "scenario_invalid",
  "flashcard_invalid",
  "final_assessment_unsupported",
  "requirements_invalid",
  "deadline_invalid",
  "policy_unavailable",
  "policy_archived",
  "participant_invalid",
] as const);

export type CampaignPublicationIssue = (typeof CAMPAIGN_PUBLICATION_ISSUES)[number];

export const CAMPAIGN_LIFECYCLE_DATABASE_CODES = Object.freeze([
  "invalid_request",
  "forbidden",
  "campaign_not_found",
  "campaign_archived",
  "campaign_not_draft",
  "campaign_not_published",
  ...CAMPAIGN_PUBLICATION_ISSUES,
] as const);

export type CampaignLifecycleDatabaseCode = (typeof CAMPAIGN_LIFECYCLE_DATABASE_CODES)[number];
export type CampaignLifecycleErrorCode = CampaignLifecycleDatabaseCode | "lifecycle_failed" | "lifecycle_retry" | "state_unknown";

/** Messages for the publication issues, shown on the campaign page and as refusals. */
export const CAMPAIGN_PUBLICATION_ISSUE_MESSAGES: Readonly<Record<CampaignPublicationIssue, string>> = Object.freeze({
  campaign_content_missing: "The campaign has no training content yet.",
  lessons_missing: "The campaign requires lessons but has no learning module.",
  quiz_questions_missing: "The campaign requires a knowledge check but has no quiz questions.",
  scenarios_missing: "The campaign requires scenarios but has none.",
  lesson_invalid: "Every learning module needs a title and lesson content.",
  quiz_question_invalid: "Every quiz question needs a question, at least two options and a correct answer that is one of them.",
  scenario_invalid: "Every scenario needs a title, a situation, at least two options and a correct response that is one of them.",
  flashcard_invalid: "Every flashcard needs a front and a back.",
  final_assessment_unsupported: "The campaign requires a final assessment, which is not available yet. Turn that requirement off.",
  requirements_invalid: "The campaign's pass marks or certificate expiry are out of range.",
  deadline_invalid: "The learning deadline is after the official deadline.",
  policy_unavailable: "The campaign's policy is unavailable.",
  policy_archived: "The campaign's policy is archived.",
  participant_invalid: "An assigned participant is not an employee of this company.",
});

const MESSAGES: Readonly<Record<CampaignLifecycleErrorCode, string>> = Object.freeze({
  invalid_request: "The request is invalid.",
  forbidden: "Forbidden.",
  campaign_not_found: "Campaign not found.",
  campaign_archived: "This campaign is archived. An archived campaign cannot be published again.",
  campaign_not_draft: "Only a draft campaign can be published.",
  campaign_not_published: "Only a published campaign can be archived.",
  ...CAMPAIGN_PUBLICATION_ISSUE_MESSAGES,
  lifecycle_failed: "The campaign could not be updated. Nothing was changed.",
  lifecycle_retry: "The campaign could not be updated because of concurrent activity. Nothing was changed. Please try again.",
  state_unknown: "The outcome could not be confirmed. Please try again; it will not be applied twice.",
});

export const CAMPAIGN_LIFECYCLE_HTTP_STATUS: Readonly<Record<CampaignLifecycleErrorCode, number>> = Object.freeze({
  invalid_request: 400,
  forbidden: 403,
  campaign_not_found: 404,
  campaign_archived: 409,
  campaign_not_draft: 409,
  campaign_not_published: 409,
  ...(Object.fromEntries(CAMPAIGN_PUBLICATION_ISSUES.map((issue) => [issue, 409])) as Record<CampaignPublicationIssue, number>),
  lifecycle_failed: 500,
  lifecycle_retry: 503,
  state_unknown: 503,
});

export class CampaignLifecycleError extends Error {
  readonly code: CampaignLifecycleErrorCode;

  constructor(code: CampaignLifecycleErrorCode) {
    super(MESSAGES[code]);
    this.name = "CampaignLifecycleError";
    this.code = code;
  }
}

export function campaignLifecycleErrorResponseBody(error: CampaignLifecycleError) {
  const retryable = error.code === "lifecycle_retry" || error.code === "state_unknown";
  return {
    status: CAMPAIGN_LIFECYCLE_HTTP_STATUS[error.code],
    body: { success: false as const, outcome: error.code, error: error.message, ...(retryable ? { retryable: true } : {}) },
  };
}

export type VerifiedCampaignActor = Readonly<{ actorId: string; companyId: string; role: string }>;

export type CampaignLifecycleState = Readonly<{
  campaignId: string;
  status: string;
  publishedAt: string | null;
  publishable: boolean;
  archivable: boolean;
  issues: ReadonlyArray<CampaignPublicationIssue>;
}>;

export type CampaignPublicationOutcome = Readonly<{
  campaignId: string;
  status: "published";
  publishedAt: string;
  alreadyPublished: boolean;
  missionsCreated: number;
  participantsWithMissions: number;
  participantsSkipped: number;
}>;

export type CampaignArchiveOutcome = Readonly<{ campaignId: string; status: "archived"; alreadyArchived: boolean }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACTOR_ROLES: readonly string[] = Object.freeze(["admin", "super_admin"]);

export function normaliseCampaignId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase();
  return UUID.test(id) ? id : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Operation = "check_campaign_publication" | "publish_campaign" | "archive_campaign";
type RpcArguments = Readonly<{ p_actor_id: string; p_company_id: string; p_campaign_id: string }>;

function report(operation: Operation, outcome: string, errorCode?: string) {
  try {
    reportServerError(new Error("Campaign lifecycle issue."), {
      component: "campaigns",
      operation,
      outcome,
      ...(errorCode ? { error_code: errorCode } : {}),
    });
  } catch {
    // Reporting must never replace the outcome.
  }
}

function verifiedArguments(actor: VerifiedCampaignActor, campaignId: unknown): RpcArguments {
  const actorId = normaliseCampaignId(actor?.actorId);
  const companyId = normaliseCampaignId(actor?.companyId);
  if (!actorId || !companyId || !ACTOR_ROLES.includes(actor.role)) throw new CampaignLifecycleError("forbidden");
  const id = normaliseCampaignId(campaignId);
  if (!id) throw new CampaignLifecycleError("campaign_not_found");
  return { p_actor_id: actorId, p_company_id: companyId, p_campaign_id: id };
}

/** Exactly one call of a migration 043 function; never retried here. */
async function callLifecycleFunction(operation: Operation, args: RpcArguments): Promise<Record<string, unknown>> {
  let response: { data: unknown; error: { code?: string | null; message?: string | null } | null };
  try {
    response = await supabaseAdmin.rpc(operation, args);
  } catch {
    report(operation, "transport_failure");
    throw new CampaignLifecycleError("state_unknown");
  }
  if (!response || typeof response !== "object") {
    report(operation, "no_response");
    throw new CampaignLifecycleError("state_unknown");
  }
  const { data, error } = response;
  if (error) {
    const sqlState = typeof error.code === "string" ? error.code : "";
    if (!sqlState) {
      report(operation, "no_database_answer");
      throw new CampaignLifecycleError("state_unknown");
    }
    const message = typeof error.message === "string" ? error.message : "";
    if (sqlState === "P0001" && (CAMPAIGN_LIFECYCLE_DATABASE_CODES as readonly string[]).includes(message)) {
      if (message === "invalid_request" || message === "participant_invalid") report(operation, message, sqlState);
      throw new CampaignLifecycleError(message as CampaignLifecycleDatabaseCode);
    }
    if (sqlState.startsWith("40") || sqlState === "57014") {
      report(operation, "lifecycle_retry", sqlState);
      throw new CampaignLifecycleError("lifecycle_retry");
    }
    report(operation, "lifecycle_failed", sqlState);
    throw new CampaignLifecycleError("lifecycle_failed");
  }
  if (!isPlainObject(data) || data.campaignId !== args.p_campaign_id) {
    report(operation, "unexpected_response");
    throw new CampaignLifecycleError("state_unknown");
  }
  return data;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isIssue = (value: unknown): value is CampaignPublicationIssue =>
  typeof value === "string" && (CAMPAIGN_PUBLICATION_ISSUES as readonly string[]).includes(value);

/** The campaign's lifecycle state and publication issues (read-only). */
export async function getCampaignLifecycleState(input: Readonly<{ actor: VerifiedCampaignActor; campaignId: string }>): Promise<CampaignLifecycleState> {
  const args = verifiedArguments(input.actor, input.campaignId);
  const data = await callLifecycleFunction("check_campaign_publication", args);
  const issues = Array.isArray(data.issues) ? data.issues : null;
  if (typeof data.status !== "string" || typeof data.publishable !== "boolean" || typeof data.archivable !== "boolean"
    || !issues || !issues.every(isIssue) || (data.publishedAt !== null && typeof data.publishedAt !== "string")) {
    report("check_campaign_publication", "unexpected_response");
    throw new CampaignLifecycleError("state_unknown");
  }
  return {
    campaignId: args.p_campaign_id,
    status: data.status,
    publishedAt: (data.publishedAt as string | null) ?? null,
    publishable: data.publishable,
    archivable: data.archivable,
    issues,
  };
}

/** Publishes a draft campaign (validated, atomic, idempotent). */
export async function publishCampaign(input: Readonly<{ actor: VerifiedCampaignActor; campaignId: string }>): Promise<CampaignPublicationOutcome> {
  const args = verifiedArguments(input.actor, input.campaignId);
  const data = await callLifecycleFunction("publish_campaign", args);
  if (data.status !== "published" || typeof data.publishedAt !== "string" || typeof data.alreadyPublished !== "boolean"
    || !isCount(data.missionsCreated) || !isCount(data.participantsWithMissions) || !isCount(data.participantsSkipped)) {
    report("publish_campaign", "unexpected_response");
    throw new CampaignLifecycleError("state_unknown");
  }
  return {
    campaignId: args.p_campaign_id,
    status: "published",
    publishedAt: data.publishedAt,
    alreadyPublished: data.alreadyPublished,
    missionsCreated: data.missionsCreated,
    participantsWithMissions: data.participantsWithMissions,
    participantsSkipped: data.participantsSkipped,
  };
}

/** Archives a published campaign (nothing deleted; idempotent). */
export async function archiveCampaign(input: Readonly<{ actor: VerifiedCampaignActor; campaignId: string }>): Promise<CampaignArchiveOutcome> {
  const args = verifiedArguments(input.actor, input.campaignId);
  const data = await callLifecycleFunction("archive_campaign", args);
  if (data.status !== "archived" || typeof data.alreadyArchived !== "boolean") {
    report("archive_campaign", "unexpected_response");
    throw new CampaignLifecycleError("state_unknown");
  }
  return { campaignId: args.p_campaign_id, status: "archived", alreadyArchived: data.alreadyArchived };
}
