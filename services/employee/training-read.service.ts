import "server-only";

import { createServerSupabaseClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { hasIssuedEmployeeCertificate } from "@/services/certificates/certificate.service";
import type {
  CompletionXpValues,
  EmployeeActivityType,
  EmployeeContext,
  LessonResult,
  QuizQuestionView,
  QuizResult,
  ScenarioItemView,
  ScenarioResult,
  TodayTaskResult,
} from "@/types/employee-training";

/**
 * Employee Integration Phase 1: read-only access to an employee's own training.
 *
 * Callers pass the context from requireEmployeePage() (lib/auth/employee-session.ts); identity is never
 * taken from the request.
 *
 * Reads go through the employee's RLS-limited client wherever the policies allow it: own daily_missions
 * (002), campaigns and own campaign_participants row (040 "Participants can read their campaigns",
 * "Employees can read their own campaign participation"), published learning_modules (040).
 *
 * quiz_questions and scenarios have no employee read path (040 section 4), so they are read with
 * supabaseAdmin, and only after loadOwnedMission() has verified the mission the same way migration 046's
 * training_lock_mission_context does. Those reads select only employee-safe columns and rebuild every
 * item from them, so answers, explanations and metadata never leave this file. The item set (active
 * items of the mission's campaign) is the set migration 048 requires a submission to cover.
 *
 * Phase 6: for a completed mission only, the mission's stored award (daily_missions.xp_reward) and the
 * employee's own employee_xp.total_xp are read through the same RLS-limited client, for display.
 *
 * Nothing here writes, and nothing awards or calculates XP or completion_percentage.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACTIVITY_HREF: Readonly<Record<EmployeeActivityType, string>> = Object.freeze({
  lesson: "/lesson",
  quiz: "/quick-check",
  scenario: "/scenario",
});

const NOT_FOUND = Object.freeze({ state: "not_found" as const });
const CONTENT_UNAVAILABLE = Object.freeze({ state: "content_unavailable" as const });

/** Migration 046's fixed awards (training_activity_xp). A stored award is shown only when it is exactly this. */
const FIXED_AWARD: Readonly<Record<EmployeeActivityType, number>> = Object.freeze({ lesson: 10, quiz: 30, scenario: 20 });

/** Thrown for unexpected failures. The message is fixed; database text never reaches it. */
export class EmployeeTrainingReadError extends Error {
  constructor() {
    super("Training could not be loaded.");
    this.name = "EmployeeTrainingReadError";
  }
}

type Operation = "today_task" | "lesson_read" | "quiz_read" | "scenario_read";

function report(operation: Operation, outcome: string) {
  try {
    reportServerError(new Error("Employee training read issue."), { component: "employee_training", operation, outcome });
  } catch {
    // Reporting must never replace the outcome.
  }
}

function fail(operation: Operation, outcome: string): never {
  report(operation, outcome);
  throw new EmployeeTrainingReadError();
}

type RlsClient = Awaited<ReturnType<typeof createServerSupabaseClient>>;

type OwnedMission = Readonly<{
  id: string;
  campaignId: string;
  moduleId: string | null;
  type: EmployeeActivityType;
  status: string;
  estimatedMinutes: number | null;
  minimumQuizScore: unknown;
  xpReward: unknown;
}>;

function verifiedContext(ctx: EmployeeContext): EmployeeContext | null {
  if (!ctx || typeof ctx.profileId !== "string" || typeof ctx.companyId !== "string") return null;
  if (!UUID.test(ctx.profileId) || !UUID.test(ctx.companyId)) return null;
  return { profileId: ctx.profileId.toLowerCase(), companyId: ctx.companyId.toLowerCase() };
}

function normaliseMissionId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase();
  return UUID.test(id) ? id : null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function optionalMinutes(value: unknown): number | null {
  return isFiniteNumber(value) ? value : null;
}

/**
 * The shared ownership check. Every failure returns the same not_found, so a caller cannot tell a
 * mission that does not exist from one that belongs to someone else (046's mission_not_found).
 */
async function loadOwnedMission(
  supabase: RlsClient,
  ctx: EmployeeContext,
  missionId: unknown,
  expectedType: EmployeeActivityType,
  operation: Operation,
): Promise<OwnedMission | null> {
  const id = normaliseMissionId(missionId);
  if (!id) return null;

  const mission = await supabase
    .from("daily_missions")
    .select("id, campaign_id, employee_id, module_id, type, status, estimated_minutes, xp_reward")
    .eq("id", id)
    .eq("employee_id", ctx.profileId)
    .maybeSingle();
  if (mission.error) fail(operation, "mission_query_failed");
  const m = mission.data as Record<string, unknown> | null;
  if (!m || m.employee_id !== ctx.profileId || typeof m.campaign_id !== "string") return null;

  const campaign = await supabase
    .from("campaigns")
    .select("id, company_id, status, minimum_quiz_score")
    .eq("id", m.campaign_id)
    .maybeSingle();
  if (campaign.error) fail(operation, "campaign_query_failed");
  const c = campaign.data as Record<string, unknown> | null;
  if (!c || c.company_id !== ctx.companyId || c.status !== "published") return null;

  const participant = await supabase
    .from("campaign_participants")
    .select("campaign_id")
    .eq("campaign_id", m.campaign_id)
    .eq("employee_id", ctx.profileId)
    .maybeSingle();
  if (participant.error) fail(operation, "participant_query_failed");
  if (!participant.data) return null;

  if (m.type !== expectedType) return null;

  return {
    id,
    campaignId: m.campaign_id,
    moduleId: typeof m.module_id === "string" ? m.module_id : null,
    type: expectedType,
    status: typeof m.status === "string" ? m.status : "",
    estimatedMinutes: optionalMinutes(m.estimated_minutes),
    minimumQuizScore: c.minimum_quiz_score,
    xpReward: m.xp_reward,
  };
}

/** The employee's own employee_xp.total_xp, or null. A failure is reported and never hides the completion. */
async function readTotalXp(supabase: RlsClient, ctx: EmployeeContext, operation: Operation): Promise<number | null> {
  try {
    const result = await supabase.from("employee_xp").select("total_xp").eq("employee_id", ctx.profileId).maybeSingle();
    if (result.error) {
      report(operation, "total_xp_query_failed");
      return null;
    }
    const row = result.data as Record<string, unknown> | null;
    if (!row) return null;
    const total = row.total_xp;
    if (typeof total === "number" && Number.isSafeInteger(total) && total >= 0) return total;
    report(operation, "total_xp_invalid");
    return null;
  } catch {
    report(operation, "total_xp_query_failed");
    return null;
  }
}

/**
 * The XP values of a mission loadOwnedMission() has verified and that is completed. The two values are
 * checked independently and come from separate reads, so they are not one snapshot.
 */
async function loadCompletionXp(
  supabase: RlsClient,
  ctx: EmployeeContext,
  mission: OwnedMission,
  operation: Operation,
): Promise<CompletionXpValues> {
  const xpEarned = mission.xpReward === FIXED_AWARD[mission.type] ? FIXED_AWARD[mission.type] : null;
  return { xpEarned, totalXp: await readTotalXp(supabase, ctx, operation) };
}

/** options must be a non-empty JSON array of strings (048 validates selectedOptionIndex against it). */
function stringOptions(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (!value.every((option) => typeof option === "string")) return null;
  return [...value];
}

async function certificateIssued(): Promise<boolean> {
  try {
    return (await hasIssuedEmployeeCertificate()) === true;
  } catch {
    return fail("today_task", "certificate_status_failed");
  }
}

/**
 * The employee's next task: the first mission not yet completed in their published campaigns, ordered
 * by scheduled_date, order_index, id. completionPercentage is that campaign's
 * campaign_participants.completion_percentage, passed through unchanged.
 *
 * With nothing left to do, the result is empty. If the employee has a published campaign, the empty
 * result still carries the most recently published campaign's completion_percentage, unchanged; with
 * no published campaign it is null.
 */
export async function getTodayTask(context: EmployeeContext): Promise<TodayTaskResult> {
  const ctx = verifiedContext(context);
  if (!ctx) fail("today_task", "invalid_context");

  const supabase = await createServerSupabaseClient();

  const participants = await supabase
    .from("campaign_participants")
    .select("campaign_id, completion_percentage")
    .eq("employee_id", ctx.profileId);
  if (participants.error) fail("today_task", "participant_query_failed");
  const participantRows = ((participants.data ?? []) as Record<string, unknown>[]).filter(
    (row) => typeof row.campaign_id === "string",
  );

  const issued = await certificateIssued();
  if (participantRows.length === 0) return { state: "empty", completionPercentage: null, certificateIssued: issued };

  // Most recently published first, so an empty result reports the latest campaign's percentage.
  const campaigns = await supabase
    .from("campaigns")
    .select("id, published_at")
    .in("id", participantRows.map((row) => row.campaign_id as string))
    .eq("company_id", ctx.companyId)
    .eq("status", "published")
    .order("published_at", { ascending: false, nullsFirst: false })
    .order("id", { ascending: true });
  if (campaigns.error) fail("today_task", "campaign_query_failed");
  const publishedIds = ((campaigns.data ?? []) as Record<string, unknown>[])
    .map((row) => row.id)
    .filter((id): id is string => typeof id === "string");
  if (publishedIds.length === 0) return { state: "empty", completionPercentage: null, certificateIssued: issued };

  const percentageFor = (campaignId: unknown): number => {
    const value = participantRows.find((row) => row.campaign_id === campaignId)?.completion_percentage;
    if (!isFiniteNumber(value)) fail("today_task", "completion_percentage_invalid");
    return value;
  };

  const missions = await supabase
    .from("daily_missions")
    .select("id, campaign_id, type, title, estimated_minutes")
    .eq("employee_id", ctx.profileId)
    .in("campaign_id", publishedIds)
    .in("type", ["lesson", "quiz", "scenario"])
    .neq("status", "completed")
    .order("scheduled_date", { ascending: true })
    .order("order_index", { ascending: true })
    .order("id", { ascending: true })
    .limit(1);
  if (missions.error) fail("today_task", "mission_query_failed");
  const next = ((missions.data ?? []) as Record<string, unknown>[])[0];
  if (!next) return { state: "empty", completionPercentage: percentageFor(publishedIds[0]), certificateIssued: issued };

  const type = next.type as EmployeeActivityType;
  if (typeof next.id !== "string" || !(type in ACTIVITY_HREF) || !isNonBlankString(next.title)) {
    fail("today_task", "mission_invalid");
  }

  const completionPercentage = percentageFor(next.campaign_id);

  return {
    state: "ok",
    task: {
      missionId: next.id,
      type,
      title: next.title,
      estimatedMinutes: optionalMinutes(next.estimated_minutes),
      href: `${ACTIVITY_HREF[type]}/${next.id}`,
    },
    completionPercentage,
    certificateIssued: issued,
  };
}

/** A lesson mission's published module, read through RLS. content is plain text. */
export async function getLessonForMission(context: EmployeeContext, missionId: unknown): Promise<LessonResult> {
  const ctx = verifiedContext(context);
  if (!ctx) return NOT_FOUND;

  const supabase = await createServerSupabaseClient();
  const mission = await loadOwnedMission(supabase, ctx, missionId, "lesson", "lesson_read");
  if (!mission) return NOT_FOUND;
  if (!mission.moduleId) return CONTENT_UNAVAILABLE;

  const lesson = await supabase
    .from("learning_modules")
    .select("id, title, description, content, estimated_minutes")
    .eq("id", mission.moduleId)
    .eq("campaign_id", mission.campaignId)
    .eq("status", "published")
    .maybeSingle();
  if (lesson.error) fail("lesson_read", "lesson_query_failed");
  const row = lesson.data as Record<string, unknown> | null;
  // The same deliverability rule as 046's complete_lesson_mission (lesson_content_unavailable).
  if (!row || !isNonBlankString(row.title) || !isNonBlankString(row.content)) return CONTENT_UNAVAILABLE;

  const completed = mission.status === "completed";
  return {
    state: "ok",
    lesson: {
      missionId: mission.id,
      title: row.title,
      description: typeof row.description === "string" ? row.description : null,
      content: row.content,
      estimatedMinutes: optionalMinutes(row.estimated_minutes),
      completed,
      completion: completed ? await loadCompletionXp(supabase, ctx, mission, "lesson_read") : null,
    },
  };
}

/** The quiz mission's active questions: id, question and options only. None once the quiz is passed. */
export async function getQuizForMission(context: EmployeeContext, missionId: unknown): Promise<QuizResult> {
  const ctx = verifiedContext(context);
  if (!ctx) return NOT_FOUND;

  const supabase = await createServerSupabaseClient();
  const mission = await loadOwnedMission(supabase, ctx, missionId, "quiz", "quiz_read");
  if (!mission) return NOT_FOUND;
  if (mission.status === "completed") {
    return { state: "completed", completion: await loadCompletionXp(supabase, ctx, mission, "quiz_read") };
  }

  if (!isFiniteNumber(mission.minimumQuizScore)) {
    report("quiz_read", "minimum_score_invalid");
    return CONTENT_UNAVAILABLE;
  }

  const result = await supabaseAdmin
    .from("quiz_questions")
    .select("id, question, options")
    .eq("campaign_id", mission.campaignId)
    .eq("status", "active")
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (result.error) fail("quiz_read", "question_query_failed");

  const rows = (result.data ?? []) as Record<string, unknown>[];
  const questions: QuizQuestionView[] = [];
  for (const row of rows) {
    const options = stringOptions(row.options);
    if (typeof row.id !== "string" || !isNonBlankString(row.question) || !options) {
      report("quiz_read", "question_invalid");
      return CONTENT_UNAVAILABLE;
    }
    questions.push(Object.freeze({ id: row.id, question: row.question, options: Object.freeze(options) }));
  }
  if (questions.length === 0) {
    report("quiz_read", "no_questions");
    return CONTENT_UNAVAILABLE;
  }

  return {
    state: "ok",
    quiz: { missionId: mission.id, minimumQuizScore: mission.minimumQuizScore, questions: Object.freeze(questions) },
  };
}

/** The scenario mission's active scenarios: id, title, situation and options only. None once submitted. */
export async function getScenarioForMission(context: EmployeeContext, missionId: unknown): Promise<ScenarioResult> {
  const ctx = verifiedContext(context);
  if (!ctx) return NOT_FOUND;

  const supabase = await createServerSupabaseClient();
  const mission = await loadOwnedMission(supabase, ctx, missionId, "scenario", "scenario_read");
  if (!mission) return NOT_FOUND;
  if (mission.status === "completed") {
    return { state: "completed", completion: await loadCompletionXp(supabase, ctx, mission, "scenario_read") };
  }

  const result = await supabaseAdmin
    .from("scenarios")
    .select("id, title, situation, options")
    .eq("campaign_id", mission.campaignId)
    .eq("status", "active")
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (result.error) fail("scenario_read", "scenario_query_failed");

  const rows = (result.data ?? []) as Record<string, unknown>[];
  const scenarios: ScenarioItemView[] = [];
  for (const row of rows) {
    const options = stringOptions(row.options);
    if (typeof row.id !== "string" || !isNonBlankString(row.title) || !isNonBlankString(row.situation) || !options) {
      report("scenario_read", "scenario_invalid");
      return CONTENT_UNAVAILABLE;
    }
    scenarios.push(
      Object.freeze({ id: row.id, title: row.title, situation: row.situation, options: Object.freeze(options) }),
    );
  }
  if (scenarios.length === 0) {
    report("scenario_read", "no_scenarios");
    return CONTENT_UNAVAILABLE;
  }

  return { state: "ok", scenario: { missionId: mission.id, scenarios: Object.freeze(scenarios) } };
}
