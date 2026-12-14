import "server-only";

import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";

/**
 * Employee Integration Phase 3: the trusted training submission service.
 *
 * Every submission is exactly one call of a migration 046/048 database function (service_role only,
 * SECURITY DEFINER). Those functions re-verify everything under row locks (mission owner, active
 * employee of the campaign's company, participant of a published campaign, activity type, content),
 * award fixed XP once, and are idempotent per request ID. This service adds nothing to those rules; it
 * only passes the session's employee id, maps the database's fixed error codes, and validates the
 * answer. It never reads or writes a table, and never retries on its own.
 *
 * The employee id must come from the caller's verified session (requireAuthenticatedRole); the database
 * function authorises it but cannot authenticate it. Error messages are fixed; no database text reaches
 * a response or an error report.
 *
 * Phase 4 adds submit_quiz_attempt (submitQuizAttempt); Phase 5 adds submit_scenario_responses
 * (submitScenarioResponses). All three go through callTrainingFunction.
 */

/** Codes the training functions raise (P0001 with the code as the message) that this service maps. */
export const TRAINING_DATABASE_CODES = Object.freeze([
  "invalid_request",
  "mission_not_found",
  "wrong_activity_type",
  "employee_deactivated",
  "campaign_archived",
  "campaign_not_open",
  "request_id_conflict",
  "transition_failed",
  "lesson_content_unavailable",
  // Phase 4 (submit_quiz_attempt).
  "mission_already_completed",
  "invalid_submission",
  "quiz_content_unavailable",
  // Phase 5 (submit_scenario_responses).
  "scenario_content_unavailable",
] as const);

type TrainingDatabaseCode = (typeof TRAINING_DATABASE_CODES)[number];

/** The DETAIL values submit_quiz_attempt and submit_scenario_responses give invalid_submission. Kept only in error reports. */
export const INVALID_SUBMISSION_DETAILS = Object.freeze([
  "not_an_array",
  "invalid_item",
  "duplicate_item",
  "item_set_mismatch",
  "option_out_of_range",
] as const);

export type TrainingSubmissionErrorCode =
  | "invalid_request"
  | "not_found"
  | "forbidden"
  | "campaign_archived"
  | "campaign_not_open"
  | "request_id_conflict"
  | "content_unavailable"
  | "already_completed"
  | "invalid_submission"
  | "submission_retry"
  | "submission_failed"
  | "state_unknown";

export type TrainingActivity = "lesson" | "quiz" | "scenario";

const MESSAGES: Readonly<Record<TrainingSubmissionErrorCode, string>> = Object.freeze({
  invalid_request: "The request is invalid.",
  not_found: "Not found.",
  forbidden: "Forbidden.",
  campaign_archived: "This training is no longer available.",
  campaign_not_open: "This training is not open right now.",
  request_id_conflict: "This request could not be applied. Please try again.",
  content_unavailable: "This lesson is not available right now.",
  already_completed: "This activity is already complete.",
  invalid_submission: "Please answer every question and try again.",
  submission_retry: "Your progress could not be saved because of other activity. Nothing was changed. Please try again.",
  submission_failed: "Your progress could not be saved. Nothing was changed.",
  state_unknown: "We could not confirm whether your progress was saved. Please try again; it will not be counted twice.",
});

/** Activity-specific wording; every other message is shared. The lesson keeps its Phase 3 messages. */
const ACTIVITY_MESSAGES: Readonly<Record<TrainingActivity, Partial<Record<TrainingSubmissionErrorCode, string>>>> = Object.freeze({
  lesson: {},
  quiz: {
    content_unavailable: "This knowledge check is not available right now.",
    already_completed: "You've already passed this knowledge check.",
  },
  scenario: {
    content_unavailable: "This scenario is not available right now.",
    already_completed: "You've already completed this scenario.",
    invalid_submission: "Please choose a response for every situation and try again.",
  },
});

export const TRAINING_SUBMISSION_HTTP_STATUS: Readonly<Record<TrainingSubmissionErrorCode, number>> = Object.freeze({
  invalid_request: 400,
  not_found: 404,
  forbidden: 403,
  campaign_archived: 409,
  campaign_not_open: 409,
  request_id_conflict: 409,
  content_unavailable: 409,
  already_completed: 409,
  invalid_submission: 400,
  submission_retry: 503,
  submission_failed: 500,
  state_unknown: 503,
});

