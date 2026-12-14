import { beforeEach, describe, expect, it, jest } from "@jest/globals";

/**
 * Employee Integration Phase 3: services/employee/training-submission.service.ts (lesson completion).
 *
 * The Supabase admin client is replaced: rpc answers what each test sets, and from() is a tripwire.
 * The database behaviour itself (ownership, locks, XP once, idempotency) is covered by the migration
 * 046/048 suites; these tests cover the call, the error mapping and the result validation.
 */

type RpcAnswer = { data: unknown; error: { code?: string | null; message?: string | null } | null } | null | undefined;

const mockState: { answer: () => RpcAnswer | Promise<RpcAnswer> } = { answer: () => ({ data: null, error: null }) };

jest.mock("server-only", () => ({}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    rpc: jest.fn(async () => mockState.answer()),
    from: jest.fn(() => {
      throw new Error("no table access expected");
    }),
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import {
  TRAINING_SUBMISSION_HTTP_STATUS,
  TrainingSubmissionError,
  completeLessonMission,
  normaliseQuizAnswers,
  normaliseTrainingId,
  submitQuizAttempt,
  submitScenarioResponses,
  normaliseScenarioResponses,
  trainingSubmissionErrorResponseBody,
  type TrainingSubmissionErrorCode,
} from "./training-submission.service";

const rpcMock = supabaseAdmin.rpc as unknown as jest.Mock;
const fromMock = supabaseAdmin.from as unknown as jest.Mock;
const reportMock = reportServerError as jest.MockedFunction<typeof reportServerError>;

const EMPLOYEE = "e1000000-0000-4000-8000-0000000000a1";
const MISSION = "a0000000-0000-4000-8000-000000000001";
const REQUEST = "11111111-2222-4333-8444-555555555555";
const INPUT = { employeeId: EMPLOYEE, missionId: MISSION, requestId: REQUEST };

function first(overrides: Record<string, unknown> = {}) {
  return {
    missionId: MISSION, missionType: "lesson", requestId: REQUEST, missionStatus: "completed", alreadyCompleted: false,
    xpAwarded: 10, replayed: false, participantStatus: "active", completionPercentage: 33.33, participantCompletedAt: null, ...overrides,
  };
}

function already(overrides: Record<string, unknown> = {}) {
  return { missionId: MISSION, missionType: "lesson", requestId: REQUEST, missionStatus: "completed", alreadyCompleted: true, xpAwarded: 0, replayed: false, ...overrides };
}

async function codeOf(promise: Promise<unknown>): Promise<TrainingSubmissionErrorCode> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TrainingSubmissionError) return error.code;
    throw error;
  }
  throw new Error("expected a TrainingSubmissionError");
}

function allReportedText() {
  return JSON.stringify(reportMock.mock.calls.map(([error, context]) => [String((error as Error).message), (error as Error).stack, context]));
}

beforeEach(() => {
  mockState.answer = () => ({ data: first(), error: null });
  jest.clearAllMocks();
});

