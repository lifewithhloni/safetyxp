import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

/**
 * Employee Integration Phase 3: POST /api/training/missions/[missionId]/lesson.
 *
 * The real route, same-origin check, rate limiter and authentication guard run, with the real error
 * mapping of the submission service. Only completeLessonMission (covered by its own tests), the session
 * profile, the Supabase admin client (a tripwire) and Sentry are replaced.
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
  return { ...actual, completeLessonMission: jest.fn() };
});

import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { TrainingSubmissionError, completeLessonMission, type TrainingSubmissionErrorCode } from "@/services/employee/training-submission.service";
import { POST } from "./route";

const COMPANY = "c1000000-0000-4000-8000-0000000000a1";
const EMPLOYEE = "e1000000-0000-4000-8000-0000000000a1";
const MISSION = "a0000000-0000-4000-8000-000000000001";
const REQUEST = "11111111-2222-4333-8444-555555555555";
const OK = { missionId: MISSION, alreadyCompleted: false, replayed: false, xpAwarded: 10, completionPercentage: 33.33 };

const completeMock = completeLessonMission as jest.MockedFunction<typeof completeLessonMission>;

let ip = 0;
function post(options: { missionId?: string; body?: string; headers?: Record<string, string>; sameIp?: string } = {}) {
  const missionId = options.missionId ?? MISSION;
  const request = new NextRequest(`https://app.example/api/training/missions/${encodeURIComponent(missionId)}/lesson`, {
    method: "POST",
    headers: { "content-type": "application/json", host: "app.example", origin: "https://app.example", "x-forwarded-for": options.sameIp ?? `10.5.0.${(ip += 1)}`, ...options.headers },
    body: options.body ?? JSON.stringify({ requestId: REQUEST }),
  });
  return POST(request, { params: Promise.resolve({ missionId }) });
}

beforeEach(() => {
  mockState.profile = { id: EMPLOYEE, company_id: COMPANY, email: "e@e.test", first_name: "E", last_name: "Mployee", role: "employee" };
  completeMock.mockReset();
  completeMock.mockResolvedValue(OK);
  jest.clearAllMocks();
  completeMock.mockResolvedValue(OK);
});

describe("success", () => {
  it("completes with the verified employee only, 200 and no-store, without an XP figure", async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ success: true, result: { missionId: MISSION, alreadyCompleted: false, replayed: false, completionPercentage: 33.33 } });
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(completeMock).toHaveBeenCalledWith({ employeeId: EMPLOYEE, missionId: MISSION, requestId: REQUEST });
  });

  it("passes already-completed and replayed results through", async () => {
    completeMock.mockResolvedValue({ missionId: MISSION, alreadyCompleted: true, replayed: true, xpAwarded: 0, completionPercentage: null });
    expect((await (await post()).json()).result).toEqual({ missionId: MISSION, alreadyCompleted: true, replayed: true, completionPercentage: null });
  });

  it("normalises an upper-case mission id and request id", async () => {
    await post({ missionId: MISSION.toUpperCase(), body: JSON.stringify({ requestId: REQUEST.toUpperCase() }) });
    expect(completeMock).toHaveBeenCalledWith({ employeeId: EMPLOYEE, missionId: MISSION, requestId: REQUEST });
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
    expect(completeMock).not.toHaveBeenCalled();
  });

  it("allows 30 requests a minute per IP and refuses the 31st with 429", async () => {
    const sameIp = "10.9.9.9";
    for (let i = 0; i < 30; i += 1) expect((await post({ sameIp })).status).toBe(200);
    const response = await post({ sameIp });
    expect(response.status).toBe(429);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Retry-After")).toBeTruthy();
    expect(completeMock).toHaveBeenCalledTimes(30);
  });

  it("refuses a signed-out or deactivated user (no profile) with 401", async () => {
    mockState.profile = null;
    const response = await post();
    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(completeMock).not.toHaveBeenCalled();
  });

  it.each(["admin", "super_admin", "manager"])("refuses the %s role with 403", async (role) => {
    mockState.profile = { ...mockState.profile, role };
    expect((await post()).status).toBe(403);
    expect(completeMock).not.toHaveBeenCalled();
  });

  it("refuses an employee without a company with 403", async () => {
    mockState.profile = { ...mockState.profile, company_id: null };
    expect((await post()).status).toBe(403);
    expect(completeMock).not.toHaveBeenCalled();
  });

  it.each(["not-a-uuid", "../lesson", `${MISSION}x`, " "])("answers a malformed mission id (%p) with 404", async (missionId) => {
    const response = await post({ missionId });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found." });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(completeMock).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty body", ""],
    ["{}", "{}"],
    ["invalid JSON", "{requestId:"],
    ["an array", JSON.stringify([{ requestId: REQUEST }])],
    ["null", "null"],
    ["a string", JSON.stringify(REQUEST)],
    ["a non-UUID requestId", JSON.stringify({ requestId: "abc" })],
    ["a numeric requestId", JSON.stringify({ requestId: 1 })],
    ["an employeeId", JSON.stringify({ requestId: REQUEST, employeeId: "e1000000-0000-4000-8000-0000000000b1" })],
    ["a companyId", JSON.stringify({ requestId: REQUEST, companyId: COMPANY })],
    ["an xp value", JSON.stringify({ requestId: REQUEST, xpAwarded: 1000 })],
    ["a missionId", JSON.stringify({ requestId: REQUEST, missionId: "a0000000-0000-4000-8000-000000000002" })],
    ["an oversized body", JSON.stringify({ requestId: REQUEST, padding: "x".repeat(2000) })],
  ])("refuses %s with 400", async (_label, body) => {
    const response = await post({ body });
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ success: false, outcome: "invalid_request", error: "The request must contain only a valid requestId." });
    expect(completeMock).not.toHaveBeenCalled();
  });

  it("checks authentication before reading the body", async () => {
    mockState.profile = null;
    expect((await post({ body: "not json" })).status).toBe(401);
  });
});

describe("service outcomes", () => {
  it.each([
    ["invalid_request", 400, false],
    ["not_found", 404, false],
    ["forbidden", 403, false],
    ["campaign_archived", 409, false],
    ["campaign_not_open", 409, false],
    ["request_id_conflict", 409, false],
    ["content_unavailable", 409, false],
    ["submission_retry", 503, true],
    ["submission_failed", 500, false],
    ["state_unknown", 503, true],
  ] as [TrainingSubmissionErrorCode, number, boolean][])("%s becomes %i with its fixed message", async (code, status, retryable) => {
    completeMock.mockRejectedValue(new TrainingSubmissionError(code as TrainingSubmissionErrorCode));
    const response = await post();
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ success: false, outcome: code, error: new TrainingSubmissionError(code).message });
    expect(body.retryable === true).toBe(retryable);
  });

  it("an unexpected error is reported and answered with a fixed 500", async () => {
    completeMock.mockRejectedValue(new Error("secret internal failure"));
    const response = await post();
    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toContain("secret");
    expect(JSON.parse(text)).toEqual({ error: "Your progress could not be saved." });
    expect(reportServerError).toHaveBeenCalledWith(expect.any(Error), { component: "api", operation: "training_lesson_complete", runtime: "nodejs" });
  });
});
