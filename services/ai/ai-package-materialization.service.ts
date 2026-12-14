import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { normaliseUuid } from "@/services/ai/ai-package-read.service";

/**
 * Phase 10 Stage R10.3-2D.3: the trusted service behind POST /api/ai/packages/[jobId]/materialize.
 *
 * Copies the four employee-facing content types (lessons, quiz questions, scenarios, flashcards) of
 * one APPROVED AI package into one DRAFT campaign of the same company, through the migration 042
 * function public.materialize_ai_generation_package. That function owns every read of the package and
 * every write (the campaign_ai_packages record, the copies with provenance, the campaign's policy link
 * and one audit event) and re-checks everything under lock: actor, company, package state, all nine
 * rows, pins, provenance, policy lifecycle, campaign state, content shape and the one-package rule.
 * This service never reads or sends package content and never writes a table itself.
 *
 * The actor (id, company, role) comes only from the route's verified profile; the client supplies the
 * job id (path) and the target campaign id (body) and nothing else. Materialisation never publishes:
 * the campaign stays draft and invisible to employees (migration 040).
 *
 * Idempotent: the same package and campaign answer with the original result (created = false), so a
 * request whose outcome is unknown may simply be retried. Errors carry fixed codes and messages only;
 * no database message, content, hash or identifier other than the caller's own ids reaches a response
 * or an error report.
 */

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** The fixed codes raised by materialize_ai_generation_package (migration 042, SQLSTATE P0001). */
export const AI_PACKAGE_MATERIALIZATION_DATABASE_CODES = Object.freeze([
  "invalid_request",
  "forbidden",
  "not_found",
  "campaign_not_found",
  "campaign_has_ai_package",
  "package_not_approved",
  "package_invalid",
  "content_changed",
  "source_pin_missing",
  "provenance_mismatch",
  "policy_unavailable",
  "policy_archived",
  "campaign_not_draft",
  "campaign_policy_mismatch",
  "package_content_invalid",
  "quiz_answer_invalid",
  "scenario_response_invalid",
] as const);

export type AiPackageMaterializationDatabaseCode = (typeof AI_PACKAGE_MATERIALIZATION_DATABASE_CODES)[number];

/**
 * Application-only codes: the database refused for a transient reason and rolled back
 * (materialization_retry); no database answer was received (state_unknown); any other answered
 * failure (materialization_failed). Retrying is always safe: the operation is idempotent.
 */
export type AiPackageMaterializationErrorCode =
  | AiPackageMaterializationDatabaseCode
  | "materialization_failed"
  | "materialization_retry"
  | "state_unknown";

const MESSAGES: Readonly<Record<AiPackageMaterializationErrorCode, string>> = Object.freeze({
  invalid_request: "The request is invalid.",
  forbidden: "Forbidden.",
  not_found: "Not found.",
  campaign_not_found: "The selected campaign was not found.",
  campaign_has_ai_package: "The selected campaign already contains a different AI package. A campaign can contain only one AI package.",
  package_not_approved: "Only an approved package can be added to a campaign.",
  package_invalid: "This package is incomplete or inconsistent and cannot be added to a campaign.",
  content_changed: "The package content could not be verified, so it was not added to the campaign.",
  source_pin_missing: "The source of this package cannot be verified, so it cannot be added to a campaign.",
  provenance_mismatch: "The package provenance does not match its source, so it cannot be added to a campaign.",
  policy_unavailable: "The policy for this package is unavailable.",
  policy_archived: "The policy for this package is archived, so the package cannot be added to a campaign.",
  campaign_not_draft: "The selected campaign is no longer a draft. AI content can only be added to a draft campaign.",
  campaign_policy_mismatch: "The selected campaign belongs to a different policy.",
  package_content_invalid: "The package contains training content that is not in the expected format, so nothing was added.",
  quiz_answer_invalid: "A quiz question's correct answer is not one of its options, so nothing was added.",
  scenario_response_invalid: "A scenario's correct response is not one of its options, so nothing was added.",
  materialization_failed: "The package could not be added to the campaign. Nothing was changed.",
  materialization_retry: "The package could not be added because of concurrent activity. Nothing was changed. Please try again.",
  state_unknown: "The outcome could not be confirmed. Please try again; the content will not be copied twice.",
});

/** HTTP status per code, following the project's 400/403/404/409/500/503 conventions. */
export const AI_PACKAGE_MATERIALIZATION_HTTP_STATUS: Readonly<Record<AiPackageMaterializationErrorCode, number>> = Object.freeze({
  invalid_request: 400,
  forbidden: 403,
  not_found: 404,
  campaign_not_found: 404,
  campaign_has_ai_package: 409,
  package_not_approved: 409,
  package_invalid: 409,
  content_changed: 409,
  source_pin_missing: 409,
  provenance_mismatch: 409,
  policy_unavailable: 409,
  policy_archived: 409,
  campaign_not_draft: 409,
  campaign_policy_mismatch: 409,
  package_content_invalid: 409,
  quiz_answer_invalid: 409,
  scenario_response_invalid: 409,
  materialization_failed: 500,
  materialization_retry: 503,
  state_unknown: 503,
});

