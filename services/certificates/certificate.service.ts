import { randomUUID } from "node:crypto";
import { createServerSupabaseClient, getCurrentProfile } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { acquireCronLock, CRON_JOB_LOCK_TTL_MS, releaseCronLock } from "@/services/automation/scheduler.service";
import { dispatchNotificationEvent } from "@/services/notifications/event.service";
import { buildCertificateRecord, generateCertificatePdf } from "./certificate-generation.service";
import {
  certificateObjectExists,
  certificateStoragePath,
  getSignedCertificateDownloadUrl,
  removeCertificateObject,
  storeCertificate,
} from "./certificate-storage.service";
import {
  defaultCertificateRequirements,
  evaluateCertificateEligibility as evaluateEligibilityRules,
  type CertificateProgressSnapshot,
  type CertificateRequirementConfig,
} from "./certificate-eligibility.service";
import type { EmployeeCertificate } from "@/types/admin-employee";

export type CertificateRecord = {
  id: string;
  company_id: string;
  employee_id: string;
  campaign_id: string | null;
  certificate_number: string;
  issued_at: string | null;
  expires_at: string | null;
  status: "eligible" | "generating" | "issued" | "expired" | "revoked" | "failed";
  verification_code: string;
  storage_path: string | null;
  created_at: string;
  updated_at: string;
};

type CampaignRequirementRow = {
  id: string;
  company_id: string;
  name: string;
  required_lesson_completion: boolean | null;
  required_quiz_completion: boolean | null;
  required_scenario_completion: boolean | null;
  requires_final_assessment: boolean | null;
  minimum_quiz_score: number | null;
  minimum_final_assessment_score: number | null;
  certificate_expiry_days: number | null;
};

type MissionRow = {
  id: string;
  type: string;
  status: string;
};

type MissionProgressRow = {
  mission_id: string;
  score: number | null;
  status: string;
};

// Returns whether the audit insert succeeded. Insert errors are reported to the caller
// through the return value and are never thrown.
async function logAudit(companyId: string, userId: string | null, action: string, entityId: string, metadata: Record<string, unknown>): Promise<boolean> {
  const { error } = await supabaseAdmin.from("audit_logs").insert({
    company_id: companyId,
    user_id: userId,
    action,
    entity_type: "certificate",
    entity_id: entityId,
    metadata,
  });

  return !error;
}

function resolveRequirementConfig(campaign: CampaignRequirementRow): CertificateRequirementConfig {
  return {
    requiredLessonCompletion: campaign.required_lesson_completion ?? defaultCertificateRequirements.requiredLessonCompletion,
    requiredQuizCompletion: campaign.required_quiz_completion ?? defaultCertificateRequirements.requiredQuizCompletion,
    requiredScenarioCompletion: campaign.required_scenario_completion ?? defaultCertificateRequirements.requiredScenarioCompletion,
    requiresFinalAssessment: campaign.requires_final_assessment ?? defaultCertificateRequirements.requiresFinalAssessment,
    minimumQuizScore: Number(campaign.minimum_quiz_score ?? defaultCertificateRequirements.minimumQuizScore),
    minimumFinalAssessmentScore: Number(campaign.minimum_final_assessment_score ?? defaultCertificateRequirements.minimumFinalAssessmentScore),
    certificateExpiryDays: campaign.certificate_expiry_days ?? defaultCertificateRequirements.certificateExpiryDays,
  };
}

async function getCampaignProgressSnapshot(campaignId: string, employeeId: string): Promise<CertificateProgressSnapshot> {
  const { data: participant } = await supabaseAdmin
    .from("campaign_participants")
    .select("status, completion_percentage")
    .eq("campaign_id", campaignId)
    .eq("employee_id", employeeId)
    .maybeSingle();

  const { data: missions } = await supabaseAdmin
    .from("daily_missions")
    .select("id, type, status")
    .eq("campaign_id", campaignId)
    .eq("employee_id", employeeId);

  const missionRows = (missions ?? []) as MissionRow[];
  const missionIds = missionRows.map((mission) => mission.id);
  const { data: progressRows } = await supabaseAdmin
    .from("mission_progress")
    .select("mission_id, score, status")
    .eq("employee_id", employeeId)
    .in("mission_id", missionIds.length ? missionIds : ["00000000-0000-0000-0000-000000000000"]);

  const progressList = (progressRows ?? []) as MissionProgressRow[];
  const progressMap = new Map(progressList.map((row) => [row.mission_id, row]));
  const lessonMissions = missionRows.filter((mission) => mission.type === "lesson");
  const quizMissions = missionRows.filter((mission) => mission.type === "quiz");
  const scenarioMissions = missionRows.filter((mission) => mission.type === "scenario");
  const finalAssessmentMissions = missionRows.filter((mission) => mission.type === "finalAssessment");

  const requiredLessonsCompleted = lessonMissions.every((mission) => mission.status === "completed");
  const requiredScenariosCompleted = scenarioMissions.every((mission) => mission.status === "completed");

  const quizScores = quizMissions
    .map((mission) => progressMap.get(mission.id)?.score)
    .filter((score): score is number => typeof score === "number");
  const finalScores = finalAssessmentMissions
    .map((mission) => progressMap.get(mission.id)?.score)
    .filter((score): score is number => typeof score === "number");

  const quizScore = quizScores.length ? Math.round(quizScores.reduce((sum: number, score: number) => sum + score, 0) / quizScores.length) : null;
  const finalAssessmentScore = finalScores.length ? Math.round(finalScores.reduce((sum: number, score: number) => sum + score, 0) / finalScores.length) : null;

  return {
    participantStatus: participant?.status === "completed" ? "COMPLETED" : participant?.status === "overdue" ? "OVERDUE" : participant?.status === "active" ? "IN_PROGRESS" : "NOT_STARTED",
    requiredLessonsCompleted,
    requiredQuizzesPassed: quizMissions.every((mission) => mission.status === "completed"),
    requiredScenariosCompleted,
    finalAssessmentPassed: finalAssessmentMissions.length === 0 || finalAssessmentMissions.every((mission) => mission.status === "completed"),
    quizScore,
    finalAssessmentScore,
  };
}

export async function evaluateCampaignCertificateEligibility(campaignId: string, employeeId: string) {
  const { data: campaign, error } = await supabaseAdmin
    .from("campaigns")
    .select("id, company_id, name, required_lesson_completion, required_quiz_completion, required_scenario_completion, requires_final_assessment, minimum_quiz_score, minimum_final_assessment_score, certificate_expiry_days")
    .eq("id", campaignId)
    .single();

  if (error || !campaign) {
    throw new Error("Campaign not found for eligibility.");
  }

  const config = resolveRequirementConfig(campaign as CampaignRequirementRow);
  const snapshot = await getCampaignProgressSnapshot(campaignId, employeeId);
  const evaluation = evaluateEligibilityRules(config, snapshot);

  if (evaluation.eligible) {
    dispatchNotificationEvent({
      id: `evt-certificate-eligible-${campaignId}-${employeeId}`,
      companyId: campaign.company_id,
      createdAt: new Date().toISOString(),
      eventType: "CertificateEligible",
      payload: {
        companyId: campaign.company_id,
        campaignId,
        userId: employeeId,
        title: "Certificate eligible",
        body: `${campaign.name} is now eligible for certificate generation.`,
      },
    });
  }

  return {
    campaign,
    config,
    snapshot,
    evaluation,
  };
}