/** Database code -> public code. Someone else's mission and a mission of another type look the same. */
const DATABASE_TO_PUBLIC: Readonly<Record<TrainingDatabaseCode, TrainingSubmissionErrorCode>> = Object.freeze({
  invalid_request: "invalid_request",
  mission_not_found: "not_found",
  wrong_activity_type: "not_found",
  employee_deactivated: "forbidden",
  campaign_archived: "campaign_archived",
  campaign_not_open: "campaign_not_open",
  request_id_conflict: "request_id_conflict",
  transition_failed: "submission_retry",
  lesson_content_unavailable: "content_unavailable",
  mission_already_completed: "already_completed",
  invalid_submission: "invalid_submission",
  quiz_content_unavailable: "content_unavailable",
  scenario_content_unavailable: "content_unavailable",
});

export class TrainingSubmissionError extends Error {
  readonly code: TrainingSubmissionErrorCode;

  constructor(code: TrainingSubmissionErrorCode, activity: TrainingActivity = "lesson") {
    super(ACTIVITY_MESSAGES[activity][code] ?? MESSAGES[code]);
    this.name = "TrainingSubmissionError";
    this.code = code;
  }
}

export function isRetryableTrainingSubmissionError(code: TrainingSubmissionErrorCode) {
  return code === "submission_retry" || code === "state_unknown";
}

