import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

/**
 * Employee Integration Phase 5: POST /api/training/missions/[missionId]/scenario.
 *
 * The real route, same-origin check, rate limiter, authentication guard and response-shape check run,
 * with the real error mapping of the submission service. Only submitScenarioResponses (covered by its
 * own tests), the session profile, the Supabase admin client (a tripwire) and Sentry are replaced.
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
  return { ...actual, submitScenarioResponses: jest.fn() };
});

import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import {
  TrainingSubmissionError,
  submitScenarioResponses,
  type ScenarioSubmissionOutcome,
  type TrainingSubmissionErrorCode,
} from "@/services/employee/training-submission.service";
import { POST } from "./route";

const COMPANY = "c1000000-0000-4000-8000-0000000000a1";
const EMPLOYEE = "e1000000-0000-4000-8000-0000000000a1";
const MISSION = "a0000000-0000-4000-8000-000000000003";
const REQUEST = "11111111-2222-4333-8444-555555555555";
const S1 = "5c000000-0000-4000-8000-000000000001";
const S2 = "5c000000-0000-4000-8000-000000000002";
const RESPONSES = [{ scenarioId: S1, selectedOptionIndex: 0 }, { scenarioId: S2, selectedOptionIndex: 2 }];
const FEEDBACK = [
  { scenarioId: S1, selectedOptionIndex: 0, isCorrect: true, correctResponse: "Report it", correctOptionIndex: 0, explanation: "Reporting protects others." },
  { scenarioId: S2, selectedOptionIndex: 2, isCorrect: false, correctResponse: "Stop the line", correctOptionIndex: 1, explanation: null },
];
const OUTCOME: ScenarioSubmissionOutcome = {
  missionId: MISSION, attempt: 1, replayed: false, correctCount: 1, scenarioCount: 2, xpAwarded: 20, completionPercentage: 100, feedback: FEEDBACK,
};

const submitMock = submitScenarioResponses as jest.MockedFunction<typeof submitScenarioResponses>;

let ip = 0;
function post(options: { missionId?: string; body?: string; headers?: Record<string, string>; sameIp?: string } = {}) {
  const missionId = options.missionId ?? MISSION;
  const request = new NextRequest(`https://app.example/api/training/missions/${encodeURIComponent(missionId)}/scenario`, {
    method: "POST",
    headers: { "content-type": "application/json", host: "app.example", origin: "https://app.example", "x-forwarded-for": options.sameIp ?? `10.7.0.${(ip += 1)}`, ...options.headers },
    body: options.body ?? JSON.stringify({ requestId: REQUEST, responses: RESPONSES }),
  });
  return POST(request, { params: Promise.resolve({ missionId }) });
}

beforeEach(() => {
  mockState.profile = { id: EMPLOYEE, company_id: COMPANY, email: "e@e.test", first_name: "E", last_name: "Mployee", role: "employee" };
  jest.clearAllMocks();
  submitMock.mockReset();
  submitMock.mockResolvedValue(OUTCOME);
});

describe("success", () => {
  it("submits with the verified employee only and returns the feedback, with no XP, count or score, no-store", async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body).toEqual({ success: true, result: { missionId: MISSION, attempt: 1, replayed: false, completionPercentage: 100, feedback: FEEDBACK } });
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/xpAwarded|\bXP\b|correctCount|scenarioCount|"score"|passed/i);
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(submitMock).toHaveBeenCalledWith({ employeeId: EMPLOYEE, missionId: MISSION, requestId: REQUEST, responses: RESPONSES });
  });

  it("normalises upper-case ids and keeps the response order", async () => {
    const reversed = [RESPONSES[1], RESPONSES[0]].map((r) => ({ scenarioId: r.scenarioId.toUpperCase(), selectedOptionIndex: r.selectedOptionIndex }));
    await post({ missionId: MISSION.toUpperCase(), body: JSON.stringify({ responses: reversed, requestId: REQUEST.toUpperCase() }) });
    expect(submitMock).toHaveBeenCalledWith({ employeeId: EMPLOYEE, missionId: MISSION, requestId: REQUEST, responses: [RESPONSES[1], RESPONSES[0]] });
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
    const sameIp = "10.9.7.5";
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

  it.each(["not-a-uuid", "../scenario", `${MISSION}0`])("answers a malformed mission id (%p) with 404", async (missionId) => {
    const response = await post({ missionId });
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(submitMock).not.toHaveBeenCalled();
  });

  const item = RESPONSES[0];
  it.each([
    ["an empty body", ""],
    ["invalid JSON", "{"],
    ["an array", JSON.stringify([RESPONSES])],
    ["only a requestId", JSON.stringify({ requestId: REQUEST })],
    ["only responses", JSON.stringify({ responses: RESPONSES })],
    ["quiz-style answers", JSON.stringify({ requestId: REQUEST, answers: RESPONSES })],
    ["a non-UUID requestId", JSON.stringify({ requestId: "x", responses: RESPONSES })],
    ["an employeeId", JSON.stringify({ requestId: REQUEST, responses: RESPONSES, employeeId: EMPLOYEE })],
    ["a companyId", JSON.stringify({ requestId: REQUEST, responses: RESPONSES, companyId: COMPANY })],
    ["an XP value", JSON.stringify({ requestId: REQUEST, responses: RESPONSES, xpAwarded: 20 })],
    ["a correctness claim", JSON.stringify({ requestId: REQUEST, responses: RESPONSES, isCorrect: true })],
    ["a mission status", JSON.stringify({ requestId: REQUEST, responses: RESPONSES, missionStatus: "completed" })],
    ["an empty responses array", JSON.stringify({ requestId: REQUEST, responses: [] })],
    ["201 responses", JSON.stringify({ requestId: REQUEST, responses: Array.from({ length: 201 }, (_, i) => ({ scenarioId: `5c000000-0000-4000-8000-${String(i).padStart(12, "0")}`, selectedOptionIndex: 0 })) })],
    ["a duplicated scenario", JSON.stringify({ requestId: REQUEST, responses: [item, item] })],
    ["responses that are an object", JSON.stringify({ requestId: REQUEST, responses: { 0: item } })],
    ["a response with an extra key", JSON.stringify({ requestId: REQUEST, responses: [{ ...item, correctResponse: "x" }] })],
    ["a response missing its index", JSON.stringify({ requestId: REQUEST, responses: [{ scenarioId: S1 }] })],
    ["a non-UUID scenarioId", JSON.stringify({ requestId: REQUEST, responses: [{ scenarioId: "s1", selectedOptionIndex: 0 }] })],
    ["a negative index", JSON.stringify({ requestId: REQUEST, responses: [{ scenarioId: S1, selectedOptionIndex: -1 }] })],
    ["a fractional index", JSON.stringify({ requestId: REQUEST, responses: [{ scenarioId: S1, selectedOptionIndex: 0.5 }] })],
    ["an index over 9999", JSON.stringify({ requestId: REQUEST, responses: [{ scenarioId: S1, selectedOptionIndex: 10000 }] })],
    ["a body over 16 KB", JSON.stringify({ requestId: REQUEST, responses: RESPONSES, pad: "x".repeat(17000) })],
  ])("refuses %s with 400", async (_label, body) => {
    const response = await post({ body });
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ success: false, outcome: "invalid_request", error: "The request must contain only a valid requestId and responses." });
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("accepts 200 responses within 16 KB", async () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ scenarioId: `5c000000-0000-4000-8000-${String(i).padStart(12, "0")}`, selectedOptionIndex: 9999 }));
    const body = JSON.stringify({ requestId: REQUEST, responses: many });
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
  ] as [TrainingSubmissionErrorCode, number, boolean][])("%s becomes %i with its fixed scenario message", async (code, status, retryable) => {
    submitMock.mockRejectedValue(new TrainingSubmissionError(code, "scenario"));
    const response = await post();
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ success: false, outcome: code, error: new TrainingSubmissionError(code, "scenario").message });
    expect(body.retryable === true).toBe(retryable);
  });

  it("an unexpected error is reported and answered with a fixed 500", async () => {
    submitMock.mockRejectedValue(new Error("secret internal failure"));
    const response = await post();
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain("secret");
    expect(JSON.parse(text)).toEqual({ error: "Your responses could not be saved." });
    expect(reportServerError).toHaveBeenCalledWith(expect.any(Error), { component: "api", operation: "training_scenario_submit", runtime: "nodejs" });
  });
});
