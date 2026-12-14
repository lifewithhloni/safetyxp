import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

/**
 * Employee Integration Phase 4: POST /api/training/missions/[missionId]/quiz.
 *
 * The real route, same-origin check, rate limiter, authentication guard and answer-shape check run, with
 * the real error mapping of the submission service. Only submitQuizAttempt (covered by its own tests),
 * the session profile, the Supabase admin client (a tripwire) and Sentry are replaced.
 */

const mockState: { profile: Record<string, unknown> | null } = { profile: null };

jest.mock("server-only", () => ({}));
jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(async () => { throw new Error("no direct database access expected"); }),
  getCurrentProfile: jest.fn(async () => mockState.profile),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: jest.fn(() => { throw new Error("no table access expected"); }),
    rpc: jest.fn(() => { throw new Error("no RPC from the route expected"); }),
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
jest.mock("@/services/employee/training-submission.service", () => {
  const actual = jest.requireActual("@/services/employee/training-submission.service") as Record<string, unknown>;
  return { ...actual, submitQuizAttempt: jest.fn() };
});

import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import {
  TrainingSubmissionError,
  submitQuizAttempt,
  type QuizAttemptOutcome,
  type TrainingSubmissionErrorCode,
} from "@/services/employee/training-submission.service";
import { POST } from "./route";

const COMPANY = "c1000000-0000-4000-8000-0000000000a1";
const EMPLOYEE = "e1000000-0000-4000-8000-0000000000a1";
const MISSION = "a0000000-0000-4000-8000-000000000002";
const REQUEST = "11111111-2222-4333-8444-555555555555";
const Q1 = "b0000000-0000-4000-8000-000000000001";
const Q2 = "b0000000-0000-4000-8000-000000000002";
const ANSWERS = [{ questionId: Q1, selectedOptionIndex: 0 }, { questionId: Q2, selectedOptionIndex: 3 }];
const FEEDBACK = [
  { questionId: Q1, selectedOptionIndex: 0, isCorrect: true, correctAnswer: "Stop work", correctOptionIndex: 0, explanation: "Policy 2.1" },
  { questionId: Q2, selectedOptionIndex: 3, isCorrect: true, correctAnswer: "Report it", correctOptionIndex: 3, explanation: null },
];
const PASSED: QuizAttemptOutcome = {
  missionId: MISSION, passed: true, score: 100, minimumScore: 80, correctCount: 2, questionCount: 2, attempt: 1,
  replayed: false, xpAwarded: 30, completionPercentage: 66.67, feedback: FEEDBACK,
};
const FAILED: QuizAttemptOutcome = { ...PASSED, passed: false, score: 50, correctCount: 1, xpAwarded: 0, feedback: null };

const submitMock = submitQuizAttempt as jest.MockedFunction<typeof submitQuizAttempt>;

let ip = 0;
function post(options: { missionId?: string; body?: string; headers?: Record<string, string>; sameIp?: string } = {}) {
  const missionId = options.missionId ?? MISSION;
  const request = new NextRequest(`https://app.example/api/training/missions/${encodeURIComponent(missionId)}/quiz`, {
    method: "POST",
    headers: { "content-type": "application/json", host: "app.example", origin: "https://app.example", "x-forwarded-for": options.sameIp ?? `10.6.0.${(ip += 1)}`, ...options.headers },
    body: options.body ?? JSON.stringify({ requestId: REQUEST, answers: ANSWERS }),
  });
  return POST(request, { params: Promise.resolve({ missionId }) });
}

beforeEach(() => {
  mockState.profile = { id: EMPLOYEE, company_id: COMPANY, email: "e@e.test", first_name: "E", last_name: "Mployee", role: "employee" };
  jest.clearAllMocks();
  submitMock.mockReset();
  submitMock.mockResolvedValue(PASSED);
});