export function trainingSubmissionErrorResponseBody(error: TrainingSubmissionError) {
  const retryable = isRetryableTrainingSubmissionError(error.code);
  return {
    status: TRAINING_SUBMISSION_HTTP_STATUS[error.code],
    body: { success: false as const, outcome: error.code, error: error.message, ...(retryable ? { retryable: true } : {}) },
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A lower-case UUID, or null. */
export function normaliseTrainingId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase();
  return UUID.test(id) ? id : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Operation = "complete_lesson_mission" | "submit_quiz_attempt" | "submit_scenario_responses";

const OPERATION_ACTIVITY: Readonly<Record<Operation, TrainingActivity>> = Object.freeze({
  complete_lesson_mission: "lesson",
  submit_quiz_attempt: "quiz",
  submit_scenario_responses: "scenario",
});

type BaseArguments = Readonly<{ p_employee_id: string; p_mission_id: string; p_request_id: string }>;

export type QuizAnswer = Readonly<{ questionId: string; selectedOptionIndex: number }>;

type QuizArguments = BaseArguments & Readonly<{ p_answers: readonly QuizAnswer[] }>;

export type ScenarioResponse = Readonly<{ scenarioId: string; selectedOptionIndex: number }>;

type ScenarioArguments = BaseArguments & Readonly<{ p_responses: readonly ScenarioResponse[] }>;

function report(operation: Operation, outcome: string, errorCode?: string) {
  try {
    reportServerError(new Error("Training submission issue."), {
      component: "employee_training",
      operation,
      outcome,
      ...(errorCode ? { error_code: errorCode } : {}),
    });
  } catch {
    // Reporting must never replace the outcome.
  }
}

function verifiedArguments(input: Readonly<{ employeeId: unknown; missionId: unknown; requestId: unknown }>): BaseArguments {
  const employeeId = normaliseTrainingId(input?.employeeId);
  const missionId = normaliseTrainingId(input?.missionId);
  const requestId = normaliseTrainingId(input?.requestId);
  if (!employeeId) throw new TrainingSubmissionError("forbidden");
  if (!missionId) throw new TrainingSubmissionError("not_found");
  if (!requestId) throw new TrainingSubmissionError("invalid_request");
  return { p_employee_id: employeeId, p_mission_id: missionId, p_request_id: requestId };
}

/** Exactly one call of a training function; never retried here. */
async function callTrainingFunction(operation: Operation, args: BaseArguments | QuizArguments | ScenarioArguments): Promise<Record<string, unknown>> {
  const activity = OPERATION_ACTIVITY[operation];
  let response: { data: unknown; error: { code?: string | null; message?: string | null; details?: string | null } | null };
  try {
    response = await supabaseAdmin.rpc(operation, args);
  } catch {
    report(operation, "transport_failure");
    throw new TrainingSubmissionError("state_unknown", activity);
  }
  if (!response || typeof response !== "object") {
    report(operation, "no_response");
    throw new TrainingSubmissionError("state_unknown", activity);
  }
  const { data, error } = response;
  if (error) {
    const sqlState = typeof error.code === "string" ? error.code : "";
    if (!sqlState) {
      report(operation, "no_database_answer");
      throw new TrainingSubmissionError("state_unknown", activity);
    }
    const message = typeof error.message === "string" ? error.message : "";
    if (sqlState === "P0001" && (TRAINING_DATABASE_CODES as readonly string[]).includes(message)) {
      const code = DATABASE_TO_PUBLIC[message as TrainingDatabaseCode];
      if (message === "invalid_request" || message === "transition_failed" || message === "request_id_conflict") {
        report(operation, message, sqlState);
      }
      if (message === "invalid_submission") {
        // Only one of the five known DETAIL codes is kept, and only in the report.
        const detail = typeof error.details === "string" ? error.details : "";
        report(operation, "invalid_submission", (INVALID_SUBMISSION_DETAILS as readonly string[]).includes(detail) ? detail : undefined);
      }
      throw new TrainingSubmissionError(code, activity);
    }
    if (sqlState.startsWith("40") || sqlState === "57014") {
      report(operation, "submission_retry", sqlState);
      throw new TrainingSubmissionError("submission_retry", activity);
    }
    report(operation, "submission_failed", sqlState);
    throw new TrainingSubmissionError("submission_failed", activity);
  }
  if (!isPlainObject(data) || data.missionId !== args.p_mission_id) {
    report(operation, "unexpected_response");
    throw new TrainingSubmissionError("state_unknown", activity);
  }
  if (data.requestId !== undefined && data.requestId !== args.p_request_id) {
    report(operation, "unexpected_response");
    throw new TrainingSubmissionError("state_unknown", activity);
  }
  return data;
}

const LESSON_XP = 10;

export type LessonCompletionOutcome = Readonly<{
  missionId: string;
  /** The lesson was already completed by an earlier request; nothing was written. */
  alreadyCompleted: boolean;
  /** This request ID was already applied; the stored result was returned. */
  replayed: boolean;
  /** The database's fixed award: 10 on the first completion, 0 when already completed. Not shown in the UI. */
  xpAwarded: number;
  /** campaign_participants.completion_percentage after the completion, when the database returned it. */
  completionPercentage: number | null;
}>;

/** Marks the employee's own lesson mission complete through complete_lesson_mission. */
export async function completeLessonMission(
  input: Readonly<{ employeeId: string; missionId: string; requestId: string }>,
): Promise<LessonCompletionOutcome> {
  const operation: Operation = "complete_lesson_mission";
  const args = verifiedArguments(input);
  const data = await callTrainingFunction(operation, args);

  const percentage = data.completionPercentage;
  const validPercentage =
    percentage === undefined || (typeof percentage === "number" && Number.isFinite(percentage) && percentage >= 0 && percentage <= 100);
  if (
    data.missionType !== "lesson"
    || data.missionStatus !== "completed"
    || typeof data.alreadyCompleted !== "boolean"
    || typeof data.replayed !== "boolean"
    || data.xpAwarded !== (data.alreadyCompleted ? 0 : LESSON_XP)
    || !validPercentage
  ) {
    report(operation, "unexpected_response");
    throw new TrainingSubmissionError("state_unknown");
  }

  return {
    missionId: args.p_mission_id,
    alreadyCompleted: data.alreadyCompleted,
    replayed: data.replayed,
    xpAwarded: data.xpAwarded as number,
    completionPercentage: typeof percentage === "number" ? percentage : null,
  };
}

// ---------------------------------------------------------------------------
// Phase 4: quiz attempts (submit_quiz_attempt, migration 046 replaced by 048)
// ---------------------------------------------------------------------------

const QUIZ_XP = 30;
export const MAX_QUIZ_ANSWERS = 200;
export const MAX_OPTION_INDEX = 9999;

/**
 * The answers rebuilt from exactly { questionId, selectedOptionIndex } items (1-200 of them, a UUID
 * and an integer 0-9999), in the order given, or null. Shape only: the database decides whether the
 * set is the campaign's exact active question set and whether each option exists.
 */
export function normaliseQuizAnswers(value: unknown): QuizAnswer[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_QUIZ_ANSWERS) return null;
  const answers: QuizAnswer[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) return null;
    const keys = Object.keys(item).sort();
    if (keys.length !== 2 || keys[0] !== "questionId" || keys[1] !== "selectedOptionIndex") return null;
    const questionId = normaliseTrainingId(item.questionId);
    const index = item.selectedOptionIndex;
    if (!questionId || typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > MAX_OPTION_INDEX) return null;
    answers.push(Object.freeze({ questionId, selectedOptionIndex: index }));
  }
  return answers;
}