export class CertificateOperationInProgressError extends Error {
  constructor() {
    super("A certificate operation for this employee and campaign is already in progress.");
    this.name = "CertificateOperationInProgressError";
  }
}

function certificateIssuanceLockName(companyId: string, employeeId: string, campaignId: string) {
  return `certificate-issuance:${companyId}:${employeeId}:${campaignId}`;
}

function reportCertificateLockIssue(error: unknown, outcome: string) {
  try {
    reportServerError(error, { component: "certificates", operation: "issuance_lock", outcome });
  } catch {
    // Reporting must never replace the task outcome.
  }
}

// Serialises issuance and reissue for one company, employee and campaign. The lock is not
// re-entrant: never call this from inside a task that already holds it.
// Every caller must run in a function whose maximum execution time is 120 seconds or less,
// well inside the lock lease (CRON_JOB_LOCK_TTL_MS), so a live operation never outlives it.
async function withCertificateIssuanceLock<T>(
  companyId: string,
  employeeId: string,
  campaignId: string,
  task: () => Promise<T>
): Promise<T> {
  const lockName = certificateIssuanceLockName(companyId, employeeId, campaignId);
  const ownerToken = randomUUID();
  const lock = await acquireCronLock(lockName, CRON_JOB_LOCK_TTL_MS, ownerToken);

  if (!lock.acquired) {
    throw new CertificateOperationInProgressError();
  }

  try {
    return await task();
  } finally {
    try {
      const released = await releaseCronLock(lockName, ownerToken);
      if (!released) {
        reportCertificateLockIssue(new Error("Certificate issuance lock was not held at release."), "lock_not_held_at_release");
      }
    } catch (releaseError) {
      reportCertificateLockIssue(releaseError, "lock_release_failed");
    }
  }
}

export async function issueCertificate(campaignId: string, employeeId: string) {
  const eligibility = await evaluateCampaignCertificateEligibility(campaignId, employeeId);

  if (!eligibility.evaluation.eligible) {
    return {
      issued: false,
      reasons: eligibility.evaluation.reasons,
      certificate: null,
    };
  }

  return withCertificateIssuanceLock(eligibility.campaign.company_id, employeeId, campaignId, async () => {
    const existing = await supabaseAdmin
      .from("certificates")
      .select("id, company_id, employee_id, campaign_id, certificate_number, issued_at, expires_at, status, verification_code, storage_path, created_at, updated_at")
      .eq("company_id", eligibility.campaign.company_id)
      .eq("employee_id", employeeId)
      .eq("campaign_id", campaignId)
      .in("status", ["issued", "eligible", "generating"])
      .maybeSingle();

    if (existing.data) {
      return {
        issued: true,
        reasons: [],
        certificate: existing.data as CertificateRecord,
      };
    }

    const now = new Date();
    const issuedAt = now.toISOString();
    const expiryDays = eligibility.config.certificateExpiryDays;
    const expiresAt = typeof expiryDays === "number" && expiryDays > 0
      ? new Date(now.getTime() + expiryDays * 24 * 60 * 60 * 1000).toISOString()
      : null;

    const { certificate } = await generateAndPersistCertificate({
      companyId: eligibility.campaign.company_id,
      employeeId,
      campaignId,
      campaignName: eligibility.campaign.name,
      issuedAt,
      expiresAt,
      auditActorId: employeeId,
    });

    return {
      issued: true,
      reasons: [],
      certificate,
    };
  });
}

export type CertificateGenerationStage = "insert" | "pdf" | "upload" | "finalize";
export type CertificatePdfCleanup = "not_uploaded" | "removed" | "retained" | "unknown_state_retained";

export class CertificateGenerationFailedError extends Error {
  readonly certificateId: string | null;
  readonly stage: CertificateGenerationStage;
  readonly pdfCleanup: CertificatePdfCleanup;

  constructor(certificateId: string | null, stage: CertificateGenerationStage, pdfCleanup: CertificatePdfCleanup, cause: unknown) {
    super(`Certificate generation failed at the ${stage} stage.`, { cause });
    this.name = "CertificateGenerationFailedError";
    this.certificateId = certificateId;
    this.stage = stage;
    this.pdfCleanup = pdfCleanup;
  }
}

export class CertificateGenerationOutcomeUnknownError extends Error {
  readonly certificateId: string;
  readonly stage: CertificateGenerationStage;

  constructor(certificateId: string, stage: CertificateGenerationStage, cause: unknown) {
    super(`Certificate generation outcome could not be confirmed after the ${stage} stage.`, { cause });
    this.name = "CertificateGenerationOutcomeUnknownError";
    this.certificateId = certificateId;
    this.stage = stage;
  }
}

type CertificateGenerationInput = {
  companyId: string;
  employeeId: string;
  campaignId: string;
  campaignName: string;
  issuedAt: string;
  expiresAt: string | null;
  auditActorId: string | null;
  // Used instead of NEXT_PUBLIC_SITE_URL and its localhost fallback when supplied.
  verificationBaseUrl?: string;
  // Used instead of looking up the employee and company names when supplied.
  displayNames?: { employeeName: string; companyName: string };
  // Enables verified failure handling: conditional status transitions, a persisted-state
  // check, and PDF removal only once the database confirms the certificate is "failed".
  removeUploadedPdfOnFailure?: boolean;
};

export type CertificateGenerationResult = {
  certificate: CertificateRecord;
  audit: { started: boolean; completed: boolean };
};

const CERTIFICATE_COLUMNS = "id, company_id, employee_id, campaign_id, certificate_number, issued_at, expires_at, status, verification_code, storage_path, created_at, updated_at";