describe("success", () => {
  it("submits with the verified employee only and returns the pass with its feedback, no XP, no-store", async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body).toEqual({
      success: true,
      result: { missionId: MISSION, passed: true, score: 100, minimumScore: 80, correctCount: 2, questionCount: 2, attempt: 1, replayed: false, completionPercentage: 66.67, feedback: FEEDBACK },
    });
    expect(JSON.stringify(body)).not.toMatch(/xpAwarded|\bXP\b/i);
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(submitMock).toHaveBeenCalledWith({ employeeId: EMPLOYEE, missionId: MISSION, requestId: REQUEST, answers: ANSWERS });
  });

  it("returns a failure with the score only: no feedback, no XP", async () => {
    submitMock.mockResolvedValue(FAILED);
    const body = await (await post()).json();
    expect(body.result).toEqual({ missionId: MISSION, passed: false, score: 50, minimumScore: 80, correctCount: 1, questionCount: 2, attempt: 1, replayed: false, completionPercentage: 66.67 });
    expect("feedback" in body.result).toBe(false);
    expect(JSON.stringify(body)).not.toMatch(/xp|explanation|correctAnswer|isCorrect/i);
  });

  it("never forwards feedback on a failure even if the service returned some", async () => {
    submitMock.mockResolvedValue({ ...FAILED, feedback: FEEDBACK });
    const body = await (await post()).json();
    expect("feedback" in body.result).toBe(false);
  });

  it("normalises upper-case ids and keeps the answer order", async () => {
    const reversed = [ANSWERS[1], ANSWERS[0]].map((a) => ({ questionId: a.questionId.toUpperCase(), selectedOptionIndex: a.selectedOptionIndex }));
    await post({ missionId: MISSION.toUpperCase(), body: JSON.stringify({ answers: reversed, requestId: REQUEST.toUpperCase() }) });
    expect(submitMock).toHaveBeenCalledWith({ employeeId: EMPLOYEE, missionId: MISSION, requestId: REQUEST, answers: [ANSWERS[1], ANSWERS[0]] });
  });

  it("never touches the database directly", async () => {
    await post();
    expect(supabaseAdmin.from).not.toHaveBeenCalled();
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  });
});