/** Database codes that indicate corrupted or inconsistent stored data; seeing one is reported. */
const REPORTED_DATABASE_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "package_invalid",
  "content_changed",
  "source_pin_missing",
  "provenance_mismatch",
  "package_content_invalid",
  "quiz_answer_invalid",
  "scenario_response_invalid",
]);

/** The message is fixed per code. No underlying error is attached, not even as a cause. */
export class AiPackageMaterializationError extends Error {
  readonly code: AiPackageMaterializationErrorCode;

  constructor(code: AiPackageMaterializationErrorCode) {
    super(MESSAGES[code]);
    this.name = "AiPackageMaterializationError";
    this.code = code;
  }
}

/** The response the route sends for a refused or failed materialisation. */
export function aiPackageMaterializationErrorResponseBody(error: AiPackageMaterializationError) {
  const retryable = error.code === "materialization_retry" || error.code === "state_unknown";
  return {
    status: AI_PACKAGE_MATERIALIZATION_HTTP_STATUS[error.code],
    body: {
      success: false as const,
      outcome: error.code,
      error: error.message,
      ...(retryable ? { retryable: true } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Input contract
// ---------------------------------------------------------------------------

/** Derived by the route from the authenticated, verified profile. Never from the request. */
export type VerifiedMaterializer = Readonly<{ actorId: string; companyId: string; role: string }>;

export type MaterializeAiPackageInput = Readonly<{
  actor: VerifiedMaterializer;
  jobId: string;
  campaignId: string;
}>;

export type AiPackageMaterializationOutcome = Readonly<{
  jobId: string;
  campaignId: string;
  /** False when this package had already been materialised into this campaign (nothing written). */
  created: boolean;
  counts: Readonly<{ lessons: number; quizQuestions: number; scenarios: number; flashcards: number }>;
}>;

const MATERIALIZER_ROLES: readonly string[] = Object.freeze(["admin", "super_admin"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The request body: exactly { campaignId } (a UUID). Anything else is invalid_request. */
export function parseMaterializePackageBody(body: unknown): { campaignId: string } {
  if (!isPlainObject(body)) throw new AiPackageMaterializationError("invalid_request");
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "campaignId") throw new AiPackageMaterializationError("invalid_request");
  const campaignId = normaliseUuid(body.campaignId);
  if (!campaignId) throw new AiPackageMaterializationError("invalid_request");
  return { campaignId };
}

// ---------------------------------------------------------------------------
// The database call
// ---------------------------------------------------------------------------

type RpcArguments = Readonly<{ p_actor_id: string; p_company_id: string; p_job_id: string; p_campaign_id: string }>;

function report(outcome: string, jobId: string, errorCode?: string) {
  try {
    // A fresh error: nothing from the database or the request enters the report.
    reportServerError(new Error("AI package materialisation issue."), {
      component: "ai",
      operation: "materialize_ai_generation_package",
      outcome,
      job_id: jobId,
      ...(errorCode ? { error_code: errorCode } : {}),
    });
  } catch {
    // Reporting must never replace the outcome.
  }
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function parseDatabaseOutcome(data: unknown, args: RpcArguments): AiPackageMaterializationOutcome | null {
  if (!isPlainObject(data)) return null;
  if (data.jobId !== args.p_job_id || data.campaignId !== args.p_campaign_id || typeof data.created !== "boolean"
    || !isCount(data.lessons) || !isCount(data.quizQuestions) || !isCount(data.scenarios) || !isCount(data.flashcards)) {
    return null;
  }
  return {
    jobId: args.p_job_id,
    campaignId: args.p_campaign_id,
    created: data.created,
    counts: { lessons: data.lessons, quizQuestions: data.quizQuestions, scenarios: data.scenarios, flashcards: data.flashcards },
  };
}

/** Exactly one call of public.materialize_ai_generation_package(uuid, uuid, uuid, uuid). Never retried here. */
async function callMaterializeFunction(args: RpcArguments): Promise<AiPackageMaterializationOutcome> {
  const unknownOutcome = (outcome: string) => {
    report(outcome, args.p_job_id);
    return new AiPackageMaterializationError("state_unknown");
  };

  let response: { data: unknown; error: { code?: string | null; message?: string | null } | null };
  try {
    response = await supabaseAdmin.rpc("materialize_ai_generation_package", args);
  } catch {
    throw unknownOutcome("transport_failure");
  }
  if (!response || typeof response !== "object") throw unknownOutcome("no_response");

  const { data, error } = response;
  if (error) {
    const sqlState = typeof error.code === "string" ? error.code : "";
    // Without a database error code there was no database answer; the copy may have committed.
    if (!sqlState) throw unknownOutcome("no_database_answer");

    const message = typeof error.message === "string" ? error.message : "";
    if (sqlState === "P0001" && (AI_PACKAGE_MATERIALIZATION_DATABASE_CODES as readonly string[]).includes(message)) {
      const code = message as AiPackageMaterializationDatabaseCode;
      if (REPORTED_DATABASE_CODES.has(code)) report(code, args.p_job_id, sqlState);
      throw new AiPackageMaterializationError(code);
    }
    // Serialization failure, deadlock (class 40), unique violation of the one-package record (a
    // concurrent request won; a retry answers with its result) and statement cancellation: rolled back.
    if (sqlState.startsWith("40") || sqlState === "23505" || sqlState === "57014") {
      report("materialization_retry", args.p_job_id, sqlState);
      throw new AiPackageMaterializationError("materialization_retry");
    }
    // Any other answered error (including PostgREST errors): nothing was committed.
    report("materialization_failed", args.p_job_id, sqlState);
    throw new AiPackageMaterializationError("materialization_failed");
  }

  const outcome = parseDatabaseOutcome(data, args);
  if (!outcome) throw unknownOutcome("unexpected_response");
  return outcome;
}

/**
 * Materialises one approved package into one draft campaign of the verified company. The database
 * function is the authority for every rule; nothing is pre-read here, so there is no check-then-act
 * gap and no package content passes through the application.
 */
export async function materializeAiPackage(input: MaterializeAiPackageInput): Promise<AiPackageMaterializationOutcome> {
  const actorId = normaliseUuid(input.actor?.actorId);
  const companyId = normaliseUuid(input.actor?.companyId);
  if (!actorId || !companyId || !MATERIALIZER_ROLES.includes(input.actor.role)) {
    throw new AiPackageMaterializationError("forbidden");
  }
  const jobId = normaliseUuid(input.jobId);
  if (!jobId) throw new AiPackageMaterializationError("not_found");
  const campaignId = normaliseUuid(input.campaignId);
  if (!campaignId) throw new AiPackageMaterializationError("invalid_request");

  return callMaterializeFunction({ p_actor_id: actorId, p_company_id: companyId, p_job_id: jobId, p_campaign_id: campaignId });
}

// ---------------------------------------------------------------------------
// The detail page's read (administrator RLS session, company-scoped)
// ---------------------------------------------------------------------------

export type MaterializationCampaign = Readonly<{ id: string; name: string; officialDeadline: string | null }>;

export type PackageMaterializationState = Readonly<{
  /** Campaigns this package was materialised into (any status), newest first. */
  materializedInto: ReadonlyArray<Readonly<{ id: string; name: string; status: string; materializedAt: string }>>;
  /** Draft campaigns that can receive this package: no AI package yet, and this policy's or no policy's. */
  availableCampaigns: ReadonlyArray<MaterializationCampaign>;
}>;

type Rows = { data: unknown; error: unknown };

function asRows(value: unknown): Record<string, unknown>[] | null {
  return Array.isArray(value) && value.every(isPlainObject) ? (value as Record<string, unknown>[]) : null;
}

/**
 * Reads, through the administrator's own RLS session (never the service role), the company's
 * campaigns and AI package records, and derives what the page may offer. Advisory only: the database
 * function decides. Any failure throws; the page contains it.
 */
export async function readPackageMaterializationState(input: Readonly<{
  supabase: Pick<SupabaseClient, "from">;
  companyId: string;
  jobId: string;
  policyId: string | null;
}>): Promise<PackageMaterializationState> {
  const companyId = normaliseUuid(input.companyId);
  const jobId = normaliseUuid(input.jobId);
  if (!companyId || !jobId) throw new Error("Invalid materialisation state request.");

  const client = input.supabase;
  const [campaignsResult, packagesResult] = (await Promise.all([
    client.from("campaigns").select("id, name, status, policy_id, official_deadline").eq("company_id", companyId).order("created_at", { ascending: false }),
    client.from("campaign_ai_packages").select("campaign_id, ai_generation_job_id, materialized_at").eq("company_id", companyId),
  ])) as [Rows, Rows];

  const campaigns = asRows(campaignsResult?.data);
  const packages = asRows(packagesResult?.data);
  if (campaignsResult?.error || packagesResult?.error || !campaigns || !packages) {
    throw new Error("Could not read the materialisation state.");
  }

  const packageByCampaign = new Map(packages.map((row) => [String(row.campaign_id), row]));
  const materializedInto = campaigns
    .filter((campaign) => packageByCampaign.get(String(campaign.id))?.ai_generation_job_id === jobId)
    .map((campaign) => ({
      id: String(campaign.id),
      name: String(campaign.name ?? ""),
      status: String(campaign.status ?? ""),
      materializedAt: String(packageByCampaign.get(String(campaign.id))?.materialized_at ?? ""),
    }))
    .sort((a, b) => (a.materializedAt < b.materializedAt ? 1 : a.materializedAt > b.materializedAt ? -1 : 0));

  const availableCampaigns = campaigns
    .filter((campaign) => campaign.status === "draft"
      && !packageByCampaign.has(String(campaign.id))
      && (campaign.policy_id === null || campaign.policy_id === undefined || campaign.policy_id === input.policyId))
    .map((campaign) => ({
      id: String(campaign.id),
      name: String(campaign.name ?? ""),
      officialDeadline: typeof campaign.official_deadline === "string" ? campaign.official_deadline : null,
    }));

  return { materializedInto, availableCampaigns };
}