// Shared generation pipeline: inserts a "generating" draft, renders and stores the PDF,
// then marks the row "issued". Callers own eligibility and duplicate checks.
// Without removeUploadedPdfOnFailure, any failure after the draft insert marks the row
// "failed" unconditionally and rethrows the original error (normal issuance behaviour).
// Exported for direct tests only; not part of the public certificate service index.
export async function generateAndPersistCertificate(input: CertificateGenerationInput): Promise<CertificateGenerationResult> {
  const { companyId, employeeId, campaignId, issuedAt, auditActorId } = input;
  const verifiedFailureHandling = input.removeUploadedPdfOnFailure === true;

  const draftRecord = buildCertificateRecord({
    companyId,
    employeeId,
    campaignId,
    issuedAt,
    expiresAt: input.expiresAt,
  });

  const { data: inserted, error: insertError } = await supabaseAdmin
    .from("certificates")
    .insert(draftRecord)
    .select("id, company_id, employee_id, campaign_id, certificate_number, issued_at, expires_at, status, verification_code, storage_path, created_at, updated_at")
    .single();

  if (insertError || !inserted) {
    if (verifiedFailureHandling) {
      throw new CertificateGenerationFailedError(null, "insert", "not_uploaded", insertError);
    }
    throw new Error(insertError?.message || "Failed to create certificate draft.");
  }

  const started = await logAudit(companyId, auditActorId, "Certificate Generation Started", inserted.id, {
    campaignId,
    employeeId,
  });

  let stage: CertificateGenerationStage = "pdf";
  let uploadAttempted = false;

  try {
    let employeeName: string;
    let companyName: string;
    if (input.displayNames) {
      ({ employeeName, companyName } = input.displayNames);
    } else {
      const { data: employee } = await supabaseAdmin
        .from("profiles")
        .select("first_name, last_name")
        .eq("id", employeeId)
        .single();
      const { data: company } = await supabaseAdmin
        .from("companies")
        .select("name")
        .eq("id", companyId)
        .single();
      employeeName = `${employee?.first_name ?? ""} ${employee?.last_name ?? ""}`.trim() || "Employee";
      companyName = company?.name ?? "SafetyXP";
    }

    const siteUrl = input.verificationBaseUrl ?? (process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000");
    const verificationUrl = `${siteUrl.replace(/\/$/, "")}/verify/${inserted.verification_code}`;

    const pdfBytes = await generateCertificatePdf({
      employeeName,
      campaignName: input.campaignName,
      companyName,
      certificateNumber: inserted.certificate_number,
      verificationCode: inserted.verification_code,
      issuedAt: inserted.issued_at ?? issuedAt,
      expiresAt: inserted.expires_at,
      verificationUrl,
    });

    stage = "upload";
    uploadAttempted = true;
    const storage = await storeCertificate(inserted.id, inserted.company_id, pdfBytes);

    stage = "finalize";
    let finalize = supabaseAdmin
      .from("certificates")
      .update({
        status: "issued",
        storage_path: storage.storagePath,
        updated_at: new Date().toISOString(),
      })
      .eq("id", inserted.id);
    if (verifiedFailureHandling) {
      finalize = finalize.eq("status", "generating");
    }
    const { data: updated, error: updateError } = await finalize
      .select("id, company_id, employee_id, campaign_id, certificate_number, issued_at, expires_at, status, verification_code, storage_path, created_at, updated_at")
      .single();

    if (updateError || !updated) {
      throw new Error(updateError?.message || "Failed to finalize certificate.");
    }

    const completed = await logAudit(inserted.company_id, auditActorId, "Certificate Generated", inserted.id, {
      campaignId,
      employeeId,
      status: "issued",
    });

    return { certificate: updated as CertificateRecord, audit: { started, completed } };
  } catch (error) {
    if (verifiedFailureHandling) {
      return resolveVerifiedGenerationFailure({
        error,
        stage,
        uploadAttempted,
        certificateId: inserted.id,
        companyId: inserted.company_id,
        campaignId,
        employeeId,
        auditActorId,
        started,
      });
    }

    await supabaseAdmin
      .from("certificates")
      .update({ status: "failed", updated_at: new Date().toISOString() })
      .eq("id", inserted.id);

    await logAudit(inserted.company_id, auditActorId, "Certificate Generation Failed", inserted.id, {
      campaignId,
      employeeId,
      error: error instanceof Error ? error.message : "Unknown",
    });

    throw error;
  }
}

type PersistedCertificateState =
  | { state: "issued"; certificate: CertificateRecord }
  | { state: "failed" }
  | { state: "unknown" };

// A failed or ambiguous database response does not prove the finalize update did not
// commit. Mark "failed" only while the row is still "generating"; otherwise read back the
// stored state. Anything that cannot be confirmed is reported as unknown.
async function confirmPersistedCertificateState(certificateId: string, expectedPath: string): Promise<PersistedCertificateState> {
  try {
    const { data: marked, error: markError } = await supabaseAdmin
      .from("certificates")
      .update({ status: "failed", updated_at: new Date().toISOString() })
      .eq("id", certificateId)
      .eq("status", "generating")
      .select("id");

    if (!markError && Array.isArray(marked) && marked.length === 1) {
      return { state: "failed" };
    }
  } catch {
    // Fall through to reading the persisted state.
  }

  try {
    const { data, error } = await supabaseAdmin
      .from("certificates")
      .select(CERTIFICATE_COLUMNS)
      .eq("id", certificateId)
      .maybeSingle();

    if (error || !data) return { state: "unknown" };
    if (data.status === "issued" && data.storage_path === expectedPath) {
      return { state: "issued", certificate: data as CertificateRecord };
    }
    if (data.status === "failed") return { state: "failed" };
    return { state: "unknown" };
  } catch {
    return { state: "unknown" };
  }
}

function reportCertificateGenerationIssue(error: unknown, stage: CertificateGenerationStage, outcome: string) {
  try {
    reportServerError(error, { component: "certificates", operation: "generate_certificate", failure_scope: stage, outcome });
  } catch {
    // Reporting must never replace the generation outcome.
  }
}

async function logAuditSafely(...args: Parameters<typeof logAudit>): Promise<boolean> {
  try {
    return await logAudit(...args);
  } catch {
    return false;
  }
}

async function resolveVerifiedGenerationFailure(context: {
  error: unknown;
  stage: CertificateGenerationStage;
  uploadAttempted: boolean;
  certificateId: string;
  companyId: string;
  campaignId: string;
  employeeId: string;
  auditActorId: string | null;
  started: boolean;
}): Promise<CertificateGenerationResult> {
  const { error, stage, uploadAttempted, certificateId, companyId, campaignId, employeeId, auditActorId, started } = context;
  const expectedPath = certificateStoragePath(companyId, certificateId);
  const persisted = await confirmPersistedCertificateState(certificateId, expectedPath);

  if (persisted.state === "issued") {
    reportCertificateGenerationIssue(error, stage, "finalize_ambiguous_recovered");
    const completed = await logAuditSafely(companyId, auditActorId, "Certificate Generated", certificateId, {
      campaignId,
      employeeId,
      status: "issued",
    });
    return { certificate: persisted.certificate, audit: { started, completed } };
  }

  if (persisted.state === "failed") {
    let pdfCleanup: CertificatePdfCleanup = "not_uploaded";
    if (uploadAttempted) {
      const removal = await removeCertificateObject(expectedPath).catch(() => ({ ok: false as const }));
      pdfCleanup = removal.ok ? "removed" : "retained";
      if (!removal.ok) {
        reportCertificateGenerationIssue(error, stage, "pdf_retained_remove_failed");
      }
    }

    const audited = await logAuditSafely(companyId, auditActorId, "Certificate Generation Failed", certificateId, {
      campaignId,
      employeeId,
      failureStage: stage,
      pdfCleanup,
    });
    if (!audited) {
      reportCertificateGenerationIssue(error, stage, "failure_audit_failed");
    }

    throw new CertificateGenerationFailedError(certificateId, stage, pdfCleanup, error);
  }

  const pdfCleanup: CertificatePdfCleanup = uploadAttempted ? "unknown_state_retained" : "not_uploaded";
  reportCertificateGenerationIssue(error, stage, "generation_outcome_unknown");
  const audited = await logAuditSafely(companyId, auditActorId, "Certificate Generation Outcome Unknown", certificateId, {
    campaignId,
    employeeId,
    failureStage: stage,
    pdfCleanup,
  });
  if (!audited) {
    reportCertificateGenerationIssue(error, stage, "outcome_unknown_audit_failed");
  }

  throw new CertificateGenerationOutcomeUnknownError(certificateId, stage, error);
}

export async function getEmployeeCertificates() {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return [] as CertificateRecord[];
  }

  const { data } = await supabase
    .from("certificates")
    .select("id, company_id, employee_id, campaign_id, certificate_number, issued_at, expires_at, status, verification_code, storage_path, created_at, updated_at, campaigns(name)")
    .eq("employee_id", user.id)
    .order("created_at", { ascending: false });

  return (data ?? []) as unknown as CertificateRecord[];
}