describe("request protections", () => {
  it.each([
    ["a cross-site fetch", { "sec-fetch-site": "cross-site" }],
    ["another origin", { origin: "https://evil.example" }],
  ])("refuses %s with 403", async (_label, headers) => {
    const response = await post({ headers });
    expect(response.status).toBe(403);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("allows 30 requests a minute per IP and refuses the 31st with 429", async () => {
    const sameIp = "10.9.8.7";
    for (let i = 0; i < 30; i += 1) expect((await post({ sameIp })).status).toBe(200);
    const response = await post({ sameIp });
    expect(response.status).toBe(429);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(submitMock).toHaveBeenCalledTimes(30);
  });

  it("refuses a signed-out or deactivated user with 401", async () => {
    mockState.profile = null;
    const response = await post();
    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(submitMock).not.toHaveBeenCalled();
  });

  it.each(["admin", "super_admin"])("refuses the %s role with 403", async (role) => {
    mockState.profile = { ...mockState.profile, role };
    expect((await post()).status).toBe(403);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("refuses an employee without a company with 403", async () => {
    mockState.profile = { ...mockState.profile, company_id: null };
    expect((await post()).status).toBe(403);
  });

  it.each(["not-a-uuid", "../quiz", `${MISSION}0`])("answers a malformed mission id (%p) with 404", async (missionId) => {
    const response = await post({ missionId });
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(submitMock).not.toHaveBeenCalled();
  });

  const item = ANSWERS[0];
  it.each([
    ["an empty body", ""],
    ["invalid JSON", "{"],
    ["an array", JSON.stringify([ANSWERS])],
    ["only a requestId", JSON.stringify({ requestId: REQUEST })],
    ["only answers", JSON.stringify({ answers: ANSWERS })],
    ["a non-UUID requestId", JSON.stringify({ requestId: "x", answers: ANSWERS })],
    ["an employeeId", JSON.stringify({ requestId: REQUEST, answers: ANSWERS, employeeId: EMPLOYEE })],
    ["a companyId", JSON.stringify({ requestId: REQUEST, answers: ANSWERS, companyId: COMPANY })],
    ["an XP value", JSON.stringify({ requestId: REQUEST, answers: ANSWERS, xpAwarded: 30 })],
    ["a score", JSON.stringify({ requestId: REQUEST, answers: ANSWERS, score: 100 })],
    ["a passed flag", JSON.stringify({ requestId: REQUEST, answers: ANSWERS, passed: true })],
    ["a mission status", JSON.stringify({ requestId: REQUEST, answers: ANSWERS, missionStatus: "completed" })],
    ["an empty answers array", JSON.stringify({ requestId: REQUEST, answers: [] })],
    ["201 answers", JSON.stringify({ requestId: REQUEST, answers: Array.from({ length: 201 }, () => item) })],
    ["answers that are an object", JSON.stringify({ requestId: REQUEST, answers: { 0: item } })],
    ["an answer with an extra key", JSON.stringify({ requestId: REQUEST, answers: [{ ...item, isCorrect: true }] })],
    ["an answer missing its index", JSON.stringify({ requestId: REQUEST, answers: [{ questionId: Q1 }] })],
    ["a non-UUID questionId", JSON.stringify({ requestId: REQUEST, answers: [{ questionId: "q1", selectedOptionIndex: 0 }] })],
    ["a negative index", JSON.stringify({ requestId: REQUEST, answers: [{ questionId: Q1, selectedOptionIndex: -1 }] })],
    ["a fractional index", JSON.stringify({ requestId: REQUEST, answers: [{ questionId: Q1, selectedOptionIndex: 1.5 }] })],
    ["an index over 9999", JSON.stringify({ requestId: REQUEST, answers: [{ questionId: Q1, selectedOptionIndex: 10000 }] })],
    ["a string index", JSON.stringify({ requestId: REQUEST, answers: [{ questionId: Q1, selectedOptionIndex: "1" }] })],
    ["a body over 16 KB", JSON.stringify({ requestId: REQUEST, answers: ANSWERS, pad: "x".repeat(17000) })],
  ])("refuses %s with 400", async (_label, body) => {
    const response = await post({ body });
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ success: false, outcome: "invalid_request", error: "The request must contain only a valid requestId and answers." });
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("accepts 200 answers within 16 KB", async () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ questionId: `b0000000-0000-4000-8000-${String(i).padStart(12, "0")}`, selectedOptionIndex: 9999 }));
    const body = JSON.stringify({ requestId: REQUEST, answers: many });
    expect(body.length).toBeLessThanOrEqual(16 * 1024);
    expect((await post({ body })).status).toBe(200);
  });
});

describe("service outcomes", () => {
  it.each([
    ["invalid_request", 400, false],
    ["invalid_submission", 400, false],
    ["not_found", 404, false],
    ["forbidden", 403, false],
    ["campaign_archived", 409, false],
    ["campaign_not_open", 409, false],
    ["request_id_conflict", 409, false],
    ["already_completed", 409, false],
    ["content_unavailable", 409, false],
    ["submission_retry", 503, true],
    ["submission_failed", 500, false],
    ["state_unknown", 503, true],
  ] as [TrainingSubmissionErrorCode, number, boolean][])("%s becomes %i with its fixed quiz message", async (code, status, retryable) => {
    submitMock.mockRejectedValue(new TrainingSubmissionError(code, "quiz"));
    const response = await post();
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ success: false, outcome: code, error: new TrainingSubmissionError(code, "quiz").message });
    expect(body.retryable === true).toBe(retryable);
  });

  it("an unexpected error is reported and answered with a fixed 500", async () => {
    submitMock.mockRejectedValue(new Error("secret internal failure"));
    const response = await post();
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain("secret");
    expect(JSON.parse(text)).toEqual({ error: "Your answers could not be saved." });
    expect(reportServerError).toHaveBeenCalledWith(expect.any(Error), { component: "api", operation: "training_quiz_submit", runtime: "nodejs" });
  });
});