export type QuizPassFeedback = Readonly<{
  questionId: string;
  selectedOptionIndex: number;
  isCorrect: boolean;
  correctAnswer: string;
  correctOptionIndex: number;
  explanation: string | null;
}>;

export type QuizAttemptOutcome = Readonly<{
  missionId: string;
  passed: boolean;
  score: number;
  minimumScore: number;
  correctCount: number;
  questionCount: number;
  attempt: number;
  replayed: boolean;
  /** The database's fixed award: 30 on a pass, 0 on a failure. Not shown in the UI. */
  xpAwarded: number;
  completionPercentage: number | null;
  /** Only on a pass: rebuilt from the allowlisted fields. Always null on a failure. */
  feedback: readonly QuizPassFeedback[] | null;
}>;

const isNonNegativeInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isPercentage = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
const FAILED_MISSION_STATUSES: readonly string[] = Object.freeze(["scheduled", "in_progress", "missed", "overdue"]);
const FEEDBACK_KEYS = Object.freeze(["correctAnswer", "correctOptionIndex", "explanation", "isCorrect", "questionId", "selectedOptionIndex"]);

/**
 * The database pass rule, 100 x correct >= minimum x total (exact numeric in the database). A tie is a
 * pass; the tiny tolerance only absorbs binary floating-point error in the product here.
 */
function passRuleHolds(passed: boolean, correctCount: number, questionCount: number, minimumScore: number) {
  const margin = 100 * correctCount - minimumScore * questionCount;
  return passed === margin >= -1e-9;
}

/** Each feedback item rebuilt from exactly the allowlisted fields, consistent with the submitted answers. */
function rebuildFeedback(value: unknown, answers: readonly QuizAnswer[], correctCount: number): QuizPassFeedback[] | null {
  if (!Array.isArray(value) || value.length !== answers.length) return null;
  const submitted = new Map(answers.map((answer) => [answer.questionId, answer.selectedOptionIndex]));
  const seen = new Set<string>();
  const items: QuizPassFeedback[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) return null;
    const keys = Object.keys(item).sort();
    if (keys.length !== FEEDBACK_KEYS.length || keys.some((key, index) => key !== FEEDBACK_KEYS[index])) return null;
    const questionId = normaliseTrainingId(item.questionId);
    const { selectedOptionIndex, isCorrect, correctAnswer, correctOptionIndex, explanation } = item;
    if (!questionId || seen.has(questionId) || !submitted.has(questionId)) return null;
    if (!isNonNegativeInteger(selectedOptionIndex) || selectedOptionIndex !== submitted.get(questionId)) return null;
    if (typeof isCorrect !== "boolean" || typeof correctAnswer !== "string" || !isNonNegativeInteger(correctOptionIndex)) return null;
    if (explanation !== null && typeof explanation !== "string") return null;
    if (selectedOptionIndex === correctOptionIndex && !isCorrect) return null;
    seen.add(questionId);
    items.push(Object.freeze({ questionId, selectedOptionIndex, isCorrect, correctAnswer, correctOptionIndex, explanation }));
  }
  if (items.filter((item) => item.isCorrect).length !== correctCount) return null;
  return items;
}