export async function hasIssuedEmployeeCertificate() {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError) {
    throw new Error("Could not verify the authenticated user for certificate lookup.");
  }

  if (!user) {
    return false;
  }

  const { data, error } = await supabase
    .from("certificates")
    .select("id")
    .eq("employee_id", user.id)
    .eq("status", "issued")
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new Error("Could not check employee certificate availability.");
  }

  return Boolean(data);
}

export async function getCompanyCertificates() {
  const supabase = await createServerSupabaseClient();
  const profile = await getCurrentProfile();

  if (!profile || (profile.role !== "admin" && profile.role !== "super_admin")) {
    return [] as CertificateRecord[];
  }

  const { data } = await supabase
    .from("certificates")
    .select("id, company_id, employee_id, campaign_id, certificate_number, issued_at, expires_at, status, verification_code, storage_path, created_at, updated_at, profiles(first_name,last_name,department_id), campaigns(name)")
    .eq("company_id", profile.company_id)
    .order("created_at", { ascending: false });

  return (data ?? []) as unknown as CertificateRecord[];
}

export async function getCompanyEmployeeCertificates(employeeId: string) {
  const supabase = await createServerSupabaseClient();
  const profile = await getCurrentProfile();

  if (!profile || (profile.role !== "admin" && profile.role !== "super_admin")) {
    throw new Error("Unauthorized to view company certificates.");
  }

  const { data, error } = await supabase
    .from("certificates")
    .select("id, company_id, employee_id, campaign_id, certificate_number, issued_at, expires_at, status, verification_code, storage_path, created_at, updated_at, campaigns(name)")
    .eq("company_id", profile.company_id)
    .eq("employee_id", employeeId)
    .order("created_at", { ascending: false });

  if (error) {
    throw new Error("Could not load employee certificates.");
  }

  const records = (data ?? []) as unknown as Array<CertificateRecord & {
    campaigns?: { name?: string } | Array<{ name?: string }> | null;
  }>;

  return records.map((certificate): EmployeeCertificate => {
    const campaign = Array.isArray(certificate.campaigns)
      ? certificate.campaigns[0]
      : certificate.campaigns;

    return {
      id: certificate.id,
      campaignName: campaign?.name ?? null,
      status: certificate.status,
      issuedAt: certificate.issued_at,
      expiresAt: certificate.expires_at,
    };
  });
}

export async function getCertificate(certificateId: string) {
  const supabase = await createServerSupabaseClient();
  const { data } = await supabase
    .from("certificates")
    .select("id, company_id, employee_id, campaign_id, certificate_number, issued_at, expires_at, status, verification_code, storage_path, created_at, updated_at")
    .eq("id", certificateId)
    .maybeSingle();

  return (data ?? null) as CertificateRecord | null;
}

// Neutral codes only: audit metadata is readable by employees of the same company.
export const REVOCATION_REASON_CODES = ["issued_in_error", "requirements_not_met", "administrative_action", "other"] as const;
export type RevocationReasonCode = (typeof REVOCATION_REASON_CODES)[number];

export function isRevocationReasonCode(value: unknown): value is RevocationReasonCode {
  return typeof value === "string" && (REVOCATION_REASON_CODES as readonly string[]).includes(value);
}

export type CertificateRevocationErrorCode =
  | "forbidden"
  | "not_found"
  | "invalid_reason_code"
  | "already_revoked"
  | "not_revocable"
  | "operation_in_progress"
  | "lookup_failed"
  | "audit_unavailable"
  | "revocation_failed"
  | "revocation_state_unknown"
  | "revoked_audit_incomplete";

const CERTIFICATE_REVOCATION_ERROR_MESSAGES: Record<CertificateRevocationErrorCode, string> = {
  forbidden: "Only company administrators can revoke certificates.",
  not_found: "Certificate not found.",
  invalid_reason_code: "A valid revocation reason code is required.",
  already_revoked: "This certificate has already been revoked.",
  not_revocable: "Only currently issued certificates can be revoked.",
  operation_in_progress: "A certificate operation for this employee and campaign is already in progress.",
  lookup_failed: "The certificate could not be loaded.",
  audit_unavailable: "The revocation could not be recorded, so the certificate was not revoked.",
  revocation_failed: "The certificate could not be revoked and remains valid.",
  revocation_state_unknown:
    "The certificate's revocation status could not be confirmed. Manual administrator review is required.",
  revoked_audit_incomplete: "The certificate was revoked, but its revocation audit record could not be written.",
};

// The message is fixed per code; underlying database errors are kept only as a
// non-enumerable cause and never appear in the message.
export class CertificateRevocationError extends Error {
  readonly code: CertificateRevocationErrorCode;
  readonly certificateId?: string;

  constructor(code: CertificateRevocationErrorCode, details: { certificateId?: string } = {}, cause?: unknown) {
    super(CERTIFICATE_REVOCATION_ERROR_MESSAGES[code], cause === undefined ? undefined : { cause });
    this.name = "CertificateRevocationError";
    this.code = code;
    if (details.certificateId !== undefined) this.certificateId = details.certificateId;
  }
}

export type RevocationConfirmation = "conditional_update" | "reread";

// Lock key segment for certificates without a campaign. Campaign IDs are UUIDs, so it never
// collides with a real campaign; issuance and reissue always lock with a campaign ID.
const NO_CAMPAIGN_LOCK_KEY = "no-campaign";

function reportRevocationIssue(error: unknown, failureScope: string, outcome: string) {
  try {
    reportServerError(error, { component: "certificates", operation: "revoke_certificate", failure_scope: failureScope, outcome });
  } catch {
    // Reporting must never replace the revocation outcome.
  }
}

