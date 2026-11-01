import { randomUUID } from "node:crypto";
import { createServerSupabaseClient, getCurrentProfile } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { acquireCronLock, CRON_JOB_LOCK_TTL_MS, releaseCronLock } from "@/services/automation/scheduler.service";
import { dispatchNotificationEvent } from "@/services/notifications/event.service";
import { buildCertificateRecord, generateCertificatePdf } from "./certificate-generation.service";
import {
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

export async function revokeCertificate(certificateId: string, reason: string) {
  const supabase = await createServerSupabaseClient();
  const profile = await getCurrentProfile();

  if (!profile || (profile.role !== "admin" && profile.role !== "super_admin")) {
    throw new Error("Unauthorized");
  }

  const { data: certificate } = await supabase
    .from("certificates")
    .select("id, company_id")
    .eq("id", certificateId)
    .eq("company_id", profile.company_id)
    .single();

  if (!certificate) {
    throw new Error("Certificate not found.");
  }

  const { data, error } = await supabase
    .from("certificates")
    .update({ status: "revoked", updated_at: new Date().toISOString() })
    .eq("id", certificate.id)
    .select("id, company_id, employee_id, campaign_id, certificate_number, issued_at, expires_at, status, verification_code, storage_path, created_at, updated_at")
    .single();

  if (error) {
    throw new Error(error.message);
  }

  await logAudit(profile.company_id, profile.id, "Certificate Revoked", certificateId, { reason });
  return data as CertificateRecord;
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

export async function reissueCertificate(certificateId: string, reason: string) {
  const existing = await getCertificate(certificateId);
  if (!existing || !existing.campaign_id) {
    throw new Error("Certificate not found.");
  }

  await revokeCertificate(certificateId, `Reissued: ${reason}`);
  const result = await issueCertificate(existing.campaign_id, existing.employee_id);

  if (result.certificate) {
    await logAudit(existing.company_id, existing.employee_id, "Certificate Reissued", result.certificate.id, {
      sourceCertificateId: certificateId,
      reason,
    });
  }

  return result.certificate;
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