/** One quiz attempt for the employee's own quiz mission through submit_quiz_attempt (graded in the database). */
export async function submitQuizAttempt(
  input: Readonly<{ employeeId: string; missionId: string; requestId: string; answers: unknown }>,
): Promise<QuizAttemptOutcome> {
  const operation: Operation = "submit_quiz_attempt";
  const base = verifiedArguments(input);
  const answers = normaliseQuizAnswers(input?.answers);
  if (!answers) throw new TrainingSubmissionError("invalid_submission", "quiz");
  const data = await callTrainingFunction(operation, { ...base, p_answers: answers });

  const fail = (): never => {
    report(operation, "unexpected_response");
    throw new TrainingSubmissionError("state_unknown", "quiz");
  };

  const { passed, score, minimumScore, correctCount, questionCount, attempt, replayed, xpAwarded, missionStatus } = data;
  const percentage = data.completionPercentage;
  if (data.missionType !== "quiz" || data.requestId !== base.p_request_id) fail();
  if (typeof passed !== "boolean" || typeof replayed !== "boolean") fail();
  if (!isNonNegativeInteger(attempt) || attempt < 1) fail();
  if (!isNonNegativeInteger(questionCount) || questionCount < 1 || !isNonNegativeInteger(correctCount) || correctCount > questionCount) fail();
  if (questionCount !== answers.length) fail();
  if (!isPercentage(score) || !isPercentage(minimumScore)) fail();
  const scoreNumber = score as number;
  if (Math.abs(scoreNumber - (100 * (correctCount as number)) / (questionCount as number)) > 0.005 + 1e-9) fail();
  if (!passRuleHolds(passed as boolean, correctCount as number, questionCount as number, minimumScore as number)) fail();
  if (xpAwarded !== (passed ? QUIZ_XP : 0)) fail();
  if (passed ? missionStatus !== "completed" : typeof missionStatus !== "string" || !FAILED_MISSION_STATUSES.includes(missionStatus)) fail();
  if (percentage !== undefined && !isPercentage(percentage)) fail();

  let feedback: QuizPassFeedback[] | null = null;
  if (passed) {
    feedback = rebuildFeedback(data.feedback, answers, correctCount as number);
    if (!feedback) fail();
  } else if (data.feedback !== undefined) {
    // A failed attempt must reveal no per-question correctness, answers or explanations.
    fail();
  }

  return {
    missionId: base.p_mission_id,
    passed: passed as boolean,
    score: scoreNumber,
    minimumScore: minimumScore as number,
    correctCount: correctCount as number,
    questionCount: questionCount as number,
    attempt: attempt as number,
    replayed: replayed as boolean,
    xpAwarded: xpAwarded as number,
    completionPercentage: typeof percentage === "number" ? percentage : null,
    feedback: feedback ? Object.freeze(feedback) : null,
  };
}

// ---------------------------------------------------------------------------
// Phase 5: scenario responses (submit_scenario_responses, migration 046 replaced by 048)
// ---------------------------------------------------------------------------

const SCENARIO_XP = 20;
export const MAX_SCENARIO_RESPONSES = 200;

/**
 * The responses rebuilt from exactly { scenarioId, selectedOptionIndex } items (1-200 of them, a UUID and
 * an integer 0-9999, no scenario twice), in the order given, or null. Shape only: the database decides
 * whether the set is the campaign's exact active scenario set and whether each option exists.
 */
export function normaliseScenarioResponses(value: unknown): ScenarioResponse[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SCENARIO_RESPONSES) return null;
  const responses: ScenarioResponse[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isPlainObject(item)) return null;
    const keys = Object.keys(item).sort();
    if (keys.length !== 2 || keys[0] !== "scenarioId" || keys[1] !== "selectedOptionIndex") return null;
    const scenarioId = normaliseTrainingId(item.scenarioId);
    const index = item.selectedOptionIndex;
    if (!scenarioId || seen.has(scenarioId)) return null;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > MAX_OPTION_INDEX) return null;
    seen.add(scenarioId);
    responses.push(Object.freeze({ scenarioId, selectedOptionIndex: index }));
  }
  return responses;
}

export type ScenarioFeedback = Readonly<{
  scenarioId: string;
  selectedOptionIndex: number;
  isCorrect: boolean;
  correctResponse: string;
  correctOptionIndex: number;
  explanation: string | null;
}>;