// A certificate in another company is indistinguishable from a missing one.
async function loadRevocationCandidate(certificateId: string, companyId: string): Promise<CertificateRecord | null> {
  try {
    const { data, error } = await supabaseAdmin
      .from("certificates")
      .select(CERTIFICATE_COLUMNS)
      .eq("id", certificateId)
      .eq("company_id", companyId)
      .maybeSingle();

    if (error) throw error;
    const record = (data as CertificateRecord | null) ?? null;
    return record && record.company_id === companyId ? record : null;
  } catch (error) {
    reportRevocationIssue(error, "lookup", "lookup_failed");
    throw new CertificateRevocationError("lookup_failed", {}, error);
  }
}

// The stored status alone decides revocability. An issued certificate past expires_at is
// still revocable: nothing moves issued certificates to "expired".
function assertRevocable(certificate: CertificateRecord) {
  if (certificate.status === "revoked") {
    throw new CertificateRevocationError("already_revoked");
  }
  if (certificate.status !== "issued") {
    throw new CertificateRevocationError("not_revocable");
  }
}

// Revokes only while the certificate is still "issued". An error or zero-row response is
// not trusted: the stored status is read back before deciding the outcome.
async function applyRevocation(
  certificate: CertificateRecord,
  companyId: string
): Promise<{ certificate: CertificateRecord; confirmedBy: RevocationConfirmation }> {
  try {
    const { data, error } = await supabaseAdmin
      .from("certificates")
      .update({ status: "revoked", updated_at: new Date().toISOString() })
      .eq("id", certificate.id)
      .eq("company_id", companyId)
      .eq("status", "issued")
      .select(CERTIFICATE_COLUMNS);
    if (!error && Array.isArray(data) && data.length === 1) {
      return { certificate: data[0] as CertificateRecord, confirmedBy: "conditional_update" };
    }
  } catch {
    // Fall through to reading the persisted status.
  }

  let persisted: CertificateRecord | null = null;
  try {
    const { data, error } = await supabaseAdmin
      .from("certificates")
      .select(CERTIFICATE_COLUMNS)
      .eq("id", certificate.id)
      .eq("company_id", companyId)
      .maybeSingle();
    if (!error && data) {
      persisted = data as CertificateRecord;
    }
  } catch {
    persisted = null;
  }

  const details = { certificateId: certificate.id };

  if (persisted?.status === "revoked") {
    reportRevocationIssue(new Error("Certificate revocation was confirmed by re-read."), "revoke", "revoke_ambiguous_recovered");
    return { certificate: persisted, confirmedBy: "reread" };
  }

  if (persisted?.status === "issued") {
    reportRevocationIssue(new Error("Certificate could not be revoked."), "revoke", "revocation_failed");
    throw new CertificateRevocationError("revocation_failed", details);
  }

  reportRevocationIssue(new Error("Certificate status could not be established."), "revoke", "revocation_state_unknown");
  throw new CertificateRevocationError("revocation_state_unknown", details);
}

// Revokes an issued certificate. The actor must be the signed-in company administrator.
// Every read and write is scoped to that administrator's company and runs under the shared
// issuance lock, so a revocation never interleaves with issuance or reissue.
export async function revokeCertificate(
  certificateId: string,
  adminActorId: string,
  reasonCode: RevocationReasonCode
): Promise<CertificateRecord> {
  if (!isRevocationReasonCode(reasonCode)) {
    throw new CertificateRevocationError("invalid_reason_code");
  }

  const profile = await getCurrentProfile();
  if (
    !profile ||
    !profile.company_id ||
    (profile.role !== "admin" && profile.role !== "super_admin") ||
    profile.id !== adminActorId
  ) {
    throw new CertificateRevocationError("forbidden");
  }
  const companyId: string = profile.company_id;

  const preLock = await loadRevocationCandidate(certificateId, companyId);
  if (!preLock) {
    throw new CertificateRevocationError("not_found");
  }
  assertRevocable(preLock);

  try {
    return await withCertificateIssuanceLock(
      preLock.company_id,
      preLock.employee_id,
      preLock.campaign_id ?? NO_CAMPAIGN_LOCK_KEY,
      async () => {
        const current = await loadRevocationCandidate(certificateId, companyId);
        if (!current) {
          throw new CertificateRevocationError("not_found");
        }
        if (current.employee_id !== preLock.employee_id || current.campaign_id !== preLock.campaign_id) {
          throw new CertificateRevocationError("not_revocable");
        }
        assertRevocable(current);

        const requested = await logAuditSafely(companyId, profile.id, "Certificate Revocation Requested", current.id, { reasonCode });
        if (!requested) {
          reportRevocationIssue(new Error("Revocation request audit write failed."), "audit", "audit_unavailable");
          throw new CertificateRevocationError("audit_unavailable");
        }

        const revoked = await applyRevocation(current, companyId);

        const audited = await logAuditSafely(companyId, profile.id, "Certificate Revoked", current.id, {
          reasonCode,
          revocationConfirmedBy: revoked.confirmedBy,
        });
        if (!audited) {
          reportRevocationIssue(new Error("Revocation audit write failed."), "audit", "revoked_audit_incomplete");
          throw new CertificateRevocationError("revoked_audit_incomplete", { certificateId: current.id });
        }

        return revoked.certificate;
      }
    );
  } catch (error) {
    if (error instanceof CertificateOperationInProgressError) {
      throw new CertificateRevocationError("operation_in_progress", {}, error);
    }
    throw error;
  }
}

export const REISSUE_REASON_CODES = ["name_correction", "details_correction", "document_reissue", "other"] as const;
export type ReissueReasonCode = (typeof REISSUE_REASON_CODES)[number];

export function isReissueReasonCode(value: unknown): value is ReissueReasonCode {
  return typeof value === "string" && (REISSUE_REASON_CODES as readonly string[]).includes(value);
}