describe("the call", () => {
  it("makes exactly one complete_lesson_mission RPC with exactly the three verified arguments, and no table access", async () => {
    await completeLessonMission(INPUT);
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith("complete_lesson_mission", { p_employee_id: EMPLOYEE, p_mission_id: MISSION, p_request_id: REQUEST });
    expect(fromMock).not.toHaveBeenCalled();
  });

  it("normalises upper-case ids before calling", async () => {
    mockState.answer = () => ({ data: first(), error: null });
    await completeLessonMission({ employeeId: EMPLOYEE.toUpperCase(), missionId: MISSION.toUpperCase(), requestId: REQUEST.toUpperCase() });
    expect(rpcMock).toHaveBeenCalledWith("complete_lesson_mission", { p_employee_id: EMPLOYEE, p_mission_id: MISSION, p_request_id: REQUEST });
  });

  it.each([
    ["a malformed employee id", { ...INPUT, employeeId: "nope" }, "forbidden"],
    ["a malformed mission id", { ...INPUT, missionId: "../x" }, "not_found"],
    ["a malformed request id", { ...INPUT, requestId: "123" }, "invalid_request"],
  ] as [string, { employeeId: string; missionId: string; requestId: string }, TrainingSubmissionErrorCode][])("refuses %s without calling the database", async (_label, input, code) => {
    expect(await codeOf(completeLessonMission(input))).toBe(code);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("never retries on its own", async () => {
    mockState.answer = () => ({ data: null, error: { code: "40001", message: "could not serialize access" } });
    await codeOf(completeLessonMission(INPUT));
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });
});

describe("results", () => {
  it("returns a first completion", async () => {
    expect(await completeLessonMission(INPUT)).toEqual({ missionId: MISSION, alreadyCompleted: false, replayed: false, xpAwarded: 10, completionPercentage: 33.33 });
  });

  it("returns an already-completed lesson with no XP and no percentage", async () => {
    mockState.answer = () => ({ data: already(), error: null });
    expect(await completeLessonMission(INPUT)).toEqual({ missionId: MISSION, alreadyCompleted: true, replayed: false, xpAwarded: 0, completionPercentage: null });
  });

  it("returns a replay of the same request as stored", async () => {
    mockState.answer = () => ({ data: first({ replayed: true }), error: null });
    expect(await completeLessonMission(INPUT)).toMatchObject({ alreadyCompleted: false, replayed: true });
  });

  it.each([0, 100])("accepts a completion percentage of %p", async (value) => {
    mockState.answer = () => ({ data: first({ completionPercentage: value }), error: null });
    expect((await completeLessonMission(INPUT)).completionPercentage).toBe(value);
  });

  it.each([
    ["another mission's id", first({ missionId: "a0000000-0000-4000-8000-000000000002" })],
    ["another request's id", first({ requestId: "99999999-2222-4333-8444-555555555555" })],
    ["another activity type", first({ missionType: "quiz" })],
    ["a mission that is not completed", first({ missionStatus: "scheduled" })],
    ["a non-boolean alreadyCompleted", first({ alreadyCompleted: "false" })],
    ["a non-boolean replayed", first({ replayed: 0 })],
    ["the wrong XP for a first completion", first({ xpAwarded: 30 })],
    ["XP on an already-completed lesson", already({ xpAwarded: 10 })],
    ["a missing XP", first({ xpAwarded: undefined })],
    ["a percentage over 100", first({ completionPercentage: 100.5 })],
    ["a negative percentage", first({ completionPercentage: -1 })],
    ["a string percentage", first({ completionPercentage: "40" })],
    ["a null percentage", first({ completionPercentage: null })],
    ["a non-finite percentage", first({ completionPercentage: Number.NaN })],
    ["an array", [first()]],
    ["null data", null],
    ["a string", "ok"],
  ])("treats %s as state_unknown", async (_label, data) => {
    mockState.answer = () => ({ data, error: null });
    expect(await codeOf(completeLessonMission(INPUT))).toBe("state_unknown");
    expect(reportMock).toHaveBeenCalledWith(expect.any(Error), { component: "employee_training", operation: "complete_lesson_mission", outcome: "unexpected_response" });
  });
});

describe("error mapping", () => {
  it.each([
    ["invalid_request", "invalid_request", 400],
    ["mission_not_found", "not_found", 404],
    ["wrong_activity_type", "not_found", 404],
    ["employee_deactivated", "forbidden", 403],
    ["campaign_archived", "campaign_archived", 409],
    ["campaign_not_open", "campaign_not_open", 409],
    ["request_id_conflict", "request_id_conflict", 409],
    ["lesson_content_unavailable", "content_unavailable", 409],
    ["transition_failed", "submission_retry", 503],
  ] as [string, TrainingSubmissionErrorCode, number][])("maps the database code %s to %s (%i)", async (message, code, status) => {
    mockState.answer = () => ({ data: null, error: { code: "P0001", message } });
    expect(await codeOf(completeLessonMission(INPUT))).toBe(code);
    expect(TRAINING_SUBMISSION_HTTP_STATUS[code]).toBe(status);
  });

  it("someone else's mission and a mission of another type answer identically", async () => {
    mockState.answer = () => ({ data: null, error: { code: "P0001", message: "mission_not_found" } });
    const a = trainingSubmissionErrorResponseBody(new TrainingSubmissionError(await codeOf(completeLessonMission(INPUT))));
    mockState.answer = () => ({ data: null, error: { code: "P0001", message: "wrong_activity_type" } });
    const b = trainingSubmissionErrorResponseBody(new TrainingSubmissionError(await codeOf(completeLessonMission(INPUT))));
    expect(a).toEqual(b);
    expect(a).toEqual({ status: 404, body: { success: false, outcome: "not_found", error: "Not found." } });
  });

  it.each(["40001", "40P01", "57014"])("SQLSTATE %s is retryable", async (sqlState) => {
    mockState.answer = () => ({ data: null, error: { code: sqlState, message: "secret lock detail" } });
    const code = await codeOf(completeLessonMission(INPUT));
    expect(code).toBe("submission_retry");
    expect(trainingSubmissionErrorResponseBody(new TrainingSubmissionError(code))).toMatchObject({ status: 503, body: { retryable: true } });
  });

  it.each([
    ["an unknown P0001 message", { code: "P0001", message: "secret internal detail" }],
    ["another SQLSTATE", { code: "42501", message: "permission denied for function complete_lesson_mission" }],
  ])("%s is a non-retryable submission_failed", async (_label, error) => {
    mockState.answer = () => ({ data: null, error });
    const code = await codeOf(completeLessonMission(INPUT));
    expect(code).toBe("submission_failed");
    expect(trainingSubmissionErrorResponseBody(new TrainingSubmissionError(code))).toEqual({
      status: 500, body: { success: false, outcome: "submission_failed", error: "Your progress could not be saved. Nothing was changed." },
    });
  });

  it.each([
    ["a thrown transport error", () => { throw new Error("socket hang up secret"); }],
    ["a rejected promise", () => Promise.reject(new Error("secret"))],
    ["no response", () => null],
    ["an undefined response", () => undefined],
    ["an error without a SQLSTATE", () => ({ data: null, error: { message: "secret" } })],
  ])("%s is state_unknown (retryable)", async (_label, answer) => {
    mockState.answer = answer as () => RpcAnswer;
    const code = await codeOf(completeLessonMission(INPUT));
    expect(code).toBe("state_unknown");
    expect(trainingSubmissionErrorResponseBody(new TrainingSubmissionError(code))).toMatchObject({ status: 503, body: { outcome: "state_unknown", retryable: true } });
  });

  it("no database message reaches an error, a response body or a report", async () => {
    const secrets = ["secret lock detail", "secret internal detail", "permission denied for function", "socket hang up secret"];
    const answers: (() => RpcAnswer)[] = [
      () => ({ data: null, error: { code: "40001", message: "secret lock detail" } }),
      () => ({ data: null, error: { code: "P0001", message: "secret internal detail" } }),
      () => ({ data: null, error: { code: "42501", message: "permission denied for function complete_lesson_mission" } }),
      () => { throw new Error("socket hang up secret"); },
    ];
    const surfaced: string[] = [];
    for (const answer of answers) {
      mockState.answer = answer;
      try {
        await completeLessonMission(INPUT);
      } catch (error) {
        surfaced.push(String((error as Error).message));
        surfaced.push(JSON.stringify(trainingSubmissionErrorResponseBody(error as TrainingSubmissionError)));
      }
    }
    const text = surfaced.join(" ") + allReportedText();
    for (const secret of secrets) expect(text).not.toContain(secret);
  });
});

describe("normaliseTrainingId", () => {
  it("accepts UUIDs and refuses anything else", () => {
    expect(normaliseTrainingId(` ${MISSION.toUpperCase()} `)).toBe(MISSION);
    for (const value of ["", "x", 1, null, undefined, {}, `${MISSION}x`, MISSION.replace(/-/g, "")]) expect(normaliseTrainingId(value)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Phase 4: submitQuizAttempt
// ---------------------------------------------------------------------------

const Q1 = "b0000000-0000-4000-8000-000000000001";
const Q2 = "b0000000-0000-4000-8000-000000000002";
const Q3 = "b0000000-0000-4000-8000-000000000003";
const Q4 = "b0000000-0000-4000-8000-000000000004";
const QUIZ_MISSION = "a0000000-0000-4000-8000-000000000002";
const ANSWERS = [
  { questionId: Q1, selectedOptionIndex: 0 },
  { questionId: Q2, selectedOptionIndex: 2 },
  { questionId: Q3, selectedOptionIndex: 1 },
  { questionId: Q4, selectedOptionIndex: 0 },
];
const QUIZ_INPUT = { employeeId: EMPLOYEE, missionId: QUIZ_MISSION, requestId: REQUEST, answers: ANSWERS };

function feedbackItem(questionId: string, selectedOptionIndex: number, correctOptionIndex: number, overrides: Record<string, unknown> = {}) {
  return {
    questionId, selectedOptionIndex, isCorrect: selectedOptionIndex === correctOptionIndex,
    correctAnswer: `Answer ${correctOptionIndex}`, correctOptionIndex, explanation: "Because the policy says so.", ...overrides,
  };
}

const PASS_FEEDBACK = [feedbackItem(Q1, 0, 0), feedbackItem(Q2, 2, 2), feedbackItem(Q3, 1, 1), feedbackItem(Q4, 0, 1)];

function quizResult(overrides: Record<string, unknown> = {}) {
  return {
    missionId: QUIZ_MISSION, missionType: "quiz", requestId: REQUEST, attempt: 2, score: 75, minimumScore: 75, passed: true,
    correctCount: 3, questionCount: 4, missionStatus: "completed", xpAwarded: 30, replayed: false,
    participantStatus: "active", completionPercentage: 66.67, participantCompletedAt: null, feedback: PASS_FEEDBACK, ...overrides,
  };
}

function failedResult(overrides: Record<string, unknown> = {}) {
  const result: Record<string, unknown> = quizResult({ score: 50, minimumScore: 80, passed: false, correctCount: 2, missionStatus: "in_progress", xpAwarded: 0, ...overrides });
  if (!("feedback" in overrides)) delete result.feedback;
  return result;
}

describe("submitQuizAttempt: the call", () => {
  it("makes exactly one submit_quiz_attempt RPC with the four verified arguments, and no table access", async () => {
    mockState.answer = () => ({ data: quizResult(), error: null });
    await submitQuizAttempt(QUIZ_INPUT);
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith("submit_quiz_attempt", { p_employee_id: EMPLOYEE, p_mission_id: QUIZ_MISSION, p_request_id: REQUEST, p_answers: ANSWERS });
    expect(fromMock).not.toHaveBeenCalled();
  });

  it("rebuilds the answers from exactly the two keys, in the given order", async () => {
    mockState.answer = () => ({ data: quizResult(), error: null });
    const shuffled = [ANSWERS[3], ANSWERS[0], ANSWERS[2], ANSWERS[1]].map((a) => ({ selectedOptionIndex: a.selectedOptionIndex, questionId: a.questionId.toUpperCase() }));
    mockState.answer = () => ({ data: quizResult({ feedback: [PASS_FEEDBACK[3], PASS_FEEDBACK[0], PASS_FEEDBACK[2], PASS_FEEDBACK[1]] }), error: null });
    await submitQuizAttempt({ ...QUIZ_INPUT, answers: shuffled });
    const sent = (rpcMock.mock.calls[0] as unknown[])[1] as { p_answers: unknown[] };
    expect(sent.p_answers).toEqual([ANSWERS[3], ANSWERS[0], ANSWERS[2], ANSWERS[1]]);
    expect(Object.keys(sent.p_answers[0] as object)).toEqual(["questionId", "selectedOptionIndex"]);
  });

  it.each([
    ["not an array", { a: 1 }],
    ["an empty array", []],
    ["201 answers", Array.from({ length: 201 }, (_, i) => ({ questionId: `b0000000-0000-4000-8000-${String(i).padStart(12, "0")}`, selectedOptionIndex: 0 }))],
    ["an extra key", [{ ...ANSWERS[0], isCorrect: true }]],
    ["a missing key", [{ questionId: Q1 }]],
    ["a non-UUID question", [{ questionId: "q1", selectedOptionIndex: 0 }]],
    ["a negative index", [{ questionId: Q1, selectedOptionIndex: -1 }]],
    ["a fractional index", [{ questionId: Q1, selectedOptionIndex: 0.5 }]],
    ["an index over 9999", [{ questionId: Q1, selectedOptionIndex: 10000 }]],
    ["a string index", [{ questionId: Q1, selectedOptionIndex: "0" }]],
    ["a null item", [null]],
  ])("refuses %s as invalid_submission without calling the database", async (_label, answers) => {
    expect(await codeOf(submitQuizAttempt({ ...QUIZ_INPUT, answers }))).toBe("invalid_submission");
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("accepts 200 answers and index 9999 at the shape level", () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ questionId: `b0000000-0000-4000-8000-${String(i).padStart(12, "0")}`, selectedOptionIndex: 9999 }));
    expect(normaliseQuizAnswers(many)).toHaveLength(200);
  });

  it("never retries on its own", async () => {
    mockState.answer = () => ({ data: null, error: { code: "40P01", message: "deadlock detected" } });
    await codeOf(submitQuizAttempt(QUIZ_INPUT));
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });
});

describe("submitQuizAttempt: results", () => {
  it("returns a pass with the rebuilt feedback", async () => {
    mockState.answer = () => ({ data: quizResult(), error: null });
    expect(await submitQuizAttempt(QUIZ_INPUT)).toEqual({
      missionId: QUIZ_MISSION, passed: true, score: 75, minimumScore: 75, correctCount: 3, questionCount: 4, attempt: 2,
      replayed: false, xpAwarded: 30, completionPercentage: 66.67, feedback: PASS_FEEDBACK,
    });
  });

  it("returns a failure with no feedback and no XP", async () => {
    mockState.answer = () => ({ data: failedResult(), error: null });
    const outcome = await submitQuizAttempt(QUIZ_INPUT);
    expect(outcome).toMatchObject({ passed: false, score: 50, minimumScore: 80, correctCount: 2, xpAwarded: 0, feedback: null });
  });

  it.each(["scheduled", "in_progress", "missed", "overdue"])("accepts a failure that leaves the mission %s", async (missionStatus) => {
    mockState.answer = () => ({ data: failedResult({ missionStatus }), error: null });
    expect((await submitQuizAttempt(QUIZ_INPUT)).passed).toBe(false);
  });

  it("returns a replayed pass as stored", async () => {
    mockState.answer = () => ({ data: quizResult({ replayed: true }), error: null });
    expect(await submitQuizAttempt(QUIZ_INPUT)).toMatchObject({ passed: true, replayed: true });
  });

  it("drops any feedback field outside the allowlist rather than forwarding it", async () => {
    mockState.answer = () => ({ data: quizResult({ feedback: PASS_FEEDBACK.map((item) => ({ ...item })) }), error: null });
    const outcome = await submitQuizAttempt(QUIZ_INPUT);
    for (const item of outcome.feedback ?? []) {
      expect(Object.keys(item).sort()).toEqual(["correctAnswer", "correctOptionIndex", "explanation", "isCorrect", "questionId", "selectedOptionIndex"]);
    }
  });

  it("accepts a pass exactly at the pass mark and a fractional pass mark", async () => {
    mockState.answer = () => ({ data: quizResult({ score: 75, minimumScore: 75 }), error: null });
    expect((await submitQuizAttempt(QUIZ_INPUT)).passed).toBe(true);
    mockState.answer = () => ({ data: failedResult({ score: 50, minimumScore: 66.67, correctCount: 2 }), error: null });
    expect((await submitQuizAttempt(QUIZ_INPUT)).passed).toBe(false);
  });

  it.each([
    ["feedback on a failed attempt", failedResult({ feedback: PASS_FEEDBACK })],
    ["empty feedback on a failed attempt", failedResult({ feedback: [] })],
    ["a pass without feedback", quizResult({ feedback: undefined })],
    ["a pass with feedback for fewer questions", quizResult({ feedback: PASS_FEEDBACK.slice(0, 3) })],
    ["feedback with an extra key", quizResult({ feedback: [{ ...PASS_FEEDBACK[0], source_reference: "x" }, ...PASS_FEEDBACK.slice(1)] })],
    ["feedback missing a key", quizResult({ feedback: [{ ...PASS_FEEDBACK[0], explanation: undefined }, ...PASS_FEEDBACK.slice(1)] })],
    ["feedback for a question not submitted", quizResult({ feedback: [feedbackItem("b0000000-0000-4000-8000-00000000000f", 0, 0), ...PASS_FEEDBACK.slice(1)] })],
    ["feedback with a duplicated question", quizResult({ feedback: [PASS_FEEDBACK[0], PASS_FEEDBACK[0], PASS_FEEDBACK[2], PASS_FEEDBACK[3]] })],
    ["feedback with another selected option", quizResult({ feedback: [feedbackItem(Q1, 1, 1), ...PASS_FEEDBACK.slice(1)] })],
    ["feedback claiming a selected correct option is wrong", quizResult({ feedback: [feedbackItem(Q1, 0, 0, { isCorrect: false }), ...PASS_FEEDBACK.slice(1)] })],
    ["feedback whose correct count disagrees", quizResult({ feedback: [feedbackItem(Q1, 0, 0), feedbackItem(Q2, 2, 2), feedbackItem(Q3, 1, 1), feedbackItem(Q4, 0, 1, { isCorrect: true })] })],
    ["a non-string correct answer", quizResult({ feedback: [feedbackItem(Q1, 0, 0, { correctAnswer: 1 }), ...PASS_FEEDBACK.slice(1)] })],
    ["a non-string explanation", quizResult({ feedback: [feedbackItem(Q1, 0, 0, { explanation: { html: "<b>" } }), ...PASS_FEEDBACK.slice(1)] })],
    ["a negative correct option", quizResult({ feedback: [feedbackItem(Q1, 0, 0, { correctOptionIndex: -1 }), ...PASS_FEEDBACK.slice(1)] })],
    ["another mission", quizResult({ missionId: "a0000000-0000-4000-8000-0000000000ff" })],
    ["another request", quizResult({ requestId: "99999999-2222-4333-8444-555555555555" })],
    ["a missing request id", quizResult({ requestId: undefined })],
    ["another activity type", quizResult({ missionType: "lesson" })],
    ["attempt 0", quizResult({ attempt: 0 })],
    ["a fractional attempt", quizResult({ attempt: 1.5 })],
    ["more correct than questions", quizResult({ correctCount: 5 })],
    ["a question count that is not the answer count", quizResult({ questionCount: 5, score: 60, correctCount: 3, minimumScore: 60 })],
    ["a score over 100", quizResult({ score: 101 })],
    ["a score that disagrees with the counts", quizResult({ score: 90 })],
    ["a negative pass mark", quizResult({ minimumScore: -1 })],
    ["passed below the pass mark", quizResult({ minimumScore: 80 })],
    ["failed at the pass mark", failedResult({ score: 75, correctCount: 3, minimumScore: 75 })],
    ["a non-boolean passed", quizResult({ passed: "true" })],
    ["30 XP on a failure", failedResult({ xpAwarded: 30 })],
    ["no XP on a pass", quizResult({ xpAwarded: 0 })],
    ["10 XP on a pass", quizResult({ xpAwarded: 10 })],
    ["a pass that is not completed", quizResult({ missionStatus: "in_progress" })],
    ["a failure that is completed", failedResult({ missionStatus: "completed" })],
    ["a non-boolean replayed", quizResult({ replayed: "no" })],
    ["a percentage over 100", quizResult({ completionPercentage: 120 })],
    ["null data", null],
    ["an array", [quizResult()]],
  ])("treats %s as state_unknown", async (_label, data) => {
    mockState.answer = () => ({ data, error: null });
    expect(await codeOf(submitQuizAttempt(QUIZ_INPUT))).toBe("state_unknown");
    expect(reportMock).toHaveBeenCalledWith(expect.any(Error), { component: "employee_training", operation: "submit_quiz_attempt", outcome: "unexpected_response" });
  });
});

describe("submitQuizAttempt: error mapping", () => {
  it.each([
    ["invalid_request", "invalid_request", 400, "The request is invalid."],
    ["mission_not_found", "not_found", 404, "Not found."],
    ["wrong_activity_type", "not_found", 404, "Not found."],
    ["employee_deactivated", "forbidden", 403, "Forbidden."],
    ["campaign_archived", "campaign_archived", 409, "This training is no longer available."],
    ["campaign_not_open", "campaign_not_open", 409, "This training is not open right now."],
    ["request_id_conflict", "request_id_conflict", 409, "This request could not be applied. Please try again."],
    ["mission_already_completed", "already_completed", 409, "You've already passed this knowledge check."],
    ["invalid_submission", "invalid_submission", 400, "Please answer every question and try again."],
    ["quiz_content_unavailable", "content_unavailable", 409, "This knowledge check is not available right now."],
    ["transition_failed", "submission_retry", 503, "Your progress could not be saved because of other activity. Nothing was changed. Please try again."],
  ] as [string, TrainingSubmissionErrorCode, number, string][])("maps %s to %s (%i) with a fixed message", async (message, code, status, publicMessage) => {
    mockState.answer = () => ({ data: null, error: { code: "P0001", message } });
    let caught: TrainingSubmissionError | null = null;
    try {
      await submitQuizAttempt(QUIZ_INPUT);
    } catch (error) {
      caught = error as TrainingSubmissionError;
    }
    expect(caught?.code).toBe(code);
    const response = trainingSubmissionErrorResponseBody(caught as TrainingSubmissionError);
    expect(response.status).toBe(status);
    expect(response.body.error).toBe(publicMessage);
  });

  it.each(["not_an_array", "invalid_item", "duplicate_item", "item_set_mismatch", "option_out_of_range"])(
    "keeps the known invalid_submission detail %s only in the report",
    async (detail) => {
      mockState.answer = () => ({ data: null, error: { code: "P0001", message: "invalid_submission", details: detail } });
      let caught: TrainingSubmissionError | null = null;
      try { await submitQuizAttempt(QUIZ_INPUT); } catch (error) { caught = error as TrainingSubmissionError; }
      expect(JSON.stringify(trainingSubmissionErrorResponseBody(caught as TrainingSubmissionError))).not.toContain(detail);
      expect(reportMock).toHaveBeenCalledWith(expect.any(Error), { component: "employee_training", operation: "submit_quiz_attempt", outcome: "invalid_submission", error_code: detail });
    },
  );

  it("drops an unknown invalid_submission detail from the report", async () => {
    mockState.answer = () => ({ data: null, error: { code: "P0001", message: "invalid_submission", details: "secret detail text" } });
    await codeOf(submitQuizAttempt(QUIZ_INPUT));
    expect(reportMock).toHaveBeenCalledWith(expect.any(Error), { component: "employee_training", operation: "submit_quiz_attempt", outcome: "invalid_submission" });
    expect(allReportedText()).not.toContain("secret detail text");
  });

  it.each(["40001", "40P01", "57014"])("SQLSTATE %s is retryable", async (sqlState) => {
    mockState.answer = () => ({ data: null, error: { code: sqlState, message: "secret" } });
    expect(await codeOf(submitQuizAttempt(QUIZ_INPUT))).toBe("submission_retry");
  });

  it.each([
    ["a thrown transport error", () => { throw new Error("secret socket"); }],
    ["no response", () => null],
    ["an error without a SQLSTATE", () => ({ data: null, error: { message: "secret" } })],
  ])("%s is state_unknown", async (_label, answer) => {
    mockState.answer = answer as () => RpcAnswer;
    expect(await codeOf(submitQuizAttempt(QUIZ_INPUT))).toBe("state_unknown");
  });

  it("an unknown database message is submission_failed and never leaks", async () => {
    mockState.answer = () => ({ data: null, error: { code: "P0001", message: "secret correct answer is B", details: "secret" } });
    let caught: TrainingSubmissionError | null = null;
    try { await submitQuizAttempt(QUIZ_INPUT); } catch (error) { caught = error as TrainingSubmissionError; }
    expect(caught?.code).toBe("submission_failed");
    expect(JSON.stringify(trainingSubmissionErrorResponseBody(caught as TrainingSubmissionError)) + allReportedText()).not.toContain("secret");
  });

  it("the lesson keeps its Phase 3 messages", async () => {
    mockState.answer = () => ({ data: null, error: { code: "P0001", message: "lesson_content_unavailable" } });
    let caught: TrainingSubmissionError | null = null;
    try { await completeLessonMission(INPUT); } catch (error) { caught = error as TrainingSubmissionError; }
    expect(caught?.message).toBe("This lesson is not available right now.");
    expect(new TrainingSubmissionError("content_unavailable").message).toBe("This lesson is not available right now.");
    expect(new TrainingSubmissionError("state_unknown").message).toBe(
      "We could not confirm whether your progress was saved. Please try again; it will not be counted twice.",
    );
  });
});

// ---------------------------------------------------------------------------
// Phase 5: submitScenarioResponses
// ---------------------------------------------------------------------------

const S1 = "5c000000-0000-4000-8000-000000000001";
const S2 = "5c000000-0000-4000-8000-000000000002";
const S3 = "5c000000-0000-4000-8000-000000000003";
const SCENARIO_MISSION = "a0000000-0000-4000-8000-000000000003";
const RESPONSES = [
  { scenarioId: S1, selectedOptionIndex: 0 },
  { scenarioId: S2, selectedOptionIndex: 1 },
  { scenarioId: S3, selectedOptionIndex: 2 },
];
const SCENARIO_INPUT = { employeeId: EMPLOYEE, missionId: SCENARIO_MISSION, requestId: REQUEST, responses: RESPONSES };

function scenarioFeedbackItem(scenarioId: string, selectedOptionIndex: number, correctOptionIndex: number, overrides: Record<string, unknown> = {}) {
  return {
    scenarioId, selectedOptionIndex, isCorrect: selectedOptionIndex === correctOptionIndex,
    correctResponse: `Response ${correctOptionIndex}`, correctOptionIndex, explanation: "Reporting protects others.", ...overrides,
  };
}

const SCENARIO_FEEDBACK = [scenarioFeedbackItem(S1, 0, 0), scenarioFeedbackItem(S2, 1, 0), scenarioFeedbackItem(S3, 2, 2, { explanation: null })];

function scenarioResult(overrides: Record<string, unknown> = {}) {
  return {
    missionId: SCENARIO_MISSION, missionType: "scenario", requestId: REQUEST, attempt: 1, correctCount: 2, scenarioCount: 3,
    missionStatus: "completed", xpAwarded: 20, feedback: SCENARIO_FEEDBACK, replayed: false,
    participantStatus: "completed", completionPercentage: 100, participantCompletedAt: "2026-12-01T10:00:00Z", ...overrides,
  };
}

describe("submitScenarioResponses: the call", () => {
  it("makes exactly one submit_scenario_responses RPC with the four verified arguments, and no table access", async () => {
    mockState.answer = () => ({ data: scenarioResult(), error: null });
    await submitScenarioResponses(SCENARIO_INPUT);
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith("submit_scenario_responses", {
      p_employee_id: EMPLOYEE, p_mission_id: SCENARIO_MISSION, p_request_id: REQUEST, p_responses: RESPONSES,
    });
    expect(fromMock).not.toHaveBeenCalled();
  });

  it("rebuilds the responses from exactly the two keys, lower-cased, in the given order", async () => {
    mockState.answer = () => ({ data: scenarioResult({ feedback: [SCENARIO_FEEDBACK[2], SCENARIO_FEEDBACK[0], SCENARIO_FEEDBACK[1]] }), error: null });
    const given = [RESPONSES[2], RESPONSES[0], RESPONSES[1]].map((r) => ({ selectedOptionIndex: r.selectedOptionIndex, scenarioId: r.scenarioId.toUpperCase() }));
    await submitScenarioResponses({ ...SCENARIO_INPUT, responses: given });
    const sent = (rpcMock.mock.calls[0] as unknown[])[1] as { p_responses: unknown[] };
    expect(sent.p_responses).toEqual([RESPONSES[2], RESPONSES[0], RESPONSES[1]]);
    expect(Object.keys(sent.p_responses[0] as object)).toEqual(["scenarioId", "selectedOptionIndex"]);
  });

  it.each([
    ["not an array", { 0: RESPONSES[0] }],
    ["an empty array", []],
    ["201 responses", Array.from({ length: 201 }, (_, i) => ({ scenarioId: `5c000000-0000-4000-8000-${String(i).padStart(12, "0")}`, selectedOptionIndex: 0 }))],
    ["a duplicated scenario", [RESPONSES[0], { ...RESPONSES[0], selectedOptionIndex: 1 }]],
    ["a duplicated scenario in another case", [RESPONSES[0], { scenarioId: S1.toUpperCase(), selectedOptionIndex: 1 }]],
    ["an extra key", [{ ...RESPONSES[0], isCorrect: true }]],
    ["a quiz-shaped item", [{ questionId: S1, selectedOptionIndex: 0 }]],
    ["a missing index", [{ scenarioId: S1 }]],
    ["a non-UUID scenario", [{ scenarioId: "s1", selectedOptionIndex: 0 }]],
    ["a negative index", [{ scenarioId: S1, selectedOptionIndex: -1 }]],
    ["a fractional index", [{ scenarioId: S1, selectedOptionIndex: 1.5 }]],
    ["an index over 9999", [{ scenarioId: S1, selectedOptionIndex: 10000 }]],
    ["a null item", [null]],
  ])("refuses %s as invalid_submission without calling the database", async (_label, responses) => {
    expect(await codeOf(submitScenarioResponses({ ...SCENARIO_INPUT, responses }))).toBe("invalid_submission");
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("accepts 200 responses and index 9999 at the shape level", () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ scenarioId: `5c000000-0000-4000-8000-${String(i).padStart(12, "0")}`, selectedOptionIndex: 9999 }));
    expect(normaliseScenarioResponses(many)).toHaveLength(200);
  });

  it("never retries on its own", async () => {
    mockState.answer = () => ({ data: null, error: { code: "40001", message: "serialization failure" } });
    await codeOf(submitScenarioResponses(SCENARIO_INPUT));
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });
});

describe("submitScenarioResponses: results", () => {
  it("returns the completion with the rebuilt feedback, whatever the correctness", async () => {
    mockState.answer = () => ({ data: scenarioResult(), error: null });
    expect(await submitScenarioResponses(SCENARIO_INPUT)).toEqual({
      missionId: SCENARIO_MISSION, attempt: 1, replayed: false, correctCount: 2, scenarioCount: 3, xpAwarded: 20,
      completionPercentage: 100, feedback: SCENARIO_FEEDBACK,
    });
  });

  it("completes with no correct responses at all", async () => {
    const feedback = [scenarioFeedbackItem(S1, 0, 1), scenarioFeedbackItem(S2, 1, 0), scenarioFeedbackItem(S3, 2, 0)];
    mockState.answer = () => ({ data: scenarioResult({ correctCount: 0, feedback }), error: null });
    expect((await submitScenarioResponses(SCENARIO_INPUT)).feedback.every((item) => !item.isCorrect)).toBe(true);
  });

  it("returns a replay as stored", async () => {
    mockState.answer = () => ({ data: scenarioResult({ replayed: true }), error: null });
    expect((await submitScenarioResponses(SCENARIO_INPUT)).replayed).toBe(true);
  });

  it("rebuilds feedback from the allowlisted fields only", async () => {
    mockState.answer = () => ({ data: scenarioResult(), error: null });
    for (const item of (await submitScenarioResponses(SCENARIO_INPUT)).feedback) {
      expect(Object.keys(item).sort()).toEqual(["correctOptionIndex", "correctResponse", "explanation", "isCorrect", "scenarioId", "selectedOptionIndex"]);
    }
  });

  it.each([
    ["no feedback", scenarioResult({ feedback: undefined })],
    ["null feedback", scenarioResult({ feedback: null })],
    ["feedback for fewer scenarios", scenarioResult({ feedback: SCENARIO_FEEDBACK.slice(0, 2) })],
    ["feedback with an extra key", scenarioResult({ feedback: [{ ...SCENARIO_FEEDBACK[0], learning_objective: "x" }, ...SCENARIO_FEEDBACK.slice(1)] })],
    ["feedback missing a key", scenarioResult({ feedback: [{ ...SCENARIO_FEEDBACK[0], correctResponse: undefined }, ...SCENARIO_FEEDBACK.slice(1)] })],
    ["feedback with a quiz key", scenarioResult({ feedback: [{ ...SCENARIO_FEEDBACK[0], correctAnswer: "x", correctResponse: undefined }, ...SCENARIO_FEEDBACK.slice(1)] })],
    ["feedback for a scenario not submitted", scenarioResult({ feedback: [scenarioFeedbackItem("5c000000-0000-4000-8000-0000000000ff", 0, 0), ...SCENARIO_FEEDBACK.slice(1)] })],
    ["feedback with a duplicated scenario", scenarioResult({ feedback: [SCENARIO_FEEDBACK[0], SCENARIO_FEEDBACK[0], SCENARIO_FEEDBACK[2]] })],
    ["feedback with another selected option", scenarioResult({ feedback: [scenarioFeedbackItem(S1, 1, 1), ...SCENARIO_FEEDBACK.slice(1)] })],
    ["feedback marking the selected recommended option wrong", scenarioResult({ feedback: [scenarioFeedbackItem(S1, 0, 0, { isCorrect: false }), ...SCENARIO_FEEDBACK.slice(1)], correctCount: 1 })],
    ["feedback whose correct count disagrees", scenarioResult({ correctCount: 3 })],
    ["a non-string recommended response", scenarioResult({ feedback: [scenarioFeedbackItem(S1, 0, 0, { correctResponse: 7 }), ...SCENARIO_FEEDBACK.slice(1)] })],
    ["a non-string explanation", scenarioResult({ feedback: [scenarioFeedbackItem(S1, 0, 0, { explanation: ["x"] }), ...SCENARIO_FEEDBACK.slice(1)] })],
    ["a null recommended option", scenarioResult({ feedback: [scenarioFeedbackItem(S1, 0, 0, { correctOptionIndex: null }), ...SCENARIO_FEEDBACK.slice(1)] })],
    ["another mission", scenarioResult({ missionId: "a0000000-0000-4000-8000-0000000000ff" })],
    ["another request", scenarioResult({ requestId: "99999999-2222-4333-8444-555555555555" })],
    ["another activity type", scenarioResult({ missionType: "quiz" })],
    ["a mission that is not completed", scenarioResult({ missionStatus: "in_progress" })],
    ["XP other than 20", scenarioResult({ xpAwarded: 30 })],
    ["no XP", scenarioResult({ xpAwarded: 0 })],
    ["attempt 0", scenarioResult({ attempt: 0 })],
    ["a scenario count that is not the response count", scenarioResult({ scenarioCount: 4 })],
    ["more correct than scenarios", scenarioResult({ correctCount: 4 })],
    ["a non-boolean replayed", scenarioResult({ replayed: 1 })],
    ["a percentage over 100", scenarioResult({ completionPercentage: 101 })],
    ["null data", null],
  ])("treats %s as state_unknown", async (_label, data) => {
    mockState.answer = () => ({ data, error: null });
    expect(await codeOf(submitScenarioResponses(SCENARIO_INPUT))).toBe("state_unknown");
    expect(reportMock).toHaveBeenCalledWith(expect.any(Error), { component: "employee_training", operation: "submit_scenario_responses", outcome: "unexpected_response" });
  });
});

describe("submitScenarioResponses: error mapping", () => {
  it.each([
    ["mission_not_found", "not_found", 404, "Not found."],
    ["wrong_activity_type", "not_found", 404, "Not found."],
    ["employee_deactivated", "forbidden", 403, "Forbidden."],
    ["campaign_not_open", "campaign_not_open", 409, "This training is not open right now."],
    ["request_id_conflict", "request_id_conflict", 409, "This request could not be applied. Please try again."],
    ["mission_already_completed", "already_completed", 409, "You've already completed this scenario."],
    ["invalid_submission", "invalid_submission", 400, "Please choose a response for every situation and try again."],
    ["scenario_content_unavailable", "content_unavailable", 409, "This scenario is not available right now."],
    ["transition_failed", "submission_retry", 503, "Your progress could not be saved because of other activity. Nothing was changed. Please try again."],
  ] as [string, TrainingSubmissionErrorCode, number, string][])("maps %s to %s (%i) with a fixed message", async (message, code, status, publicMessage) => {
    mockState.answer = () => ({ data: null, error: { code: "P0001", message } });
    let caught: TrainingSubmissionError | null = null;
    try { await submitScenarioResponses(SCENARIO_INPUT); } catch (error) { caught = error as TrainingSubmissionError; }
    expect(caught?.code).toBe(code);
    const response = trainingSubmissionErrorResponseBody(caught as TrainingSubmissionError);
    expect(response.status).toBe(status);
    expect(response.body.error).toBe(publicMessage);
  });

  it.each(["not_an_array", "invalid_item", "duplicate_item", "item_set_mismatch", "option_out_of_range"])(
    "keeps the known invalid_submission detail %s only in the report",
    async (detail) => {
      mockState.answer = () => ({ data: null, error: { code: "P0001", message: "invalid_submission", details: detail } });
      let caught: TrainingSubmissionError | null = null;
      try { await submitScenarioResponses(SCENARIO_INPUT); } catch (error) { caught = error as TrainingSubmissionError; }
      expect(JSON.stringify(trainingSubmissionErrorResponseBody(caught as TrainingSubmissionError))).not.toContain(detail);
      expect(reportMock).toHaveBeenCalledWith(expect.any(Error), { component: "employee_training", operation: "submit_scenario_responses", outcome: "invalid_submission", error_code: detail });
    },
  );

  it.each(["40001", "40P01", "57014"])("SQLSTATE %s is retryable", async (sqlState) => {
    mockState.answer = () => ({ data: null, error: { code: sqlState, message: "secret" } });
    expect(await codeOf(submitScenarioResponses(SCENARIO_INPUT))).toBe("submission_retry");
  });

  it.each([
    ["a thrown transport error", () => { throw new Error("secret socket"); }],
    ["no response", () => null],
    ["an error without a SQLSTATE", () => ({ data: null, error: { message: "secret" } })],
  ])("%s is state_unknown", async (_label, answer) => {
    mockState.answer = answer as () => RpcAnswer;
    expect(await codeOf(submitScenarioResponses(SCENARIO_INPUT))).toBe("state_unknown");
  });

  it("an unknown database message is submission_failed and never leaks", async () => {
    mockState.answer = () => ({ data: null, error: { code: "P0001", message: "secret recommended response is B", details: "secret" } });
    let caught: TrainingSubmissionError | null = null;
    try { await submitScenarioResponses(SCENARIO_INPUT); } catch (error) { caught = error as TrainingSubmissionError; }
    expect(caught?.code).toBe("submission_failed");
    expect(JSON.stringify(trainingSubmissionErrorResponseBody(caught as TrainingSubmissionError)) + allReportedText()).not.toContain("secret");
  });

  it("lesson and quiz keep their own wording for the shared codes", () => {
    expect(new TrainingSubmissionError("content_unavailable").message).toBe("This lesson is not available right now.");
    expect(new TrainingSubmissionError("content_unavailable", "quiz").message).toBe("This knowledge check is not available right now.");
    expect(new TrainingSubmissionError("already_completed", "quiz").message).toBe("You've already passed this knowledge check.");
    expect(new TrainingSubmissionError("invalid_submission", "quiz").message).toBe("Please answer every question and try again.");
    expect(new TrainingSubmissionError("content_unavailable", "scenario").message).toBe("This scenario is not available right now.");
  });
});