export type ScenarioSubmissionOutcome = Readonly<{
  missionId: string;
  attempt: number;
  replayed: boolean;
  /** The database's correct count, used only to check the feedback. Never shown (owner decision D2). */
  correctCount: number;
  scenarioCount: number;
  /** The database's fixed award: always 20 on completion. Not shown in the UI. */
  xpAwarded: number;
  completionPercentage: number | null;
  /** Always present: rebuilt from the allowlisted fields, one item per submitted scenario. */
  feedback: readonly ScenarioFeedback[];
}>;

const SCENARIO_FEEDBACK_KEYS = Object.freeze(["correctOptionIndex", "correctResponse", "explanation", "isCorrect", "scenarioId", "selectedOptionIndex"]);

/** Each feedback item rebuilt from exactly the allowlisted fields, consistent with the submitted responses. */
function rebuildScenarioFeedback(value: unknown, responses: readonly ScenarioResponse[], correctCount: number): ScenarioFeedback[] | null {
  if (!Array.isArray(value) || value.length !== responses.length) return null;
  const submitted = new Map(responses.map((response) => [response.scenarioId, response.selectedOptionIndex]));
  const seen = new Set<string>();
  const items: ScenarioFeedback[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) return null;
    const keys = Object.keys(item).sort();
    if (keys.length !== SCENARIO_FEEDBACK_KEYS.length || keys.some((key, index) => key !== SCENARIO_FEEDBACK_KEYS[index])) return null;
    const scenarioId = normaliseTrainingId(item.scenarioId);
    const { selectedOptionIndex, isCorrect, correctResponse, correctOptionIndex, explanation } = item;
    if (!scenarioId || seen.has(scenarioId) || !submitted.has(scenarioId)) return null;
    if (!isNonNegativeInteger(selectedOptionIndex) || selectedOptionIndex !== submitted.get(scenarioId)) return null;
    if (typeof isCorrect !== "boolean" || typeof correctResponse !== "string" || !isNonNegativeInteger(correctOptionIndex)) return null;
    if (explanation !== null && typeof explanation !== "string") return null;
    if (selectedOptionIndex === correctOptionIndex && !isCorrect) return null;
    seen.add(scenarioId);
    items.push(Object.freeze({ scenarioId, selectedOptionIndex, isCorrect, correctResponse, correctOptionIndex, explanation }));
  }
  if (items.filter((item) => item.isCorrect).length !== correctCount) return null;
  return items;
}

/**
 * The employee's one submission for their own scenario mission through submit_scenario_responses. The
 * database records correctness but completes the mission whatever it is, and awards 20 XP once.
 */
export async function submitScenarioResponses(
  input: Readonly<{ employeeId: string; missionId: string; requestId: string; responses: unknown }>,
): Promise<ScenarioSubmissionOutcome> {
  const operation: Operation = "submit_scenario_responses";
  const base = verifiedArguments(input);
  const responses = normaliseScenarioResponses(input?.responses);
  if (!responses) throw new TrainingSubmissionError("invalid_submission", "scenario");
  const data = await callTrainingFunction(operation, { ...base, p_responses: responses });

  const fail = (): never => {
    report(operation, "unexpected_response");
    throw new TrainingSubmissionError("state_unknown", "scenario");
  };

  const { attempt, replayed, correctCount, scenarioCount, xpAwarded } = data;
  const percentage = data.completionPercentage;
  if (data.missionType !== "scenario" || data.requestId !== base.p_request_id || data.missionStatus !== "completed") fail();
  if (xpAwarded !== SCENARIO_XP || typeof replayed !== "boolean") fail();
  if (!isNonNegativeInteger(attempt) || attempt < 1) fail();
  if (!isNonNegativeInteger(scenarioCount) || scenarioCount !== responses.length) fail();
  if (!isNonNegativeInteger(correctCount) || correctCount > (scenarioCount as number)) fail();
  if (percentage !== undefined && !isPercentage(percentage)) fail();
  const feedback = rebuildScenarioFeedback(data.feedback, responses, correctCount as number);
  if (!feedback) fail();

  return {
    missionId: base.p_mission_id,
    attempt: attempt as number,
    replayed: replayed as boolean,
    correctCount: correctCount as number,
    scenarioCount: scenarioCount as number,
    xpAwarded: SCENARIO_XP,
    completionPercentage: typeof percentage === "number" ? percentage : null,
    feedback: Object.freeze(feedback as ScenarioFeedback[]),
  };
}