// Returns the normalised origin of NEXT_PUBLIC_SITE_URL, or null when it is missing or not
// a bare origin. HTTPS is required in production; HTTP is accepted only outside production.
// There is deliberately no fallback, and the raw value is never logged.
export function resolveVerificationBaseUrl(): string | null {
  const raw = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (!raw || /[?#]/.test(raw)) return null;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  const httpAllowed = process.env.NODE_ENV !== "production";
  if (url.protocol !== "https:" && !(httpAllowed && url.protocol === "http:")) return null;
  if (url.username || url.password) return null;
  if (url.pathname !== "/" || url.search || url.hash) return null;

  return url.origin;
}

export type CertificateReissueErrorCode =
  | "forbidden"
  | "invalid_reason"
  | "config_error"
  | "not_found"
  | "lookup_failed"
  | "not_reissuable"
  | "expired"
  | "evidence_incomplete"
  | "evidence_unverifiable"
  | "cleanup_audit_failed"
  | "conflicting_certificate"
  | "replacement_not_issued"
  | "replacement_outcome_unknown"
  | "replacement_issued_audit_incomplete"
  | "replacement_issued_original_not_revoked"
  | "replacement_issued_original_state_unknown"
  | "completed_with_audit_gap";

export type ReissueEvidenceCheck =
  | "campaign_id"
  | "issued_at"
  | "certificate_number"
  | "verification_code"
  | "storage_path"
  | "employee"
  | "campaign"
  | "company"
  | "participant"
  | "generation_audit"
  | "stored_pdf";

const CERTIFICATE_REISSUE_ERROR_MESSAGES: Record<CertificateReissueErrorCode, string> = {
  forbidden: "Only company administrators can reissue certificates.",
  invalid_reason: "A valid reissue reason code is required.",
  config_error: "Certificate verification URL is not configured.",
  not_found: "Certificate not found.",
  lookup_failed: "The certificate could not be loaded.",
  not_reissuable: "Only currently issued certificates can be reissued.",
  expired: "Expired certificates cannot be reissued.",
  evidence_incomplete: "Certificate issuance evidence is incomplete.",
  evidence_unverifiable: "Certificate issuance evidence could not be verified.",
  cleanup_audit_failed: "An abandoned certificate draft could not be recorded.",
  conflicting_certificate: "Another active certificate exists for this employee and campaign.",
  replacement_not_issued: "The replacement could not be issued. The original certificate remains valid.",
  replacement_outcome_unknown: "The replacement outcome could not be confirmed. The original certificate remains valid.",
  replacement_issued_audit_incomplete:
    "The replacement was issued, but its audit record is incomplete. The original certificate remains valid.",
  replacement_issued_original_not_revoked:
    "The replacement certificate was issued, but the original could not be revoked and remains valid. Manual administrator action is required.",
  replacement_issued_original_state_unknown:
    "The replacement certificate was issued, but the original certificate's status could not be confirmed. Manual administrator review is required.",
  completed_with_audit_gap: "The certificate was reissued, but the supersession audit record could not be written.",
};

// The message is fixed per code; underlying database or storage errors are kept only as a
// non-enumerable cause and never appear in the message.
export class CertificateReissueError extends Error {
  readonly code: CertificateReissueErrorCode;
  readonly replacementCertificateId?: string;
  readonly originalCertificateId?: string;
  readonly failedChecks?: readonly ReissueEvidenceCheck[];

  constructor(
    code: CertificateReissueErrorCode,
    details: {
      replacementCertificateId?: string;
      originalCertificateId?: string;
      failedChecks?: readonly ReissueEvidenceCheck[];
    } = {},
    cause?: unknown
  ) {
    super(CERTIFICATE_REISSUE_ERROR_MESSAGES[code], cause === undefined ? undefined : { cause });
    this.name = "CertificateReissueError";
    this.code = code;
    if (details.replacementCertificateId !== undefined) this.replacementCertificateId = details.replacementCertificateId;
    if (details.originalCertificateId !== undefined) this.originalCertificateId = details.originalCertificateId;
    if (details.failedChecks !== undefined) this.failedChecks = Object.freeze([...details.failedChecks]);
  }
}

export type ReissueAuditWarning = "generation_started_audit_missing";

export type CertificateReissueResult = {
  certificate: CertificateRecord;
  supersededCertificateId: string;
  auditWarnings: ReissueAuditWarning[];
};

type ReissuableCertificate = CertificateRecord & { campaign_id: string; issued_at: string };

const CERTIFICATE_NUMBER_PATTERN = /^SXP-\d{4}-[0-9A-F]{8}$/;
const VERIFICATION_CODE_PATTERN = /^[A-Za-z0-9_-]{32}$/;
// Drafts still "generating" this long after their last update cannot belong to a live
// operation: lock holders finish within 120 seconds, well inside the lock lease.
const ABANDONED_DRAFT_GRACE_MS = 60_000;

function reportReissueIssue(error: unknown, failureScope: string, outcome: string) {
  try {
    reportServerError(error, { component: "certificates", operation: "reissue_certificate", failure_scope: failureScope, outcome });
  } catch {
    // Reporting must never replace the reissue outcome.
  }
}

async function loadCompanyCertificate(certificateId: string, companyId: string): Promise<CertificateRecord | null> {
  try {
    const { data, error } = await supabaseAdmin
      .from("certificates")
      .select(CERTIFICATE_COLUMNS)
      .eq("id", certificateId)
      .eq("company_id", companyId)
      .maybeSingle();

    if (error) {
      throw new CertificateReissueError("lookup_failed", { originalCertificateId: certificateId }, error);
    }
    return (data as CertificateRecord | null) ?? null;
  } catch (error) {
    if (error instanceof CertificateReissueError) throw error;
    throw new CertificateReissueError("lookup_failed", { originalCertificateId: certificateId }, error);
  }
}

// Status, expiry and the consistency of the certificate row itself. These checks use only
// the row, so they run before the lock and again on the re-read under the lock.
function assertReissuableCertificate(certificate: CertificateRecord): ReissuableCertificate {
  const originalCertificateId = certificate.id;

  if (certificate.status !== "issued") {
    throw new CertificateReissueError("not_reissuable", { originalCertificateId });
  }

  if (certificate.expires_at !== null) {
    const expiresAt = Date.parse(certificate.expires_at);
    if (Number.isNaN(expiresAt) || expiresAt <= Date.now()) {
      throw new CertificateReissueError("expired", { originalCertificateId });
    }
  }

  const failedChecks: ReissueEvidenceCheck[] = [];
  if (!certificate.company_id) failedChecks.push("company");
  if (!certificate.employee_id) failedChecks.push("employee");
  if (!certificate.campaign_id) failedChecks.push("campaign_id");
  if (!certificate.issued_at) failedChecks.push("issued_at");
  if (!CERTIFICATE_NUMBER_PATTERN.test(certificate.certificate_number ?? "")) failedChecks.push("certificate_number");
  if (!VERIFICATION_CODE_PATTERN.test(certificate.verification_code ?? "")) failedChecks.push("verification_code");
  if (!certificate.company_id || certificate.storage_path !== certificateStoragePath(certificate.company_id, certificate.id)) {
    failedChecks.push("storage_path");
  }

  if (failedChecks.length > 0) {
    throw new CertificateReissueError("evidence_incomplete", { originalCertificateId, failedChecks });
  }

  return certificate as ReissuableCertificate;
}

type ReissueEvidence = { employeeName: string; companyName: string; campaignName: string };

// Consistency checks against related records and storage. They do not prove the original
// PDF was generated by the application; database and storage hardening is still required.
async function verifyReissueEvidence(original: ReissuableCertificate): Promise<ReissueEvidence> {
  const failedChecks: ReissueEvidenceCheck[] = [];
  let unverifiable = false;
  let employeeName = "";
  let companyName = "";
  let campaignName = "";

  const lookup = async <T>(query: () => PromiseLike<{ data: T | null; error: unknown }>): Promise<T | null | undefined> => {
    try {
      const { data, error } = await query();
      if (error) {
        unverifiable = true;
        return undefined;
      }
      return data;
    } catch {
      unverifiable = true;
      return undefined;
    }
  };

  const employee = await lookup<{ company_id: string; first_name: string | null; last_name: string | null }>(() =>
    supabaseAdmin.from("profiles").select("id, company_id, first_name, last_name").eq("id", original.employee_id).maybeSingle()
  );
  if (employee === null || (employee && employee.company_id !== original.company_id)) {
    failedChecks.push("employee");
  } else if (employee) {
    employeeName = `${employee.first_name ?? ""} ${employee.last_name ?? ""}`.trim();
    if (!employeeName) failedChecks.push("employee");
  }

  const campaign = await lookup<{ company_id: string; name: string | null }>(() =>
    supabaseAdmin.from("campaigns").select("id, company_id, name").eq("id", original.campaign_id).maybeSingle()
  );
  if (campaign === null || (campaign && (campaign.company_id !== original.company_id || !campaign.name))) {
    failedChecks.push("campaign");
  } else if (campaign) {
    campaignName = campaign.name as string;
  }

  const company = await lookup<{ name: string | null }>(() =>
    supabaseAdmin.from("companies").select("id, name").eq("id", original.company_id).maybeSingle()
  );
  if (company === null || (company && !company.name)) {
    failedChecks.push("company");
  } else if (company) {
    companyName = company.name as string;
  }

  const participant = await lookup<{ status: string }>(() =>
    supabaseAdmin
      .from("campaign_participants")
      .select("id, status")
      .eq("campaign_id", original.campaign_id)
      .eq("employee_id", original.employee_id)
      .maybeSingle()
  );
  if (participant === null || (participant && participant.status !== "completed")) {
    failedChecks.push("participant");
  }

  const generationAudit = await lookup<Array<{ id: string }>>(() =>
    supabaseAdmin
      .from("audit_logs")
      .select("id")
      .eq("company_id", original.company_id)
      .eq("entity_type", "certificate")
      .eq("entity_id", original.id)
      .eq("action", "Certificate Generated")
      .limit(1)
  );
  if (Array.isArray(generationAudit) && generationAudit.length === 0) {
    failedChecks.push("generation_audit");
  } else if (generationAudit !== undefined && !Array.isArray(generationAudit)) {
    unverifiable = true;
  }

  const storedPdf = await certificateObjectExists(original.storage_path as string);
  if (storedPdf === "absent") failedChecks.push("stored_pdf");
  if (storedPdf === "unknown") unverifiable = true;

  if (unverifiable) {
    throw new CertificateReissueError("evidence_unverifiable", { originalCertificateId: original.id });
  }
  if (failedChecks.length > 0) {
    throw new CertificateReissueError("evidence_incomplete", { originalCertificateId: original.id, failedChecks });
  }

  return { employeeName, companyName, campaignName };
}

// Marks abandoned "generating" drafts for this employee and campaign as failed. Each update
// is conditional on the draft still being "generating" and still stale, so a draft that has
// since been finalised or changed is never overwritten. Draft PDFs are never deleted here.
async function failAbandonedCertificateDrafts(original: ReissuableCertificate, actorId: string) {
  const cutoff = new Date(Date.now() - CRON_JOB_LOCK_TTL_MS - ABANDONED_DRAFT_GRACE_MS).toISOString();

  let drafts: Array<{ id: string; updated_at: string }>;
  try {
    const { data, error } = await supabaseAdmin
      .from("certificates")
      .select("id, updated_at")
      .eq("company_id", original.company_id)
      .eq("employee_id", original.employee_id)
      .eq("campaign_id", original.campaign_id)
      .eq("status", "generating")
      .lt("updated_at", cutoff);
    if (error) throw error;
    drafts = (data ?? []) as Array<{ id: string; updated_at: string }>;
  } catch (error) {
    throw new CertificateReissueError("lookup_failed", { originalCertificateId: original.id }, error);
  }

  let auditFailed = false;
  for (const draft of drafts) {
    try {
      const { data: marked, error: markError } = await supabaseAdmin
        .from("certificates")
        .update({ status: "failed", updated_at: new Date().toISOString() })
        .eq("id", draft.id)
        .eq("status", "generating")
        .lt("updated_at", cutoff)
        .select("id");

      if (markError) {
        reportReissueIssue(markError, "draft_cleanup", "draft_cleanup_failed");
        continue;
      }
      if (!Array.isArray(marked) || marked.length !== 1) {
        continue;
      }

      const audited = await logAuditSafely(original.company_id, actorId, "Certificate Generation Abandoned", draft.id, {
        campaignId: original.campaign_id,
        employeeId: original.employee_id,
        abandonedSince: draft.updated_at,
        cutoff,
        detectedDuring: "reissue",
      });
      if (!audited) {
        auditFailed = true;
        reportReissueIssue(new Error("Abandoned draft audit write failed."), "draft_cleanup", "cleanup_audit_failed");
      }
    } catch (error) {
      reportReissueIssue(error, "draft_cleanup", "draft_cleanup_failed");
    }
  }

  if (auditFailed) {
    throw new CertificateReissueError("cleanup_audit_failed", { originalCertificateId: original.id });
  }
}

async function assertNoConflictingCertificate(original: ReissuableCertificate) {
  let conflicts: unknown[];
  try {
    const { data, error } = await supabaseAdmin
      .from("certificates")
      .select("id, status")
      .eq("company_id", original.company_id)
      .eq("employee_id", original.employee_id)
      .eq("campaign_id", original.campaign_id)
      .in("status", ["issued", "eligible", "generating"])
      .neq("id", original.id);
    if (error) throw error;
    conflicts = Array.isArray(data) ? data : [];
  } catch (error) {
    throw new CertificateReissueError("lookup_failed", { originalCertificateId: original.id }, error);
  }

  if (conflicts.length > 0) {
    throw new CertificateReissueError("conflicting_certificate", { originalCertificateId: original.id });
  }
}

// Revokes the original only while it is still "issued". An error or zero-row response is
// not trusted: the stored status is read back before deciding the outcome.
async function revokeOriginalCertificate(
  original: ReissuableCertificate,
  replacementCertificateId: string,
  reasonCode: ReissueReasonCode,
  actorId: string
): Promise<"conditional_update" | "reread"> {
  try {
    const { data, error } = await supabaseAdmin
      .from("certificates")
      .update({ status: "revoked", updated_at: new Date().toISOString() })
      .eq("id", original.id)
      .eq("company_id", original.company_id)
      .eq("status", "issued")
      .select("id");
    if (!error && Array.isArray(data) && data.length === 1) {
      return "conditional_update";
    }
  } catch {
    // Fall through to reading the persisted status.
  }

  let persistedStatus: string | null = null;
  try {
    const { data, error } = await supabaseAdmin
      .from("certificates")
      .select("id, status")
      .eq("id", original.id)
      .eq("company_id", original.company_id)
      .maybeSingle();
    if (!error && data) {
      persistedStatus = (data as { status: string }).status;
    }
  } catch {
    persistedStatus = null;
  }

  const details = { replacementCertificateId, originalCertificateId: original.id };

  if (persistedStatus === "revoked") {
    reportReissueIssue(new Error("Original certificate revocation was confirmed by re-read."), "revoke", "revoke_ambiguous_recovered");
    return "reread";
  }

  if (persistedStatus === "issued") {
    const audited = await logAuditSafely(original.company_id, actorId, "Certificate Reissue Incomplete", original.id, {
      replacementCertificateId,
      reasonCode,
    });
    if (!audited) {
      reportReissueIssue(new Error("Reissue incomplete audit write failed."), "revoke", "incomplete_audit_failed");
    }
    reportReissueIssue(new Error("Original certificate could not be revoked."), "revoke", "replacement_issued_original_not_revoked");
    throw new CertificateReissueError("replacement_issued_original_not_revoked", details);
  }

  reportReissueIssue(new Error("Original certificate status could not be established."), "revoke", "replacement_issued_original_state_unknown");
  throw new CertificateReissueError("replacement_issued_original_state_unknown", details);
}

// Replaces an issued certificate without ever leaving the employee without a valid one:
// the replacement is generated and confirmed first, and the original is revoked only after
// that. The actor must be the signed-in company administrator.
export async function reissueCertificate(
  certificateId: string,
  adminActorId: string,
  reasonCode: ReissueReasonCode
): Promise<CertificateReissueResult> {
  if (!isReissueReasonCode(reasonCode)) {
    throw new CertificateReissueError("invalid_reason");
  }

  const profile = await getCurrentProfile();
  if (
    !profile ||
    !profile.company_id ||
    (profile.role !== "admin" && profile.role !== "super_admin") ||
    profile.id !== adminActorId
  ) {
    throw new CertificateReissueError("forbidden");
  }

  const verificationBaseUrl = resolveVerificationBaseUrl();
  if (!verificationBaseUrl) {
    throw new CertificateReissueError("config_error");
  }

  const preLockRecord = await loadCompanyCertificate(certificateId, profile.company_id);
  if (!preLockRecord) {
    throw new CertificateReissueError("not_found", { originalCertificateId: certificateId });
  }
  const preLock = assertReissuableCertificate(preLockRecord);

  return withCertificateIssuanceLock(preLock.company_id, preLock.employee_id, preLock.campaign_id, async () => {
    const currentRecord = await loadCompanyCertificate(certificateId, profile.company_id);
    if (!currentRecord) {
      throw new CertificateReissueError("not_found", { originalCertificateId: certificateId });
    }
    const original = assertReissuableCertificate(currentRecord);
    if (original.employee_id !== preLock.employee_id || original.campaign_id !== preLock.campaign_id) {
      throw new CertificateReissueError("not_reissuable", { originalCertificateId: original.id });
    }

    const evidence = await verifyReissueEvidence(original);
    await failAbandonedCertificateDrafts(original, profile.id);
    await assertNoConflictingCertificate(original);

    let generated: CertificateGenerationResult;
    try {
      generated = await generateAndPersistCertificate({
        companyId: original.company_id,
        employeeId: original.employee_id,
        campaignId: original.campaign_id,
        campaignName: evidence.campaignName,
        issuedAt: original.issued_at,
        expiresAt: original.expires_at,
        auditActorId: profile.id,
        verificationBaseUrl,
        displayNames: { employeeName: evidence.employeeName, companyName: evidence.companyName },
        removeUploadedPdfOnFailure: true,
      });
    } catch (error) {
      if (error instanceof CertificateGenerationOutcomeUnknownError) {
        throw new CertificateReissueError(
          "replacement_outcome_unknown",
          { replacementCertificateId: error.certificateId, originalCertificateId: original.id },
          error
        );
      }
      const failedId = error instanceof CertificateGenerationFailedError ? error.certificateId : null;
      throw new CertificateReissueError(
        "replacement_not_issued",
        failedId ? { replacementCertificateId: failedId, originalCertificateId: original.id } : { originalCertificateId: original.id },
        error
      );
    }

    const replacement = generated.certificate;
    const details = { replacementCertificateId: replacement.id, originalCertificateId: original.id };

    if (replacement.status !== "issued") {
      reportReissueIssue(new Error("Replacement certificate was not confirmed issued."), "generate", "replacement_outcome_unknown");
      throw new CertificateReissueError("replacement_outcome_unknown", details);
    }

    if (!generated.audit.completed) {
      reportReissueIssue(new Error("Replacement generation audit is missing."), "audit", "replacement_issued_audit_incomplete");
      throw new CertificateReissueError("replacement_issued_audit_incomplete", details);
    }

    const prepared = await logAuditSafely(original.company_id, profile.id, "Certificate Replacement Prepared", replacement.id, {
      sourceCertificateId: original.id,
      reasonCode,
    });
    if (!prepared) {
      reportReissueIssue(new Error("Replacement preparation audit write failed."), "audit", "replacement_issued_audit_incomplete");
      throw new CertificateReissueError("replacement_issued_audit_incomplete", details);
    }

    const revocationConfirmedBy = await revokeOriginalCertificate(original, replacement.id, reasonCode, profile.id);

    const superseded = await logAuditSafely(original.company_id, profile.id, "Certificate Superseded", original.id, {
      replacementCertificateId: replacement.id,
      reasonCode,
      revocationConfirmedBy,
    });
    if (!superseded) {
      reportReissueIssue(new Error("Supersession audit write failed."), "audit", "completed_with_audit_gap");
      throw new CertificateReissueError("completed_with_audit_gap", details);
    }

    const auditWarnings: ReissueAuditWarning[] = generated.audit.started ? [] : ["generation_started_audit_missing"];
    if (auditWarnings.length > 0) {
      reportReissueIssue(new Error("Replacement generation start audit is missing."), "audit", "generation_started_audit_missing");
    }

    return { certificate: replacement, supersededCertificateId: original.id, auditWarnings };
  });
}

export async function getCertificateDownloadUrl(certificateId: string) {
  const supabase = await createServerSupabaseClient();
  const profile = await getCurrentProfile();

  if (!profile) {
    throw new Error("Unauthorized");
  }

  const { data: cert, error } = await supabase
    .from("certificates")
    .select("id, company_id, employee_id, storage_path")
    .eq("id", certificateId)
    .maybeSingle();

  if (error || !cert || !cert.storage_path) {
    throw new Error("Certificate not found.");
  }

  const isOwner = cert.employee_id === profile.id;
  const isAdmin = profile.role === "admin" || profile.role === "super_admin";
  const isSameCompany = cert.company_id === profile.company_id;

  if (!isOwner && !(isAdmin && isSameCompany)) {
    throw new Error("Unauthorized");
  }

  await logAudit(cert.company_id, profile.id, "Certificate Downloaded", cert.id, {
    actorRole: profile.role,
  });

  return getSignedCertificateDownloadUrl(cert.storage_path, 120);
}
